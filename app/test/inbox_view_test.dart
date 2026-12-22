// Inbox grouping and the Inbox body: sections, badge count source, Done / Snooze.
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_row.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_view.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

import '../screenshots/fakes.dart' show fakeSession;
import 'inbox_fakes.dart';

void main() {
  final t0 = DateTime.utc(2026, 10, 10, 9);
  Duration h(int n) => Duration(hours: n);

  group('groupInbox', () {
    test('groups by project, newest row first inside, newest group first; no project = General', () {
      final groups = groupInbox([
        ib('a', project: 'p1', updated: t0),
        ib('b', project: 'p2', updated: t0.add(h(3))),
        ib('c', project: 'p1', updated: t0.add(h(2))),
        ib('d', project: null, targetKind: 'system', kind: 'system_alert', updated: t0.add(h(1))),
      ], {'p1': 'demo-app', 'p2': 'docs-site'});
      expect(groups.map((g) => g.name), ['docs-site', 'demo-app', 'General']);
      expect(groups[1].items.map((i) => i.id), ['c', 'a']);
      expect(groups[2].projectId, isNull);
    });

    test('a project that no longer exists still gets a group', () {
      final groups = groupInbox([ib('a', project: 'gone')], {});
      expect(groups.single.name, 'Unknown project');
    });

    test('equal timestamps order by id so the list does not shuffle', () {
      final groups = groupInbox([ib('b'), ib('a')], {'p1': 'x'});
      expect(groups.single.items.map((i) => i.id), ['a', 'b']);
    });
  });

  group('row text and times', () {
    test('kinds map to generic text', () {
      expect(inboxKindText('merge_ready'), 'Merge ready to approve');
      expect(inboxKindText('task_review'), 'Task ready for review');
      expect(inboxKindText('system_alert'), 'System alert');
      expect(inboxKindText('usage_reset'), 'Usage window resets soon');
      expect(inboxKindText('cli_permission'), isNot('Needs your attention'));
      expect(inboxKindText('limit_gave_up'), isNot('Needs your attention'));
      expect(inboxKindText('something_new'), 'Needs your attention');
    });

    test('age labels', () {
      final now = DateTime.utc(2026, 10, 10, 12);
      expect(inboxAge(now.subtract(const Duration(seconds: 10)), now), 'now');
      expect(inboxAge(now.subtract(const Duration(minutes: 5)), now), '5m');
      expect(inboxAge(now.subtract(h(3)), now), '3h');
      expect(inboxAge(now.subtract(h(50)), now), '2d');
    });

    test('snooze targets: an hour on, and 9:00 local tomorrow', () {
      final now = DateTime(2026, 10, 10, 22, 30);
      expect(snoozeInOneHour(now), DateTime(2026, 10, 10, 23, 30));
      expect(snoozeTomorrow(now), DateTime(2026, 10, 11, 9));
      expect(snoozeTomorrow(DateTime(2026, 10, 10, 3)), DateTime(2026, 10, 11, 9)); // never "today 9:00"
    });

    test('a malformed row is dropped, a sparse one gets defaults', () {
      expect(InboxItem.tryParse({'kind': 'done'}), isNull);
      expect(InboxItem.tryParse('x'), isNull);
      final i = InboxItem.tryParse({'id': 'a'})!;
      expect(i.count, 1);
      expect(i.isUnread, isTrue);
      expect(i.isOpen(DateTime.now()), isTrue);
    });
  });

  group('InboxView', () {
    late FakeInboxApi api;
    late FakeConnector events;
    late ProviderContainer container;
    final opened = <String>[];

    final projects = [
      const Project(id: 'p1', path: '/w/demo-app', name: 'demo-app'),
      const Project(id: 'p2', path: '/w/docs-site', name: 'a-very-long-project-name-that-keeps-going-and-going-and-going-forever'),
    ];
    final sessions = <Session>[fakeSession('s1', 'Login flow'), fakeSession('s9', 'Background job', projectId: 'p2')];

    Future<void> pump(WidgetTester tester, {List<Map<String, dynamic>> rows = const [], List<Session>? live}) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(360, 800);
      addTearDown(tester.view.reset);
      api = FakeInboxApi()..rows = rows;
      events = FakeConnector();
      opened.clear();
      container = ProviderContainer(overrides: inboxOverrides(api, events));
      addTearDown(container.dispose);
      await tester.pumpWidget(UncontrolledProviderScope(
        container: container,
        child: MaterialApp(
          home: Scaffold(
            body: Consumer(
              builder: (context, ref, _) => InboxView(
                projects: projects,
                sessions: live ?? sessions,
                onOpenItem: (i) => opened.add('item ${i.id}'),
                onOpenSession: (s) => opened.add('session ${s.id}'),
                onRefresh: () async {},
              ),
            ),
          ),
        ),
      ));
      container.read(inboxProvider.notifier).start(testCreds);
      await settleUi(tester);
    }

    testWidgets('By project groups the open rows by project; Working lists running sessions', (tester) async {
      await pump(tester, rows: [
        ibJson('i1', targetId: 's1', project: 'p1', updated: t0.add(h(1))),
        ibJson('i2', kind: 'merge_ready', targetKind: 'merge', targetId: 'm1', project: 'p2', count: 3, updated: t0.add(h(2))),
        ibJson('i3', kind: 'system_alert', targetKind: 'system', targetId: 'system', project: null, updated: t0),
      ]);
      expect(find.text('Needs you · 3'), findsOneWidget);
      await tester.tap(find.byTooltip('View options'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('By project'));
      await tester.pumpAndSettle();
      expect(find.text('demo-app · 1'), findsOneWidget);
      expect(find.textContaining('a-very-long-project-name'), findsWidgets); // ellipsized, no overflow
      expect(find.text('General · 1'), findsOneWidget);
      // session row: its title (no daemon title on the row: the session list's); others: the kind's phrase
      expect(find.descendant(of: find.byKey(const ValueKey('inbox-i1')), matching: find.text('Login flow')), findsOneWidget);
      expect(find.text('Merge ready to approve'), findsOneWidget);
      expect(find.text(' ×3'), findsOneWidget);
      expect(find.text('System alert'), findsOneWidget);
      // newest group first
      expect(tester.getTopLeft(find.text('Merge ready to approve')).dy, lessThan(tester.getTopLeft(find.text('System alert')).dy));
      await tester.tap(find.text('Running · 2 sessions'));
      await tester.pump();
      expect(find.text('Background job'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('empty states for both sections', (tester) async {
      await pump(tester, live: const []);
      expect(find.text('Nothing needs you'), findsOneWidget);
      expect(find.text('Running · nothing'), findsOneWidget);
    });

    testWidgets('only live, openable sessions are listed as working', (tester) async {
      await pump(tester, live: [fakeSession('s1', 'Login flow'), fakeSession('s2', 'Old idea', status: 'idle')]);
      await tester.tap(find.text('Running · 1 session'));
      await tester.pump();
      expect(find.text('Login flow'), findsOneWidget);
      expect(find.text('Old idea'), findsNothing);
    });

    testWidgets('unread rows are bold, read rows are not; the count of unread is what the badge shows', (tester) async {
      await pump(tester, rows: [ibJson('i1'), ibJson('i2', kind: 'done', read: t0)]);
      expect(container.read(inboxProvider).unread, 1);
      await tester.tap(find.text('Done · 1'));
      await tester.pump();
      FontWeight? weight(String key) => tester.widget<Text>(find.descendant(of: find.byKey(ValueKey(key)), matching: find.byType(Text)).first).style?.fontWeight;
      expect(weight('inbox-i1'), FontWeight.w700);
      expect(weight('inbox-i2'), FontWeight.w400);
    });

    testWidgets('Done removes the row, calls the daemon, and the unread count drops', (tester) async {
      await pump(tester, rows: [ibJson('i1'), ibJson('i2', kind: 'done')]);
      expect(container.read(inboxProvider).unread, 2);
      await tester.tap(find.text('Done · 1'));
      await tester.pump();
      await tester.tap(find.descendant(of: find.byKey(const ValueKey('inbox-i1')), matching: find.byTooltip('Done or snooze')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Done'));
      await settleUi(tester);
      expect(find.byKey(const ValueKey('inbox-i1')), findsNothing);
      expect(find.byKey(const ValueKey('inbox-i2')), findsOneWidget);
      expect(api.calls, ['done i1']);
      expect(container.read(inboxProvider).unread, 1);
    });

    testWidgets('Done that fails puts the row back and says so', (tester) async {
      await pump(tester, rows: [ibJson('i1')]);
      api.actionError = Exception('down');
      await tester.tap(find.byTooltip('Done or snooze'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Done'));
      await settleUi(tester);
      expect(find.byKey(const ValueKey('inbox-i1')), findsOneWidget);
      expect(find.text('Could not update the inbox. Try again.'), findsOneWidget);
    });

    testWidgets('Snooze hides the row', (tester) async {
      await pump(tester, rows: [ibJson('i1')]);
      await tester.tap(find.byTooltip('Done or snooze'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Snooze 1 hour'));
      await settleUi(tester);
      expect(find.byKey(const ValueKey('inbox-i1')), findsNothing);
      expect(api.calls, ['snooze i1']);
    });

    testWidgets('tapping a row peeks (marks it read); Open hands it to the host', (tester) async {
      await pump(tester, rows: [ibJson('i1')]);
      // The row's title line: its action buttons (now 48 dp tall) sit lower, so the centre is theirs.
      await tester.tapAt(tester.getTopCenter(find.byKey(const ValueKey('inbox-i1'))) + const Offset(0, 14));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('peek-i1')), findsOneWidget);
      expect(opened, isEmpty);
      await tester.tap(find.descendant(of: find.byKey(const ValueKey('peek-i1')), matching: find.text('Open')));
      await settleUi(tester);
      expect(opened, ['item i1']);
      expect(api.calls, ['read i1']);
      expect(container.read(inboxProvider).unread, 0);
    });

    testWidgets('a pushed frame appears and a remove frame disappears live', (tester) async {
      await pump(tester);
      events.last.upsert(ibJson('i7', kind: 'task_review', targetKind: 'task', targetId: 't1'));
      await settleUi(tester);
      expect(find.text('Done · 1'), findsOneWidget);
      await tester.tap(find.text('Done · 1'));
      await tester.pump();
      expect(find.text('Task ready for review'), findsOneWidget);
      events.last.remove('i7');
      await settleUi(tester);
      expect(find.text('Task ready for review'), findsNothing);
      expect(find.text('Nothing needs you'), findsOneWidget);
    });

    testWidgets('offline: the cached list stays and a hint shows', (tester) async {
      await pump(tester, rows: [ibJson('i1')]);
      expect(find.textContaining('Offline'), findsNothing);
      api.listError = Exception('down');
      await events.last.drop();
      await settleUi(tester, ms: 5);
      expect(find.textContaining('Offline'), findsOneWidget);
      expect(find.byKey(const ValueKey('inbox-i1')), findsOneWidget);
    });

    testWidgets('many rows build lazily', (tester) async {
      await pump(tester, rows: [for (var i = 0; i < 150; i++) ibJson('r$i', project: 'p1', updated: t0.add(Duration(minutes: i)))]);
      expect(find.byType(InboxRow).evaluate().length, lessThan(40));
      await tester.dragUntilVisible(find.text('Running · 2 sessions'), find.byType(ListView), const Offset(0, -600), maxIteration: 200);
      expect(find.text('Running · 2 sessions'), findsOneWidget);
    });
  });
}

/// Real time for the fakes' timers and futures, then a frame for the UI.
Future<void> settleUi(WidgetTester tester, {int ms = 60}) async {
  await tester.runAsync(() => settle(ms));
  await tester.pump(const Duration(milliseconds: 50));
}
