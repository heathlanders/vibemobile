// Inbox sections (proposals 79 U1b, 84 L3): Needs you, Running (one count line), Done
// (In review then FYI, collapsed, Clear all), snoozed behind a count; filters by project
// and section.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/domain/inbox_item.dart';
import 'package:vibemobile/features/runs/domain/run.dart';

import '../screenshots/fakes.dart' show fakeSession;
import 'inbox_fakes.dart';

void main() {
  final t0 = DateTime.now().toUtc().subtract(const Duration(hours: 5));
  DateTime at(int min) => t0.add(Duration(minutes: min));

  group('sectionInbox', () {
    test('the daemon section wins; without one the kind decides, like sectionOf', () {
      final s = sectionInbox([
        ib('a', kind: 'done'),
        InboxItem.tryParse(ibJson('b', kind: 'done', section: 'needs_you'))!,
        ib('c', kind: 'ticket_reply', targetKind: 'ticket'),
        ib('d', kind: 'limit_continued'),
      ]);
      expect(s[InboxSection.review]!.map((i) => i.id), ['a']);
      expect(s[InboxSection.needsYou]!.map((i) => i.id), ['b', 'd']);
      expect(s[InboxSection.fyi]!.map((i) => i.id), ['c']);
    });

    test('labels reuse the Runs lanes', () {
      expect(InboxSection.needsYou.label, Lane.needsYou.label);
      expect(InboxSection.review.label, Lane.review.label);
      expect(inboxWorkingLabel, Lane.working.label);
    });
  });

  testWidgets('Needs you: permissions first, then the longest waiting first; each row has its action', (tester) async {
    await pumpInboxView(tester, rows: [
      ibJson('q', kind: 'question', title: 'Asker', context: 'Which branch?', updated: at(10)),
      ibJson('m', kind: 'merge_ready', targetKind: 'merge', targetId: 'mq_1', title: 'Fix pager', context: 'vibe/s_1 → main', updated: at(5)),
      ibJson('p', kind: 'permission', title: 'Release prep', context: 'Bash', updated: at(30)),
    ]);
    expect(find.text('Needs you · 3'), findsOneWidget);
    final ys = [for (final t in ['Release prep', 'Fix pager', 'Asker']) tester.getTopLeft(find.text(t)).dy];
    expect(ys, orderedEquals([...ys]..sort()));
    expect(find.text('Allow'), findsOneWidget);
    expect(find.text('Merge'), findsOneWidget);
    expect(find.text('Answer'), findsOneWidget);
    expect(find.text('Nothing needs you'), findsNothing);
  });

  testWidgets('Done: In review rows newest first, then FYI; collapsed, and it folds', (tester) async {
    await pumpInboxView(tester, rows: [
      ibJson('d1', kind: 'done', title: 'Older run', updated: at(1)),
      ibJson('d2', kind: 'task_review', targetKind: 'task', targetId: 'k_1', title: 'Newer task', updated: at(20)),
      ibJson('r1', kind: 'ticket_reply', targetKind: 'ticket', targetId: '4', title: 'A reply', updated: at(30)),
    ]);
    expect(find.text('Needs you'), findsOneWidget); // no count when empty
    expect(find.text('Nothing needs you'), findsOneWidget);
    expect(find.text('Done · 3'), findsOneWidget);
    expect(find.text('Older run'), findsNothing); // collapsed
    await tester.tap(find.text('Done · 3'));
    await tester.pump();
    final ys = [for (final t in ['Newer task', 'Older run', 'A reply']) tester.getTopLeft(find.text(t)).dy];
    expect(ys, orderedEquals([...ys]..sort()));
    await tester.tap(find.text('Done · 3'));
    await tester.pump();
    expect(find.text('Older run'), findsNothing);
  });

  testWidgets('FYI sits in Done; Clear all marks every Done row done', (tester) async {
    final h = await pumpInboxView(tester, rows: [
      ibJson('r1', kind: 'ticket_reply', targetKind: 'ticket', targetId: '4', title: 'Login fails'),
      ibJson('r2', kind: 'usage_reset', targetKind: 'system', targetId: 'usage', project: null, title: 'Usage'),
      ibJson('n1', kind: 'permission', title: 'Keep me'),
    ]);
    expect(find.text('Done · 2'), findsOneWidget);
    expect(find.text('Login fails'), findsNothing); // collapsed
    await tester.tap(find.text('Done · 2'));
    await tester.pump();
    expect(find.text('Login fails'), findsOneWidget);
    await tester.tap(find.text('Clear all'));
    await settleInbox(tester);
    expect(h.api.calls..sort(), ['done r1', 'done r2']);
    expect(find.textContaining('Done ·'), findsNothing);
    expect(find.text('Keep me'), findsOneWidget);
    expect(h.container.read(inboxProvider).items.map((i) => i.id), ['n1']);
  });

  testWidgets('Running: one count line of running sessions and runs that expands', (tester) async {
    final h = await pumpInboxView(
      tester,
      sessions: [fakeSession('s1', 'Login flow'), fakeSession('s2', 'Docs', projectId: 'p2'), fakeSession('s3', 'Idle one', status: 'idle')],
      runs: [const RunSummary(id: 'r_1', projectId: 'p1', title: 'Nightly', state: 'running')],
    );
    expect(find.text('Running · 2 sessions, 1 run'), findsOneWidget);
    expect(find.text('Login flow'), findsNothing);
    await tester.tap(find.text('Running · 2 sessions, 1 run'));
    await tester.pump();
    expect(find.text('Login flow'), findsOneWidget);
    expect(find.text('Nightly'), findsOneWidget);
    expect(find.text('Idle one'), findsNothing);
    await tester.tap(find.text('Docs'));
    expect(h.opened, ['session s2']);
  });

  testWidgets('snoozed rows hide behind a count, and follow live frames', (tester) async {
    final later = DateTime.now().add(const Duration(hours: 2));
    final h = await pumpInboxView(tester, rows: [
      ibJson('z', kind: 'done', title: 'Sleeping', snoozed: later),
      ibJson('a', kind: 'permission', title: 'Awake'),
    ]);
    expect(find.text('Snoozed · 1'), findsOneWidget);
    expect(find.text('Sleeping'), findsNothing);
    await tester.tap(find.text('Snoozed · 1'));
    await tester.pump();
    expect(find.text('Sleeping'), findsOneWidget);
    // Snoozing a row moves it behind the count when the daemon's frame lands.
    h.events.last.upsert(ibJson('a', kind: 'permission', title: 'Awake', snoozed: later, updated: DateTime.now()));
    await settleInbox(tester);
    expect(find.text('Snoozed · 2'), findsOneWidget);
    h.events.last.remove('z');
    await settleInbox(tester);
    expect(find.text('Snoozed · 1'), findsOneWidget);
  });

  testWidgets('project filter (multi-select) narrows every section; nothing is kept', (tester) async {
    await pumpInboxView(tester, rows: [
      ibJson('a', kind: 'permission', project: 'p1', title: 'From demo'),
      ibJson('b', kind: 'permission', project: 'p2', title: 'From docs'),
      ibJson('c', kind: 'system_alert', targetKind: 'system', targetId: 'system', project: null, title: 'Box'),
    ]);
    expect(find.text('Needs you · 3'), findsOneWidget);
    await tester.tap(find.text('All projects'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('inbox-filter-p2')).first);
    await tester.pumpAndSettle();
    expect(find.text('Needs you · 1'), findsOneWidget);
    expect(find.text('From demo'), findsNothing);
    expect(find.text('From docs'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('inbox-filter--')).first); // General: no project
    await tester.pumpAndSettle();
    expect(find.text('Needs you · 2'), findsOneWidget);
    expect(find.text('Box'), findsOneWidget);
    await tester.tapAt(const Offset(350, 780)); // close the menu
    await tester.pumpAndSettle();
    expect(find.text('2 projects'), findsOneWidget);
  });

  testWidgets('section filter shows one section, opened', (tester) async {
    await pumpInboxView(tester, rows: [
      ibJson('a', kind: 'permission', title: 'Blocking'),
      ibJson('f', kind: 'ticket_reply', targetKind: 'ticket', targetId: '4', title: 'A reply'),
    ]);
    await tester.tap(find.byTooltip('View options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('FYI'));
    await tester.pumpAndSettle();
    expect(find.text('Blocking'), findsNothing);
    expect(find.text('A reply'), findsOneWidget); // opened though Done is collapsed by default
    expect(find.textContaining('Running'), findsNothing);
    expect(find.text('FYI'), findsOneWidget); // the header names the section filter
  });

  testWidgets('By project groups every open row under its project', (tester) async {
    await pumpInboxView(tester, rows: [
      ibJson('a', kind: 'permission', project: 'p1', title: 'One', updated: at(1)),
      ibJson('b', kind: 'done', project: 'p1', title: 'Two', updated: at(2)),
      ibJson('c', kind: 'ticket_reply', targetKind: 'ticket', targetId: '4', project: 'p2', title: 'Three', updated: at(3)),
    ]);
    await tester.tap(find.byTooltip('View options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('By project'));
    await tester.pumpAndSettle();
    expect(find.text('docs-site · 1'), findsOneWidget);
    expect(find.text('demo-app · 2'), findsOneWidget);
    expect(find.text('Three'), findsOneWidget); // FYI rows are not folded here
    expect(tester.getTopLeft(find.text('docs-site · 1')).dy, lessThan(tester.getTopLeft(find.text('demo-app · 2')).dy));
  });
}
