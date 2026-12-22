// Inbox notifications (A3): push payloads, channels, ids, desktop toast rule, cancel on
// remove, tap routing and answer actions. No plugin, no network.
import 'dart:async';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/inbox/data/inbox_api.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/notifications/data/inbox_notes.dart';
import 'package:vibemobile/features/notifications/data/push_api.dart';
import 'package:vibemobile/features/notifications/domain/inbox_push.dart';
import 'package:vibemobile/features/notifications/domain/push_note.dart';

import 'inbox_fakes.dart';

class FakePush implements PushApi {
  Map<String, dynamic>? pendingBody;
  Object? pendingError;
  Duration pendingDelay = Duration.zero;
  String? ticketTitleBody;
  Duration ticketDelay = Duration.zero;
  final calls = <String>[];

  @override
  Future<Map<String, dynamic>?> pending(String sessionId) async {
    calls.add('pending $sessionId');
    if (pendingDelay > Duration.zero) await Future<void>.delayed(pendingDelay);
    if (pendingError != null) throw pendingError!;
    return pendingBody;
  }

  @override
  Future<int?> answerPermission(String sessionId, String toolUseID, bool allow) async {
    calls.add('permission $sessionId $toolUseID $allow');
    return 204;
  }

  @override
  Future<int?> answerDialog(String sessionId, String dialogId, Map<String, dynamic> result) async {
    calls.add('dialog $sessionId $dialogId ${result['answers']}');
    return 204;
  }

  @override
  Future<void> registerToken(String token) async {}

  @override
  Future<String?> ticketTitle(String ticketId) async {
    calls.add('ticket $ticketId');
    if (ticketDelay > Duration.zero) await Future<void>.delayed(ticketDelay);
    return ticketTitleBody;
  }
}

class FakeSink implements InboxNoteSink {
  final events = <String>[];
  final sessions = <String?>[];
  @override
  Future<void> toast(InboxItem item) async => events.add('toast ${item.id}');
  @override
  Future<void> cancel(String inboxId, {String? sessionId}) async {
    events.add('cancel $inboxId');
    sessions.add(sessionId);
  }
}

class _PathAdapter implements HttpClientAdapter {
  final paths = <String>[];
  @override
  Future<ResponseBody> fetch(RequestOptions options, Stream<Uint8List>? _, Future<void>? _) async {
    paths.add(options.uri.path);
    return ResponseBody.fromString('{}', 404, headers: {
      Headers.contentTypeHeader: ['application/json'],
    });
  }

  @override
  void close({bool force = false}) {}
}

/// Pending body with two permissions (A, B) and one question dialog.
Map<String, dynamic> _stacked({List<String> permissions = const ['A', 'B'], bool dialog = false}) => {
      'title': 'fix build',
      'permissions': [
        for (final id in permissions)
          {
            't': 'permission_request',
            'toolUseID': id,
            'toolName': 'Bash',
            'input': {'command': 'cmd $id'},
          },
      ],
      'dialogs': dialog ? _questionPending()['dialogs'] : [],
    };

Map<String, dynamic> _permissionPending() => {
      'title': 'fix build',
      'permissions': [
        {
          't': 'permission_request',
          'toolUseID': 'tu1',
          'toolName': 'Bash',
          'input': {'command': 'rm -rf build/'},
        },
      ],
      'dialogs': [],
    };

Map<String, dynamic> _questionPending() => {
      'title': 'fix build',
      'permissions': [],
      'dialogs': [
        {
          'dialogId': 'd1',
          'dialogKind': 'ask_user_question',
          'payload': {
            'questions': [
              {
                'question': 'Which DB?',
                'multiSelect': false,
                'options': [
                  {'label': 'SQLite'},
                  {'label': 'Postgres'},
                ],
              },
            ],
          },
        },
      ],
    };

