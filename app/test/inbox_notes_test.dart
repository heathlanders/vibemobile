// Inbox notifications (A3): push payloads, channels, ids, desktop toast rule, cancel on
// remove, tap routing and answer actions. No plugin, no network.
import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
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
}

class FakeSink implements InboxNoteSink {
  final events = <String>[];
  @override
  Future<void> toast(InboxItem item) async => events.add('toast ${item.id}');
  @override
  Future<void> cancel(String inboxId) async => events.add('cancel $inboxId');
}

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
}
