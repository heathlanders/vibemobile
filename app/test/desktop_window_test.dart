// Desktop window seam: real focus for the inbox focus frame, and "a toast body tap raises the
// window, a button does not". Uses a fake window; the real window_manager can't run here.
import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/desktop_window.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/notifications/domain/inbox_push.dart';
import 'package:vibemobile/features/notifications/domain/push_note.dart';

import 'inbox_fakes.dart';

class FakeWindow implements DesktopWindow {
  FakeWindow({this.focused = true, this.minimized = false});
  bool focused;
  bool minimized;
  final calls = <String>[];
  final _ctl = StreamController<bool>.broadcast(sync: true);

  void emit(bool v) => _ctl.add(v);

  @override
  Stream<bool> get focusChanges => _ctl.stream;
  @override
  Future<bool> isFocused() async => focused;
  @override
  Future<bool> isMinimized() async => minimized;
  @override
  Future<void> restore() async {
    calls.add('restore');
    minimized = false;
  }

  @override
  Future<void> show() async => calls.add('show');
  @override
  Future<void> focus() async => calls.add('focus');
}

class _ThrowingWindow extends FakeWindow {
  @override
  Future<bool> isFocused() async => throw StateError('no window');
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('raiseWindow', () {
    test('restores a minimised window, then shows and focuses it', () async {
      final w = FakeWindow(minimized: true, focused: false);
      await raiseWindow(w);
      expect(w.calls, ['restore', 'show', 'focus']);
    });

    test('a visible window is only shown and focused', () async {
      final w = FakeWindow(focused: false);
      await raiseWindow(w);
      expect(w.calls, ['show', 'focus']);
    });
  });

  group('desktop focus frames', () {
    late FakeInboxApi api;
    late FakeConnector connector;
    late ProviderContainer container;

    Future<void> started(FakeWindow w) async {
      api = FakeInboxApi();
      connector = FakeConnector();
      container = ProviderContainer(overrides: [...inboxOverrides(api, connector), inboxWindowProvider.overrideWithValue(w)]);
      addTearDown(container.dispose);
      container.read(inboxProvider.notifier).start(testCreds);
      await settle();
    }

    test('focus, blur, minimise, restore send only the changes', () async {
      final w = FakeWindow();
      await started(w);
      w.emit(true); // already focused: no frame
      w.emit(false); // blur
      w.emit(false); // minimise right after blur: no repeat
      w.emit(true); // restore
      w.emit(true);
      w.emit(false);
      expect(connector.last.focus, [true, false, true, false]);
    });

    test('a window that starts unfocused reports it', () async {
      await started(FakeWindow(focused: false));
      expect(connector.last.focus.last, isFalse);
    });

    test('a reconnect reports the current focus again', () async {
      final w = FakeWindow();
      await started(w);
      w.emit(false);
      await connector.last.drop();
      await settle(100);
      expect(connector.conns, hasLength(2));
      expect(connector.last.focus, [false]);
    });

    test('an unknown initial focus fails open', () async {
      await started(_ThrowingWindow());
      expect(connector.last.focus, [true]);
    });
  });

  group('routeNoteResponse', () {
    const ref = InboxRef(id: 'i1', kind: 'approval', targetKind: 'session', targetId: 's1');
    const body = NotePayload(sessionId: 's1', kind: 'permission', requestId: 'r1', inbox: ref);
    late List<String> log;

    Future<void> route(NotePayload p, {required bool typed, bool windows = false}) => routeNoteResponse(
          p,
          typedAsAction: typed,
          windows: windows,
          raiseWindow: () async => log.add('raise'),
          answer: () async => log.add('answer'),
          tapInbox: (r) async => log.add('tap:${r.id}'),
          openSession: (s) => log.add('open:$s'),
        );

    setUp(() => log = []);

    test('a Windows body tap (typed as an action by the plugin) raises, then opens', () async {
      await route(body, typed: true, windows: true);
      expect(log, ['raise', 'tap:i1']);
    });

    test('a Windows button (action in the payload) answers and does not raise', () async {
      await route(body.withAction('allow'), typed: true, windows: true);
      expect(log, ['answer']);
    });

    test('an Android or Linux button (typed action) answers and does not raise', () async {
      await route(body, typed: true);
      expect(log, ['answer']);
    });

    test('a body tap on a row-less note raises, then opens the session', () async {
      await route(const NotePayload(sessionId: 's9', kind: 'done'), typed: false);
      expect(log, ['raise', 'open:s9']);
    });
  });
}