void main() {
  final binding = TestWidgetsFlutterBinding.ensureInitialized();
  final t0 = DateTime.utc(2026, 10, 10, 9);
  final now = DateTime.utc(2026, 10, 10, 12);

  group('push payload', () {
    test('new payload', () {
      final d = PushData.parse({'type': 'permission', 'inboxId': 'ib1', 'target': 'session', 'targetId': 's1', 'sessionId': 's1'})!;
      expect((d.type, d.inboxId, d.target, d.targetId, d.sessionId), ('permission', 'ib1', 'session', 's1', 's1'));
    });

    test('old payload has no inboxId', () {
      final d = PushData.parse({'type': 'done', 'sessionId': 's1'})!;
      expect(d.inboxId, isNull);
      expect(d.sessionId, 's1');
    });

    test('no type, or non-string values, are not a push', () {
      expect(PushData.parse({'sessionId': 's1'}), isNull);
      expect(PushData.parse({'type': 5}), isNull);
      expect(PushData.parse({'type': 'x', 'inboxId': ''})!.inboxId, isNull);
    });
  });

  group('channels', () {
    test('kind to channel', () {
      for (final k in ['permission', 'question', 'cli_permission', 'cli_question']) {
        expect(channelForKind(k), NoteChannel.approvals, reason: k);
      }
      for (final k in ['ticket_awaiting_approval', 'ticket_still_broken', 'ticket_urgent']) {
        expect(channelForKind(k), NoteChannel.tickets, reason: k);
      }
      expect(channelForKind('merge_ready'), NoteChannel.merges);
      expect(channelForKind('merge_bounced'), NoteChannel.merges);
      for (final k in ['system_alert', 'limit_paused', 'limit_gave_up']) {
        expect(channelForKind(k), NoteChannel.system, reason: k);
      }
    });

    test('feed-only and unknown kinds go to System', () {
      for (final k in ['done', 'task_review', 'cli_waiting', 'usage_reset', 'ticket_reply', 'mystery']) {
        expect(channelForKind(k), NoteChannel.system, reason: k);
      }
    });

    test('four distinct new ids, none of the old ones', () {
      final ids = NoteChannel.values.map((c) => c.id).toSet();
      expect(ids.length, 4);
      expect(ids.intersection(legacyChannelIds.toSet()), isEmpty);
      expect(legacyChannelIds, containsAll(['vibe_prompts', 'vibe_done']));
    });

    test('built notes carry their channel', () {
      expect(buildNotes('permission', 's1', _permissionPending()).single.channel, NoteChannel.approvals);
      expect(buildNotes('merge_ready', 'm1', {}).single.channel, NoteChannel.merges);
      expect(buildNotes('limit_paused', 's1', {}).single.channel, NoteChannel.system);
      expect(systemAlertNote().channel, NoteChannel.system);
    });
  });

  group('row notes', () {
    test('generic text per kind when there is no detail', () {
      final n = rowNote(ib('ib1', kind: 'merge_ready', targetKind: 'merge', targetId: 'm1'));
      expect(n.title, 'VibeMobile needs you');
      expect(n.body, inboxKindText('merge_ready'));
      expect(n.actions, isEmpty);
      expect(n.channel, NoteChannel.merges);
    });

    test('id is stable per row and differs between rows', () {
      expect(inboxNoteId('ib1'), inboxNoteId('ib1'));
      expect(inboxNoteId('ib1'), isNot(inboxNoteId('ib2')));
      expect(rowNote(ib('ib1')).id, inboxNoteId('ib1'));
      expect(rowNote(ib('ib1', count: 3)).id, inboxNoteId('ib1'), reason: 'a stack updates in place');
      expect(inboxNoteId('ib1'), inInclusiveRange(0, 0x7fffffff));
    });

    test('stacked count shows in the body', () {
      expect(rowNote(ib('ib1', count: 3)).body, endsWith('(×3)'));
      expect(rowNote(ib('ib1')).body, isNot(contains('×')));
    });

    test('payload round-trips the inbox ref and an action', () {
      final item = ib('ib1', kind: 'merge_ready', project: 'p9', targetKind: 'merge', targetId: 'm1');
      final p = NotePayload.decode(rowNote(item).payload)!;
      expect((p.inbox!.id, p.inbox!.kind, p.inbox!.targetKind, p.inbox!.targetId, p.inbox!.projectId), ('ib1', 'merge_ready', 'merge', 'm1', 'p9'));
      final a = NotePayload.decode(p.withAction('allow').encode())!;
      expect(a.action, 'allow');
      expect(a.inbox!.id, 'ib1');
    });

    test('an old payload decodes with no inbox ref', () {
      final p = NotePayload.decode(const NotePayload(sessionId: 's1', kind: 'done').encode())!;
      expect(p.inbox, isNull);
      expect(p.action, isNull);
    });
  });

  group('desktop toast rule', () {
    InboxItem row({String kind = 'permission', int count = 1, DateTime? updated, DateTime? read}) =>
        ib('ib1', kind: kind, count: count, updated: updated ?? t0, read: read);

    test('new push-kind unread row while unfocused toasts', () {
      expect(shouldToast(prev: null, next: row(), focused: false, now: now), isTrue);
    });

    test('every push kind toasts, nothing else does', () {
      for (final k in pushKinds) {
        expect(shouldToast(prev: null, next: row(kind: k), focused: false, now: now), isTrue, reason: k);
      }
      for (final k in ['done', 'task_review', 'cli_waiting', 'limit_continued', 'usage_reset', 'ticket_reply', 'ticket_confirmed', 'ticket_auto_closed']) {
        expect(shouldToast(prev: null, next: row(kind: k), focused: false, now: now), isFalse, reason: k);
      }
    });

    test('focused window: no toast', () {
      expect(shouldToast(prev: null, next: row(), focused: true, now: now), isFalse);
    });

    test('stacked (count up) or newer updatedAt toasts; an unchanged copy does not', () {
      final prev = row(count: 1, updated: t0);
      expect(shouldToast(prev: prev, next: row(count: 2, updated: t0), focused: false, now: now), isTrue);
      expect(shouldToast(prev: prev, next: row(count: 1, updated: t0.add(const Duration(minutes: 1))), focused: false, now: now), isTrue);
      expect(shouldToast(prev: prev, next: row(count: 1, updated: t0), focused: false, now: now), isFalse);
    });

    test('read rows do not toast', () {
      expect(shouldToast(prev: null, next: row(read: t0), focused: false, now: now), isFalse);
    });

    test('done and snoozed rows do not toast', () {
      final done = InboxItem.tryParse(ibJson('ib1', done: t0))!;
      final asleep = InboxItem.tryParse(ibJson('ib1', snoozed: now.add(const Duration(hours: 1))))!;
      expect(shouldToast(prev: null, next: done, focused: false, now: now), isFalse);
      expect(shouldToast(prev: null, next: asleep, focused: false, now: now), isFalse);
    });
  });

  group('live frames through the notifier', () {
    late FakeInboxApi api;
    late FakeConnector connector;
    late ProviderContainer container;
    late FakeSink sink;

    Future<void> start({bool desktop = true}) async {
      final n = container.read(inboxProvider.notifier);
      n.live.listen((e) => unawaited(handleLive(e, desktop: desktop, sink: sink, now: DateTime.now())));
      n.start(testCreds);
      await settle();
    }

    setUp(() {
      binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      api = FakeInboxApi();
      connector = FakeConnector();
      sink = FakeSink();
      container = ProviderContainer(overrides: inboxOverrides(api, connector));
      addTearDown(container.dispose);
    });

    test('the initial fetch never toasts, even unfocused', () async {
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      api.rows = [ibJson('ib1')];
      await start();
      expect(container.read(inboxProvider).items, hasLength(1));
      expect(sink.events, isEmpty);
    });

    test('a reconnect refetch never toasts', () async {
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await start();
      api.rows = [ibJson('ib1')];
      await connector.last.drop();
      await settle(80);
      expect(connector.conns.length, greaterThan(1));
      expect(container.read(inboxProvider).items, hasLength(1));
      expect(sink.events, isEmpty);
    });

    test('a live upsert while unfocused toasts once; a duplicate frame does not', () async {
      await start();
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      connector.last.upsert(ibJson('ib1'));
      await settle();
      connector.last.upsert(ibJson('ib1'));
      await settle();
      expect(sink.events, ['toast ib1']);
    });

    test('a live stack toasts again', () async {
      await start();
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      connector.last.upsert(ibJson('ib1', updated: t0));
      await settle();
      connector.last.upsert(ibJson('ib1', count: 2, updated: t0.add(const Duration(minutes: 1))));
      await settle();
      expect(sink.events, ['toast ib1', 'toast ib1']);
    });

    test('focused window: no toast', () async {
      await start();
      connector.last.upsert(ibJson('ib1'));
      await settle();
      expect(sink.events, isEmpty);
    });

    test('feed-only kind: no toast', () async {
      await start();
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      connector.last.upsert(ibJson('ib1', kind: 'done'));
      await settle();
      expect(sink.events, isEmpty);
    });

    test('inbox.remove cancels the notification, on the phone too', () async {
      await start(desktop: false);
      connector.last.upsert(ibJson('ib1'));
      connector.last.remove('ib1');
      await settle();
      expect(sink.events, ['cancel ib1']);
    });

    test('a read frame (here or on another device) cancels it; phones never toast', () async {
      await start(desktop: false);
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      connector.last.upsert(ibJson('ib1'));
      connector.last.upsert(ibJson('ib1', read: t0, updated: t0.add(const Duration(minutes: 1))));
      await settle();
      expect(sink.events, ['cancel ib1']);
    });

    test('a row that turns done or snoozed cancels it', () async {
      await start();
      connector.last.upsert(ibJson('a', done: t0));
      connector.last.upsert(ibJson('b', snoozed: DateTime.now().add(const Duration(hours: 1))));
      await settle();
      expect(sink.events, ['cancel a', 'cancel b']);
    });
  });

  group('noteForPush', () {
    late FakeInboxApi api;
    late FakePush push;
    setUp(() {
      api = FakeInboxApi();
      push = FakePush();
    });

    PushData data({String type = 'permission', String? target = 'session', String? targetId = 's-ib1'}) =>
        PushData(type: type, inboxId: 'ib1', target: target, targetId: targetId, sessionId: targetId);

    test('permission: details from /pending, one stable id, answer actions', () async {
      api.rows = [ibJson('ib1', targetId: 's1')];
      push.pendingBody = _permissionPending();
      final n = (await noteForPush(data(targetId: 's1'), inbox: api, push: push))!;
      expect(n.id, inboxNoteId('ib1'));
      expect(n.title, 'fix build needs approval');
      expect(n.body, contains('rm -rf build/'));
      expect(n.actions.map((a) => a.$1), ['allow', 'deny']);
      expect(n.channel, NoteChannel.approvals);
      expect(NotePayload.decode(n.payload)!.inbox!.id, 'ib1');
    });

    test('question: the answer choices', () async {
      api.rows = [ibJson('ib1', kind: 'question', targetId: 's1')];
      push.pendingBody = _questionPending();
      final n = (await noteForPush(data(type: 'question', targetId: 's1'), inbox: api, push: push))!;
      expect(n.actions.map((a) => a.$2), ['SQLite', 'Postgres']);
    });

    test('row already done: nothing to show', () async {
      api.rows = [ibJson('ib1', done: t0)];
      expect(await noteForPush(data(), inbox: api, push: push), isNull);
    });

    test('row purged (404): nothing to show', () async {
      expect(await noteForPush(data(), inbox: api, push: push), isNull);
    });

    test('new device: shows even when its row is done or gone, and no row change can cancel it', () async {
      final d = data(type: 'system_alert', target: 'system', targetId: 'device-paired');
      api.rows = [ibJson('ib1', kind: 'system_alert', targetKind: 'system', targetId: 'device-paired', done: t0)];
      final first = (await noteForPush(d, inbox: api, push: push))!;
      expect(first.body, 'A new device was paired');
      expect(first.id, isNot(inboxNoteId('ib1')), reason: 'a done row cancels inboxNoteId');
      api.rows = [];
      await Future<void>.delayed(const Duration(milliseconds: 2));
      final second = (await noteForPush(d, inbox: api, push: push))!;
      expect(second.id, isNot(first.id), reason: 'a second device alerts on its own');
      expect(NotePayload.decode(second.payload)!.inbox!.targetId, 'device-paired');
    });

    test('request already gone: nothing to show', () async {
      api.rows = [ibJson('ib1', targetId: 's1')];
      push.pendingBody = {'title': 't', 'permissions': [], 'dialogs': []};
      expect(await noteForPush(data(targetId: 's1'), inbox: api, push: push), isNull);
    });

    test('daemon unreachable: generic text built from the push alone', () async {
      api.getError = DioException(requestOptions: RequestOptions());
      final n = (await noteForPush(data(type: 'merge_ready', target: 'merge', targetId: 'm1'), inbox: api, push: push))!;
      expect(n.title, 'VibeMobile needs you');
      expect(n.body, inboxKindText('merge_ready'));
      expect(n.id, inboxNoteId('ib1'));
      expect(push.calls, isEmpty, reason: 'no detail fetch once the daemon is known unreachable');
      final p = NotePayload.decode(n.payload)!;
      expect((p.inbox!.targetKind, p.inbox!.targetId), ('merge', 'm1'));
    });

    test('slow /pending: generic text', () async {
      api.rows = [ibJson('ib1', targetId: 's1')];
      push.pendingBody = _permissionPending();
      push.pendingDelay = const Duration(milliseconds: 200);
      final n = (await noteForPush(data(targetId: 's1'), inbox: api, push: push, wait: const Duration(milliseconds: 20)))!;
      expect(n.title, 'VibeMobile needs you');
      expect(n.actions, isEmpty);
    });

    test('stacked row shows its count', () async {
      api.rows = [ibJson('ib1', kind: 'merge_ready', targetKind: 'merge', targetId: 'm1', count: 2)];
      final n = (await noteForPush(data(type: 'merge_ready', target: 'merge', targetId: 'm1'), inbox: api, push: push))!;
      expect(n.body, endsWith('(×2)'));
    });
  });

  group('tap', () {
    late FakeInboxApi api;
    setUp(() => api = FakeInboxApi());

    InboxRef ref(String kind, String targetKind, String targetId) =>
        InboxRef(id: 'ib1', kind: kind, targetKind: targetKind, targetId: targetId);

    test('opens the target from the daemon row (with its project) and marks it read', () async {
      api.rows = [ibJson('ib1', kind: 'merge_ready', project: 'p7', targetKind: 'merge', targetId: 'm1')];
      final opened = <InboxItem>[];
      await handleInboxTap(ref('merge_ready', 'merge', 'm1'), api: api, open: opened.add);
      expect(opened.single.targetKind, 'merge');
      expect(opened.single.targetId, 'm1');
      expect(opened.single.projectId, 'p7');
      expect(api.calls, contains('read ib1'));
    });

    test('a session row opens that session', () async {
      final opened = <InboxItem>[];
      await handleInboxTap(ref('permission', 'session', 's1'), api: api, open: opened.add);
      expect((opened.single.targetKind, opened.single.targetId), ('session', 's1'));
      expect(api.calls, contains('read ib1'));
    });

    test('daemon unreachable: still opens from the payload, read is attempted', () async {
      api.getError = DioException(requestOptions: RequestOptions());
      api.actionError = DioException(requestOptions: RequestOptions());
      final opened = <InboxItem>[];
      await handleInboxTap(ref('system_alert', 'system', 'system'), api: api, open: opened.add);
      expect(opened.single.kind, 'system_alert');
      expect(opened.single.targetKind, 'system');
      expect(api.calls, contains('read ib1'));
    });

    test('a row gone or done (read refused) still opens the target', () async {
      api.gone = {'ib1'};
      final opened = <InboxItem>[];
      await handleInboxTap(ref('permission', 'session', 's1'), api: api, open: opened.add);
      expect(opened, hasLength(1));
    });
  });

  group('actions', () {
    test('Approve and Deny call the permission route', () async {
      final push = FakePush();
      final p = NotePayload.decode(rowNote(ib('ib1', targetId: 's1'), detail: buildNotes('permission', 's1', _permissionPending()).first).payload)!;
      await sendAnswer(push, p.sessionId, answerFor(p, 'allow')!);
      await sendAnswer(push, p.sessionId, answerFor(p, 'deny')!);
      expect(push.calls, ['permission s1 tu1 true', 'permission s1 tu1 false']);
    });

    test('a question choice calls the dialog route with that label', () async {
      final push = FakePush();
      final detail = buildNotes('question', 's1', _questionPending()).first;
      final p = NotePayload.decode(rowNote(ib('ib1', kind: 'question', targetId: 's1'), detail: detail).payload)!;
      await sendAnswer(push, p.sessionId, answerFor(p, 'opt:1')!);
      expect(push.calls, ['dialog s1 d1 {Which DB?: Postgres}']);
    });

    test('Windows hands back the payload only: the action id inside it answers', () async {
      final push = FakePush();
      final detail = buildNotes('permission', 's1', _permissionPending()).first;
      final raw = NotePayload.decode(rowNote(ib('ib1', targetId: 's1'), detail: detail).payload)!.withAction('deny').encode();
      final p = NotePayload.decode(raw)!;
      expect(p.action, 'deny');
      await sendAnswer(push, p.sessionId, answerFor(p, p.action)!);
      expect(push.calls, ['permission s1 tu1 false']);
    });

    test('a generic note (no request id) has nothing to answer', () {
      final p = NotePayload.decode(rowNote(ib('ib1')).payload)!;
      expect(answerFor(p, 'allow'), isNull);
    });
  });

  group('request kind matches the row', () {
    final push = FakePush();

    test('a permission row never takes the question', () async {
      push.pendingBody = _stacked(permissions: ['A'], dialog: true);
      final n = (await noteForRow(ib('ib1', targetId: 's1'), push: push))!;
      expect(NotePayload.decode(n.payload)!.requestId, 'A');
      expect(n.actions.map((a) => a.$1), ['allow', 'deny']);
    });

    test('a question row never takes the permission', () async {
      push.pendingBody = _stacked(permissions: ['A'], dialog: true);
      final n = (await noteForRow(ib('ib1', kind: 'question', targetId: 's1'), push: push))!;
      expect(NotePayload.decode(n.payload)!.requestId, 'd1');
      expect(n.actions.map((a) => a.$2), ['SQLite', 'Postgres']);
    });

    test('only the other kind pending means the request is gone', () async {
      push.pendingBody = _stacked(permissions: [], dialog: true);
      expect(await noteForRow(ib('ib1', targetId: 's1'), push: push), isNull);
      push.pendingBody = _stacked(permissions: ['A']);
      expect(await noteForRow(ib('ib1', kind: 'question', targetId: 's1'), push: push), isNull);
    });
  });

  group('stacked requests', () {
    late FakePush push;
    late FakeInboxApi api;
    late NoteRegistry reg;
    setUp(() {
      push = FakePush();
      api = FakeInboxApi();
      reg = NoteRegistry();
    });

    String? shownRequest(PushNote? n) => n == null ? null : NotePayload.decode(n.payload)!.requestId;

    test('partial answer: A answered, B still pending, the note now shows B', () async {
      api.rows = [ibJson('ib1', targetId: 's1', count: 2)];
      push.pendingBody = _stacked();
      final first = await noteForRow(ib('ib1', targetId: 's1', count: 2), push: push, shown: reg);
      expect(shownRequest(first), 'A');
      push.pendingBody = _stacked(permissions: ['B']); // A was answered
      final next = await noteAfterAnswer(NotePayload.decode(first!.payload)!, inbox: api, push: push, shown: reg);
      expect(shownRequest(next), 'B');
      expect(next!.id, first.id, reason: 'same row, same notification');
      expect(next.actions.map((a) => a.$1), ['allow', 'deny']);
    });

    test('last answer: nothing left, cancel', () async {
      api.rows = [ibJson('ib1', targetId: 's1')];
      push.pendingBody = _stacked(permissions: ['A']);
      final first = await noteForRow(ib('ib1', targetId: 's1'), push: push, shown: reg);
      push.pendingBody = _stacked(permissions: []);
      expect(await noteAfterAnswer(NotePayload.decode(first!.payload)!, inbox: api, push: push, shown: reg), isNull);
    });

    test('row done meanwhile: cancel without asking /pending', () async {
      api.rows = [ibJson('ib1', targetId: 's1', done: t0)];
      push.pendingBody = _stacked();
      final p = NotePayload.decode(rowNote(ib('ib1', targetId: 's1'), detail: buildNotes('permission', 's1', _stacked()).first).payload)!;
      expect(await noteAfterAnswer(p, inbox: api, push: push, shown: reg), isNull);
      expect(push.calls, isEmpty);
    });

    test('desktop stacking: the re-toast shows the newest unseen request, then falls back to the first', () async {
      push.pendingBody = _stacked(permissions: ['A']);
      expect(shownRequest(await noteForRow(ib('ib1', targetId: 's1'), push: push, shown: reg)), 'A');
      push.pendingBody = _stacked(permissions: ['A', 'B']);
      expect(shownRequest(await noteForRow(ib('ib1', targetId: 's1', count: 2), push: push, shown: reg)), 'B');
      expect(shownRequest(await noteForRow(ib('ib1', targetId: 's1', count: 3), push: push, shown: reg)), 'A');
    });

    test('registry: clear returns the shown and the row-less local requests once', () {
      reg.shown('ib1', 'A');
      reg.localNote('s1', 'B');
      reg.localNote('s1', 'C');
      reg.localGone('C');
      expect(reg.clear('ib1', sessionId: 's1'), {'A', 'B'});
      expect(reg.clear('ib1', sessionId: 's1'), isEmpty);
    });
  });

  group('foreground note and row note', () {
    test('a row note supersedes the row-less note of the same request, so no duplicate', () {
      final local = buildNotes('permission', 's1', _permissionPending()).single; // what notifyPrompt shows without a row
      expect(local.id, stableNoteId('tu1'));
      final row = rowNote(ib('ib1', targetId: 's1'), detail: local);
      expect(row.id, inboxNoteId('ib1'));
      expect(row.id, isNot(local.id));
      expect(supersededIds(row), [local.id], reason: 'showing the row note cancels the local one');
      expect(supersededIds(local), isEmpty);
      expect(supersededIds(rowNote(ib('ib2'))), isEmpty, reason: 'generic row note has no request');
    });

    test('a foreground note rendered through the row already has the push id', () {
      final local = buildNotes('permission', 's1', _permissionPending()).single;
      expect(rowNote(ib('ib1', targetId: 's1'), detail: local).id, inboxNoteId('ib1'));
    });

    test('removing or reading a session row asks to drop its local notes', () async {
      final sink = FakeSink();
      await handleLive(InboxLive.remove('ib1', prev: ib('ib1', targetId: 's1'), focused: true), desktop: false, sink: sink);
      await handleLive(InboxLive.upsert(ib('ib2', targetId: 's2', read: t0), focused: true), desktop: false, sink: sink, now: now);
      await handleLive(InboxLive.remove('ib3', focused: true), desktop: false, sink: sink);
      expect(sink.sessions, ['s1', 's2', null]);
    });
  });

  group('ids are validated', () {
    final bad = ['../x', 'a b', 'a/b', 'a?b=1', '%2e%2e', 'x' * 129, 'é'];

    test('push data drops unsafe ids to the old or generic path', () {
      for (final b in bad) {
        final d = PushData.parse({'type': 'permission', 'inboxId': b, 'targetId': b, 'sessionId': b, 'target': 'session'})!;
        expect((d.inboxId, d.targetId, d.sessionId), (null, null, null), reason: b);
      }
      final ok = PushData.parse({'type': 'permission', 'inboxId': 'ib_1-A', 'targetId': 'x' * 128, 'target': 'session'})!;
      expect((ok.inboxId, ok.targetId?.length), ('ib_1-A', 128));
      expect(PushData.parse({'type': 'x', 'target': 'bogus'})!.target, isNull);
    });

    test('notification payloads reject unsafe ids', () {
      for (final b in bad) {
        expect(NotePayload.decode(NotePayload(sessionId: b, kind: 'done').encode()), isNull, reason: 'session $b');
        expect(NotePayload.decode(NotePayload(sessionId: 's1', kind: 'permission', requestId: b).encode()), isNull, reason: 'request $b');
        final ref = InboxRef(id: b, kind: 'permission', targetKind: 'session', targetId: 's1');
        expect(NotePayload.decode(NotePayload(sessionId: 's1', kind: 'done', inbox: ref).encode()), isNull, reason: 'inbox $b');
        final tgt = InboxRef(id: 'ib1', kind: 'permission', targetKind: 'session', targetId: b);
        expect(NotePayload.decode(NotePayload(sessionId: 's1', kind: 'done', inbox: tgt).encode()), isNull, reason: 'target $b');
      }
      expect(NotePayload.decode(const NotePayload(sessionId: '', kind: 'system').encode()), isNotNull, reason: 'system rows have no session');
    });

    test('REST paths percent-encode every id segment', () async {
      final adapter = _PathAdapter();
      final dio = Dio(BaseOptions(baseUrl: 'https://box.example', validateStatus: (_) => true))..httpClientAdapter = adapter;
      final inbox = InboxApi(dio);
      await inbox.get('a/b?c');
      await inbox.read('a/b?c');
      await inbox.done('a/b');
      await inbox.snooze('a/b', DateTime.utc(2030));
      final push = PushApi(dio);
      await push.pending('s/../x');
      await push.answerPermission('s/../x', 't', true);
      await push.answerDialog('s/../x', 'd', const {});
      expect(adapter.paths, [
        '/inbox/a%2Fb%3Fc',
        '/inbox/a%2Fb%3Fc/read',
        '/inbox/a%2Fb/done',
        '/inbox/a%2Fb/snooze',
        '/sessions/s%2F..%2Fx/pending',
        '/sessions/s%2F..%2Fx/permission',
        '/sessions/s%2F..%2Fx/dialog',
      ]);
    });
  });

  group('waking a snoozed row', () {
    test('the rule: a previous copy that was snoozed means no toast', () {
      final asleep = InboxItem.tryParse(ibJson('ib1', snoozed: t0))!;
      final woke = ib('ib1', updated: t0.add(const Duration(hours: 1)));
      expect(shouldToast(prev: asleep, next: woke, focused: false, now: now), isFalse);
      expect(shouldToast(prev: null, next: woke, focused: false, now: now), isTrue, reason: 'unknown history is just new');
    });

    test('live: snooze frame then wake frame does not toast, but a later stack does', () async {
      binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      final api = FakeInboxApi();
      final connector = FakeConnector();
      final sink = FakeSink();
      final container = ProviderContainer(overrides: inboxOverrides(api, connector));
      addTearDown(container.dispose);
      final n = container.read(inboxProvider.notifier);
      n.live.listen((e) => unawaited(handleLive(e, desktop: true, sink: sink)));
      n.start(testCreds);
      await settle();
      connector.last.upsert(ibJson('ib1', snoozed: DateTime.now().add(const Duration(hours: 1))));
      await settle();
      connector.last.upsert(ibJson('ib1', updated: DateTime.now().toUtc()));
      await settle();
      expect(sink.events, ['cancel ib1'], reason: 'asleep: cancelled; wake: no toast');
      connector.last.upsert(ibJson('ib1', count: 2, updated: DateTime.now().toUtc().add(const Duration(minutes: 1))));
      await settle();
      expect(sink.events, ['cancel ib1', 'toast ib1']);
    });
  });

  group('ticket rows', () {
    final row = ib('ib1', kind: 'ticket_awaiting_approval', targetKind: 'ticket', targetId: '42');

    test('the title is the ticket\'s own, cleaned; the body is the kind\'s phrase', () async {
      final push = FakePush()..ticketTitleBody = 'Fix\u200b the\u202e button';
      final n = (await noteForRow(row, push: push))!;
      expect(push.calls, ['ticket 42']);
      expect(n.title, 'Fix the button');
      expect(n.body, inboxKindText('ticket_awaiting_approval'));
      expect(n.channel, NoteChannel.tickets);
    });

    test('a slow or missing daemon gives the generic text', () async {
      final slow = FakePush()
        ..ticketTitleBody = 'Never shown'
        ..ticketDelay = const Duration(milliseconds: 200);
      final n = (await noteForRow(row, push: slow, wait: const Duration(milliseconds: 20)))!;
      expect(n.title, genericTitle);
      final gone = FakePush();
      expect((await noteForRow(row, push: gone))!.title, genericTitle);
    });

    test('an id that is not a plain id is never fetched', () async {
      final push = FakePush()..ticketTitleBody = 'x';
      final n = (await noteForRow(ib('ib1', kind: 'ticket_still_broken', targetKind: 'ticket', targetId: '../x'), push: push))!;
      expect(push.calls, isEmpty);
      expect(n.title, genericTitle);
    });

    test('the ticket files warning names its cause', () {
      final n = rowNote(ib('ib2', kind: 'system_alert', targetKind: 'system', targetId: 'ticket_files', project: null));
      expect(n.body, 'Ticket attachments passed the size warning');
      expect(rowNote(ib('ib3', kind: 'system_alert', targetKind: 'system', targetId: 'system', project: null)).body, 'System alert');
    });
  });
}
