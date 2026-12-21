// Proposal 84 L3: Inbox by state with less chrome. One header row on the phone, Allow and
// Deny on one line, swipe to Done / Snooze with Undo, at most one pill per row, and every
// earlier action still reachable behind a tap.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_row.dart';

import 'inbox_fakes.dart';

void main() {
  final t0 = DateTime.now().toUtc().subtract(const Duration(hours: 5));
  List<Map<String, dynamic>> rows() => [
        ibJson('p', kind: 'permission', title: 'Release prep', context: 'Bash', updated: t0),
        ibJson('q', kind: 'question', project: 'p2', title: 'Asker', context: 'Which branch?', updated: t0.add(const Duration(minutes: 1))),
        ibJson('d', kind: 'task_review', targetKind: 'task', targetId: 'k_1', title: 'Review me', updated: t0),
        ibJson('f', kind: 'ticket_reply', targetKind: 'ticket', targetId: '4', title: 'A reply', updated: t0),
      ];

  Future<void> undoTimesOut(WidgetTester tester) async {
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
    await settleInbox(tester);
  }

  testWidgets('the header is one row on a phone; grouping and section sit behind one menu', (tester) async {
    await pumpInboxView(tester, rows: rows());
    final filter = find.text('All projects');
    final options = find.byTooltip('View options');
    expect(filter, findsOneWidget);
    expect(options, findsOneWidget);
    expect((tester.getCenter(filter).dy - tester.getCenter(options).dy).abs(), lessThan(4));
    // Nothing else stacked in the header: the first group starts right below one row.
    expect(tester.getTopLeft(find.text('Needs you · 2')).dy, lessThan(72));
    expect(find.text('By state'), findsNothing);
    expect(find.text('All sections'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('groups read Needs you, Running, Done', (tester) async {
    await pumpInboxView(tester, rows: rows());
    final ys = [for (final t in ['Needs you · 2', 'Running · nothing', 'Done · 2']) tester.getTopLeft(find.text(t)).dy];
    expect(ys, orderedEquals([...ys]..sort()));
  });

  testWidgets('Allow and Deny share one line', (tester) async {
    await pumpInboxView(tester, rows: rows());
    expect(tester.getTopLeft(find.text('Allow')).dy, tester.getTopLeft(find.text('Deny')).dy);
    expect(tester.getTopLeft(find.text('Deny')).dx, greaterThan(tester.getTopRight(find.text('Allow')).dx));
    expect(tester.takeException(), isNull);
  });

  testWidgets('swipe right is Done; Undo brings the row back and nothing is sent', (tester) async {
    final h = await pumpInboxView(tester, rows: rows());
    await tester.drag(find.text('Release prep'), const Offset(300, 0));
    await tester.pumpAndSettle();
    expect(find.text('Release prep'), findsNothing);
    expect(find.text('Marked done'), findsOneWidget);
    await tester.tap(find.text('Undo'));
    await tester.pumpAndSettle();
    expect(find.text('Release prep'), findsOneWidget);
    await undoTimesOut(tester);
    expect(h.api.calls, isEmpty);
    expect(find.text('Release prep'), findsOneWidget);
  });

  testWidgets('swipe right is Done; without Undo the call goes out', (tester) async {
    final h = await pumpInboxView(tester, rows: rows());
    await tester.drag(find.text('Release prep'), const Offset(300, 0));
    await tester.pumpAndSettle();
    await undoTimesOut(tester);
    expect(h.api.calls, ['done p']);
    expect(find.text('Release prep'), findsNothing);
  });

  testWidgets('swipe left snoozes; a second swipe commits the first at once', (tester) async {
    final h = await pumpInboxView(tester, rows: rows());
    await tester.drag(find.text('Asker'), const Offset(-300, 0));
    await tester.pumpAndSettle();
    expect(find.text('Snoozed for an hour'), findsOneWidget);
    await tester.drag(find.text('Release prep'), const Offset(300, 0));
    await tester.pumpAndSettle();
    await settleInbox(tester);
    expect(h.api.calls, ['snooze q']);
    await undoTimesOut(tester);
    expect(h.api.calls, ['snooze q', 'done p']);
  });

  testWidgets('no row has more than one pill; the project is quiet text, dropped when filtered to it', (tester) async {
    await pumpInboxView(tester, rows: rows());
    await tester.tap(find.text('Done · 2'));
    await tester.pump();
    bool pill(Widget w) =>
        w is Chip || w is RawChip || (w is Container && w.decoration is BoxDecoration && (w.decoration! as BoxDecoration).borderRadius != null);
    final rowsShown = find.byType(InboxRow);
    expect(rowsShown, findsNWidgets(4));
    for (final row in rowsShown.evaluate()) {
      final pills = find.descendant(of: find.byWidget(row.widget), matching: find.byWidgetPredicate(pill));
      expect(pills.evaluate().length, lessThanOrEqualTo(1));
    }
    expect(find.text('docs-site · Question · Which branch?'), findsOneWidget);

    await tester.tap(find.text('All projects'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('inbox-filter-p2')).first);
    await tester.pumpAndSettle();
    await tester.tapAt(const Offset(350, 780)); // close the menu
    await tester.pumpAndSettle();
    expect(find.text('Question · Which branch?'), findsOneWidget);
  });

  testWidgets('every earlier action is still reachable', (tester) async {
    await pumpInboxView(tester, rows: rows());
    // Grouping and section filter.
    await tester.tap(find.byTooltip('View options'));
    await tester.pumpAndSettle();
    for (final t in ['By state', 'By project', 'All sections', 'Needs you', 'In review', 'FYI']) {
      expect(find.widgetWithText(MenuItemButton, t), findsOneWidget, reason: t);
    }
    await tester.tap(find.text('By project'));
    await tester.pumpAndSettle();
    expect(find.text('demo-app · 3'), findsOneWidget);
    // Project filter.
    await tester.tap(find.text('All projects'));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('inbox-filter-p1')), findsWidgets);
    await tester.tapAt(const Offset(350, 780));
    await tester.pumpAndSettle();
    // Row menu.
    await tester.tap(find.descendant(of: find.byKey(const ValueKey('inbox-p')), matching: find.byTooltip('Done or snooze')));
    await tester.pumpAndSettle();
    for (final t in ['Open', 'Done', 'Snooze 1 hour', 'Snooze until tomorrow 9:00']) {
      expect(find.text(t), findsOneWidget, reason: t);
    }
    await tester.tapAt(const Offset(10, 790));
    await tester.pumpAndSettle();
    // Peek keeps every action.
    await tester.tap(find.text('Release prep'));
    await tester.pumpAndSettle();
    final peek = find.byKey(const ValueKey('peek-p'));
    for (final t in ['Allow', 'Deny', 'Open', 'Done', 'Snooze 1 hour', 'Until tomorrow']) {
      expect(find.descendant(of: peek, matching: find.text(t)), findsOneWidget, reason: t);
    }
    Navigator.of(tester.element(peek)).pop();
    await tester.pumpAndSettle();
    // Back by state: Done opens and keeps Clear all.
    await tester.tap(find.byTooltip('View options'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('By state'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Done · 2'));
    await tester.pump();
    expect(find.text('Clear all'), findsOneWidget);
    expect(find.text('Review me'), findsOneWidget);
  });
}
