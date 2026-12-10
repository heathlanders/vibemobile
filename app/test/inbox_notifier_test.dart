// Inbox repository + state: initial fetch, /events frames, optimistic actions, reconnect, focus.
import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';

import 'inbox_fakes.dart';

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  late FakeInboxApi api;
  late FakeConnector connector;
  late ProviderContainer container;

  InboxNotifier notifier() => container.read(inboxProvider.notifier);
  InboxState state() => container.read(inboxProvider);
  List<String> ids() => state().items.map((i) => i.id).toList();

  Future<void> started() async {
    notifier().start(testCreds);
    await settle();
  }

  setUp(() {
    binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    api = FakeInboxApi();
    connector = FakeConnector();
    container = ProviderContainer(overrides: inboxOverrides(api, connector));
    addTearDown(container.dispose);
  });

  final t0 = DateTime.utc(2026, 10, 10, 9);

  group('initial fetch', () {
    test('loads open rows, newest first; done and snoozed rows stay out', () async {
      api.rows = [
        ibJson('old', updated: t0),
        ibJson('new', updated: t0.add(const Duration(hours: 2))),
        ibJson('done', done: t0),
        ibJson('asleep', snoozed: DateTime.now().add(const Duration(hours: 3))),
      ];
      await started();
      expect(ids(), ['new', 'old']);
      expect(state().loaded, isTrue);
      expect(state().offline, isFalse);
      expect(api.listCalls, 1);
    });

    test('unread counts open rows that were never read', () async {
      api.rows = [ibJson('a'), ibJson('b', read: t0), ibJson('c')];
      await started();
      expect(state().unread, 2);
    });

    test('starting twice with the same creds connects once', () async {
      await started();
      notifier().start(testCreds);
      await settle();
      expect(connector.conns, hasLength(1));
    });
  });

  group('frames', () {
    test('upsert inserts an unknown id, replaces a known one, and a duplicate changes nothing', () async {
      api.rows = [ibJson('a', count: 1, updated: t0)];
      await started();

      connector.last.upsert(ibJson('b', updated: t0.add(const Duration(hours: 1))));
      await settle();
      expect(ids(), ['b', 'a']);

      final stacked = ibJson('a', count: 3, updated: t0.add(const Duration(hours: 2)));
      connector.last.upsert(stacked);
      connector.last.upsert(stacked); // duplicate frame
      await settle();
      expect(ids(), ['a', 'b']);
      expect(state().items.first.count, 3);
    });

    test('an upsert that is done or snoozed in the future drops the row; a past snooze keeps it', () async {
      api.rows = [ibJson('a'), ibJson('b'), ibJson('c')];
      await started();

      connector.last.upsert(ibJson('a', done: t0));
      connector.last.upsert(ibJson('b', snoozed: DateTime.now().add(const Duration(hours: 1))));
      connector.last.upsert(ibJson('c', snoozed: DateTime.now().subtract(const Duration(minutes: 1))));
      await settle();
      expect(ids(), ['c']);
    });

    test('a snoozed row that wakes (upsert, snooze cleared) comes back unread', () async {
      api.rows = [];
      await started();
      connector.last.upsert(ibJson('a', snoozed: DateTime.now().add(const Duration(hours: 1))));
      await settle();
      expect(ids(), isEmpty);
      connector.last.upsert(ibJson('a', updated: t0.add(const Duration(hours: 5))));
      await settle();
      expect(ids(), ['a']);
      expect(state().unread, 1);
    });

    test('remove drops by id; an unknown id is ignored', () async {
      api.rows = [ibJson('a'), ibJson('b')];
      await started();
      connector.last.remove('a');
      connector.last.remove('zzz');
      await settle();
      expect(ids(), ['b']);
    });

    test('an older copy that arrives late does not overwrite a newer row', () async {
      api.rows = [ibJson('a', count: 4, updated: t0.add(const Duration(hours: 2)))];
      await started();
      connector.last.upsert(ibJson('a', count: 2, updated: t0));
      await settle();
      expect(state().items.single.count, 4);
    });

    test('bad frames are ignored', () async {
      api.rows = [ibJson('a')];
      await started();
      connector.last.send({'t': 'inbox.upsert', 'item': 'nope'});
      connector.last.send({'t': 'inbox.remove'});
      connector.last.send({'t': 'who-knows'});
      await settle();
      expect(ids(), ['a']);
    });

    test('frames that arrive while the list is loading are applied on top of it', () async {
      api.rows = [ibJson('a'), ibJson('b')];
      api.listGate = Completer<void>();
      notifier().start(testCreds);
      await settle();
      connector.last.remove('a');
      connector.last.upsert(ibJson('c', updated: t0.add(const Duration(hours: 9))));
      await settle();
      expect(state().loaded, isFalse);
      api.listGate!.complete();
      await settle();
      expect(ids(), ['c', 'b']);
    });
  });

  group('actions', () {
    setUp(() {
      api.rows = [ibJson('a', updated: t0.add(const Duration(hours: 2))), ibJson('b', updated: t0)];
    });

    test('markRead is optimistic and calls the daemon once', () async {
      await started();
      final ok = notifier().markRead('a');
      expect(state().items.first.isUnread, isFalse); // before the call returns
      expect(await ok, isTrue);
      expect(api.calls, ['read a']);
      expect(state().unread, 1);
      await notifier().markRead('a'); // already read: no second call
      expect(api.calls, ['read a']);
    });

    test('done removes at once; snooze removes and sends the call', () async {
      await started();
      final d = notifier().done('a');
      expect(ids(), ['b']);
      expect(await d, isTrue);
      expect(await notifier().snooze('b', DateTime.now().add(const Duration(hours: 1))), isTrue);
      expect(ids(), isEmpty);
      expect(api.calls, ['done a', 'snooze b']);
    });

    test('a failed done, snooze or read rolls back', () async {
      await started();
      api.actionError = Exception('boom');
      expect(await notifier().done('a'), isFalse);
      expect(ids(), ['a', 'b']);
      expect(await notifier().snooze('b', DateTime.now().add(const Duration(hours: 1))), isFalse);
      expect(ids(), ['a', 'b']);
      expect(await notifier().markRead('a'), isFalse);
      expect(state().items.first.isUnread, isTrue);
    });

    test('a rollback does not undo a newer frame', () async {
      final gate = Completer<void>();
      final failing = _SlowFailApi(api, gate);
      container.dispose();
      container = ProviderContainer(overrides: inboxOverrides(failing, connector));
      addTearDown(container.dispose);
      await started();
      final d = notifier().done('a');
      connector.last.upsert(ibJson('a', count: 2, updated: t0.add(const Duration(hours: 5))));
      await settle();
      gate.complete();
      expect(await d, isFalse);
      expect(state().items.where((i) => i.id == 'a'), hasLength(1));
      expect(state().items.first.count, 2); // the newer frame won; the stale snapshot was not put back
    });

    test('a 404 means purged: the row stays gone and it is not an error', () async {
      await started();
      api.gone = {'a'};
      expect(await notifier().done('a'), isTrue);
      expect(ids(), ['b']);
      api.gone = {'b'};
      expect(await notifier().markRead('b'), isTrue);
      expect(ids(), isEmpty);
    });

    test('acting on an unknown row does nothing', () async {
      await started();
      expect(await notifier().done('nope'), isFalse);
      expect(api.calls, isEmpty);
    });
  });

  group('reconnect', () {
    test('a dropped socket goes offline, reconnects, refetches and applies the new list', () async {
      api.rows = [ibJson('a')];
      await started();
      expect(api.listCalls, 1);

      api.rows = [ibJson('a'), ibJson('b', updated: t0.add(const Duration(hours: 1)))];
      await connector.last.drop();
      await settle(5);
      expect(state().offline, isTrue);
      expect(ids(), ['a']); // the cached list stays while offline

      await settle(80);
      expect(connector.conns, hasLength(2));
      expect(api.listCalls, 2);
      expect(state().offline, isFalse);
      expect(ids(), ['b', 'a']);
    });

    test('an unreachable daemon shows offline with no crash, then recovers', () async {
      connector.failures = 2;
      api.rows = [ibJson('a')];
      notifier().start(testCreds);
      await settle(5);
      expect(state().offline, isTrue);
      expect(state().loaded, isFalse);
      await settle(150);
      expect(state().offline, isFalse);
      expect(ids(), ['a']);
    });

    test('a failing fetch retries too', () async {
      api.listError = Exception('500');
      notifier().start(testCreds);
      await settle(50);
      expect(state().offline, isTrue);
      api.listError = null;
      api.rows = [ibJson('a')];
      await settle(100);
      expect(ids(), ['a']);
      expect(state().offline, isFalse);
    });

    test('a refused token (4401) stops retrying', () async {
      await started();
      connector.last.closeCode = 4401;
      await connector.last.drop();
      await settle(100);
      expect(connector.conns, hasLength(1));
      expect(state().offline, isTrue);
    });

    test('disposing stops the loop', () async {
      await started();
      container.dispose();
      await settle(80);
      expect(connector.conns, hasLength(1));
    });
  });

  group('focus frames', () {
    test('sends the current focus on connect', () async {
      await started();
      expect(connector.last.focus, [true]);
    });

    test('sends false when the app leaves the foreground and true when it returns', () async {
      await started();
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      binding.handleAppLifecycleStateChanged(AppLifecycleState.paused); // still unfocused: no repeat
      binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      expect(connector.last.focus, [true, false, true]);
    });

    test('a reconnect reports the current focus again', () async {
      await started();
      binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await connector.last.drop();
      await settle(100);
      expect(connector.conns, hasLength(2));
      expect(connector.last.focus, [false]);
    });

    test('an app that starts in the background reports unfocused', () async {
      binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await started();
      expect(connector.last.focus, [false]);
    });
  });
}

/// An API whose `done` waits for [gate], then fails; everything else is [inner].
class _SlowFailApi extends FakeInboxApi {
  _SlowFailApi(FakeInboxApi inner, this.gate) {
    rows = inner.rows;
  }
  final Completer<void> gate;

  @override
  Future<bool> done(String id) async {
    await gate.future;
    throw Exception('late failure');
  }
}
