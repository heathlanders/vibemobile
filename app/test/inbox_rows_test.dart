// Inbox rows (proposal 79 U1b): each Needs-you kind reads without opening its target —
// title on line 1, project + kind + the daemon's context on line 2 — and its primary
// action runs in place. Target text is untrusted: plain text, cleaned.
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/inbox/data/inbox_actions.dart';
import 'package:vibemobile/features/tasks/domain/merge_item.dart';

import 'inbox_fakes.dart';

void main() {
  /// The visible text of row [id], in order.
  List<String> rowText(WidgetTester tester, String id) => [
        for (final t in tester.widgetList<Text>(find.descendant(of: find.byKey(ValueKey('inbox-$id')), matching: find.byType(Text))))
          t.data ?? '',
      ];

  testWidgets('ticket: number, type, author (never the raw Discord id), summary, priority; Approve', (tester) async {
    final h = await pumpInboxView(tester, rows: [
      ibJson('t', kind: 'ticket_awaiting_approval', targetKind: 'ticket', targetId: '41', title: 'Login fails on iOS',
          context: '#23 · bug · 200000000000000002 · After the 2.1 update the button does nothing · urgent'),
    ]);
    final text = rowText(tester, 't');
    expect(text.first, 'Login fails on iOS');
    expect(text, contains('demo-app · New ticket · #23 · bug · Discord user …0002 · After the 2.1 update the button does nothing · urgent'));
    expect(find.textContaining('200000000000000002'), findsNothing);
    await tester.tap(find.text('Approve'));
    await settleInbox(tester);
    expect(h.actions.calls, ['approve 41']);
    expect(find.text('Ticket approved.'), findsOneWidget);
  });

  testWidgets('merge: branch, diffstat, tests; Merge confirms the tested commit first', (tester) async {
    final actions = FakeInboxActions()
      ..queueItem = const MergeItem(id: 'mq_1', projectId: 'p1', taskId: 'k_1', target: 'main', testedSha: 'abcdef1234567890', state: 'awaiting_approval');
    await pumpInboxView(tester, actions: actions, rows: [
      ibJson('m', kind: 'merge_ready', targetKind: 'merge', targetId: 'mq_1', title: 'Fix pager', context: 'vibe/s_1 → main · 2 files +84 −3 · tests passed', count: 2),
    ]);
    expect(rowText(tester, 'm'), containsAll(['Fix pager', 'demo-app · Ready to merge · vibe/s_1 → main · 2 files +84 −3 · tests passed', ' ×2']));
    await tester.tap(find.text('Merge'));
    await tester.pumpAndSettle();
    expect(find.text('Merge into main?'), findsOneWidget);
    expect(find.textContaining('Tested commit abcdef123456'), findsOneWidget);
    await tester.tap(find.descendant(of: find.byType(AlertDialog), matching: find.widgetWithText(FilledButton, 'Merge')));
    await settleInbox(tester);
    expect(actions.calls, ['queue p1 mq_1', 'merge mq_1 abcdef1234567890']);
  });

  testWidgets('merge that is no longer waiting is not approved', (tester) async {
    final h = await pumpInboxView(tester, rows: [ibJson('m', kind: 'merge_ready', targetKind: 'merge', targetId: 'mq_1', title: 'Fix pager')]);
    await tester.tap(find.text('Merge'));
    await settleInbox(tester);
    expect(h.actions.calls, ['queue p1 mq_1']);
    expect(find.text('This merge is not waiting for approval any more.'), findsOneWidget);
  });

  testWidgets('run checkpoint and verify failed: step and reason', (tester) async {
    await pumpInboxView(tester, rows: [
      ibJson('r', kind: 'run_stalled', targetKind: 'run', targetId: 'r_1', title: 'Nightly', context: 'running · T1 · waiting for capacity'),
      ibJson('v', kind: 'verify_failed', targetKind: 'task', targetId: 'k_1', title: 'Fix pager', context: 'T1 · tests still red'),
    ]);
    expect(rowText(tester, 'r'), containsAll(['Nightly', 'demo-app · Stalled · running · T1 · waiting for capacity']));
    expect(rowText(tester, 'v'), containsAll(['Fix pager', 'demo-app · Verify failed · T1 · tests still red']));
  });

  testWidgets('budget pause: spent / cap; Raise asks for a higher cap, then clears the row', (tester) async {
    final h = await pumpInboxView(tester, rows: [
      ibJson('b', kind: 'budget_paused', targetKind: 'task', targetId: 'k_1', title: 'Fix pager', context: r'$4.80 / $5.00'),
    ]);
    expect(rowText(tester, 'b'), containsAll(['Fix pager', r'demo-app · Budget paused · $4.80 / $5.00']));
    await tester.tap(find.text('Raise'));
    await tester.pumpAndSettle();
    expect(find.text('10.00'), findsOneWidget); // double the cap, prefilled
    await tester.enterText(find.byType(TextField), '4');
    await tester.tap(find.descendant(of: find.byType(AlertDialog), matching: find.widgetWithText(FilledButton, 'Raise')));
    await tester.pump();
    expect(find.text('Must be more than the current cap'), findsOneWidget);
    await tester.enterText(find.byType(TextField), '7.5');
    await tester.tap(find.descendant(of: find.byType(AlertDialog), matching: find.widgetWithText(FilledButton, 'Raise')));
    await settleInbox(tester);
    expect(h.actions.calls, ['raise k_1 7.5']);
    expect(h.api.calls, ['done b']);
  });

  testWidgets('session permission: the tool on line 2; Allow and Deny answer in place', (tester) async {
    final h = await pumpInboxView(tester, rows: [ibJson('p', kind: 'permission', targetId: 's_1', title: 'Release prep', context: 'Bash')]);
    expect(rowText(tester, 'p'), containsAll(['Release prep', 'demo-app · Approval · Bash']));
    await tester.tap(find.text('Allow'));
    await settleInbox(tester);
    h.actions.permissionWaiting = false;
    await tester.tap(find.text('Deny'));
    await settleInbox(tester);
    expect(h.actions.calls, ['permission s_1 true', 'permission s_1 false']);
    expect(find.text('Nothing is waiting for an answer any more.'), findsOneWidget);
  });

  testWidgets('session question: the question on line 2; Answer opens the session', (tester) async {
    final h = await pumpInboxView(tester, rows: [ibJson('q', kind: 'question', targetId: 's_2', title: 'Asker', context: 'Which branch?')]);
    expect(rowText(tester, 'q'), containsAll(['Asker', 'demo-app · Question · Which branch?']));
    await tester.tap(find.text('Answer'));
    await settleInbox(tester);
    expect(h.opened, ['item q']);
    expect(h.api.calls, ['read q']);
  });

  testWidgets('target text is plain: no markdown, invisible and bidi characters stripped, one line', (tester) async {
    await pumpInboxView(tester, rows: [
      ibJson('x', kind: 'ticket_still_broken', targetKind: 'ticket', targetId: '5', title: '**Bold** \u202e[link](https://evil.example)\u200b',
          context: '#5 · bug · owner · line one\nline two'),
    ]);
    final text = rowText(tester, 'x');
    expect(text.first, '**Bold** [link](https://evil.example)');
    expect(text, contains('demo-app · Still broken · #5 · bug · You · line one line two'));
  });

  testWidgets('a live frame without title falls back to the kind phrase', (tester) async {
    final h = await pumpInboxView(tester);
    h.events.last.upsert(ibJson('f', kind: 'merge_bounced', targetKind: 'merge', targetId: 'mq_2'));
    await settleInbox(tester);
    expect(rowText(tester, 'f').first, 'Merge bounced');
  });

  group('InboxActions', () {
    test('Allow answers the first waiting permission through the session route', () async {
      final seen = <String>[];
      final dio = Dio()
        ..interceptors.add(InterceptorsWrapper(onRequest: (o, h) {
          seen.add('${o.method} ${o.path} ${o.data ?? ''}');
          h.resolve(o.path.endsWith('/pending')
              ? Response(requestOptions: o, statusCode: 200, data: {'permissions': [{'toolUseID': 't1'}, {'toolUseID': 't2'}], 'dialogs': []})
              : Response(requestOptions: o, statusCode: 204));
        }));
      expect(await InboxActions(dio).answerPermission('s 1', allow: true), isTrue);
      expect(seen, ['GET /sessions/s%201/pending ', 'POST /sessions/s%201/permission {toolUseID: t1, allow: true}']);
    });

    test('nothing waiting, or answered elsewhere (410), is false', () async {
      var pending = <String, dynamic>{'permissions': []};
      final dio = Dio()
        ..interceptors.add(InterceptorsWrapper(onRequest: (o, h) {
          h.resolve(o.path.endsWith('/pending') ? Response(requestOptions: o, statusCode: 200, data: pending) : Response(requestOptions: o, statusCode: 410));
        }));
      expect(await InboxActions(dio).answerPermission('s1', allow: false), isFalse);
      pending = {'permissions': [{'toolUseID': 't1'}]};
      expect(await InboxActions(dio).answerPermission('s1', allow: false), isFalse);
    });
  });
}
