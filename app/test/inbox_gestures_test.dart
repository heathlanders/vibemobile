// Inbox triage (proposals 79 U1b, 84 L3): on the phone swipe right = Done, left = Snooze
// (sent when the Undo snackbar closes) and a tap peeks; on the desktop list + detail with J/K move, E done, H snooze, Enter open, Space peek.
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';

import 'inbox_fakes.dart';

void main() {
  final t0 = DateTime.now().toUtc().subtract(const Duration(hours: 5));
  // Needs you lists oldest first: a, b, c.
  List<Map<String, dynamic>> rows() => [
        ibJson('a', kind: 'question', title: 'First', context: 'Which branch?', updated: t0),
        ibJson('b', kind: 'merge_bounced', targetKind: 'merge', targetId: 'mq_1', title: 'Second', updated: t0.add(const Duration(minutes: 1))),
        ibJson('c', kind: 'system_alert', targetKind: 'system', targetId: 'system', project: null, title: 'Third', updated: t0.add(const Duration(minutes: 2))),
      ];

  /// Let the Undo snackbar time out, then the call land.
  Future<void> undoTimesOut(WidgetTester tester) async {
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
    await settleInbox(tester);
  }

  group('phone', () {
    testWidgets('swipe right marks Done', (tester) async {
      final h = await pumpInboxView(tester, rows: rows());
      await tester.drag(find.text('First'), const Offset(300, 0));
      await tester.pumpAndSettle();
      await settleInbox(tester);
      expect(h.api.calls, isEmpty); // held while Undo is offered
      await undoTimesOut(tester);
      expect(h.api.calls, ['done a']);
      expect(find.text('First'), findsNothing);
      expect(h.container.read(inboxProvider).items.map((i) => i.id), unorderedEquals(['b', 'c']));
    });

    testWidgets('swipe left snoozes for an hour', (tester) async {
      final h = await pumpInboxView(tester, rows: rows());
      await tester.drag(find.text('Second'), const Offset(-300, 0));
      await tester.pumpAndSettle();
      await undoTimesOut(tester);
      expect(h.api.calls, ['snooze b']);
      expect(find.text('Second'), findsNothing);
    });

    testWidgets('a failed swipe brings the row back', (tester) async {
      final h = await pumpInboxView(tester, rows: rows());
      h.api.actionError = Exception('down');
      await tester.drag(find.text('First'), const Offset(300, 0));
      await tester.pumpAndSettle();
      await undoTimesOut(tester);
      expect(find.text('First'), findsOneWidget);
      expect(find.text('Could not update the inbox. Try again.'), findsOneWidget);
    });

    testWidgets('tap peeks in a bottom sheet with the whole context and every action', (tester) async {
      final h = await pumpInboxView(tester, rows: rows());
      await tester.tap(find.text('First'));
      await tester.pumpAndSettle();
      final peek = find.byKey(const ValueKey('peek-a'));
      expect(find.descendant(of: find.byType(BottomSheet), matching: peek), findsOneWidget);
      expect(find.descendant(of: peek, matching: find.text('Which branch?')), findsOneWidget);
      for (final a in ['Answer', 'Open', 'Done', 'Snooze 1 hour', 'Until tomorrow']) {
        expect(find.descendant(of: peek, matching: find.text(a)), findsOneWidget, reason: a);
      }
      await tester.tap(find.descendant(of: peek, matching: find.text('Done')));
      await settleInbox(tester);
      expect(h.api.calls, ['read a', 'done a']);
      expect(find.byType(BottomSheet), findsNothing);
    });
  });

  group('desktop', () {
    Finder detail(String id) => find.descendant(of: find.byType(SingleChildScrollView), matching: find.byKey(ValueKey('peek-$id')));

    Future<void> key(WidgetTester tester, LogicalKeyboardKey k) async {
      await tester.sendKeyEvent(k);
      await tester.pump();
    }

    testWidgets('list left, detail right; J/K move the selection', (tester) async {
      await pumpInboxView(tester, size: desktopSize, rows: rows());
      expect(find.text('Select a row'), findsOneWidget);
      expect(tester.getTopLeft(find.byKey(const ValueKey('inbox-a'))).dx, lessThan(640));
      await key(tester, LogicalKeyboardKey.keyJ);
      expect(detail('a'), findsOneWidget);
      expect(tester.getTopLeft(detail('a')).dx, greaterThan(640));
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.keyJ); // stops at the end
      expect(detail('c'), findsOneWidget);
      await key(tester, LogicalKeyboardKey.keyK);
      expect(detail('b'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });

    testWidgets('E marks the selected row done and selects the next', (tester) async {
      final h = await pumpInboxView(tester, size: desktopSize, rows: rows());
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.keyE);
      await settleInbox(tester);
      expect(h.api.calls, ['done a']);
      expect(detail('b'), findsOneWidget);
    });

    testWidgets('H snoozes the selected row', (tester) async {
      final h = await pumpInboxView(tester, size: desktopSize, rows: rows());
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.keyH);
      await settleInbox(tester);
      expect(h.api.calls, ['snooze b']);
      expect(detail('c'), findsOneWidget);
    });

    testWidgets('Enter opens the selected row (and marks it read)', (tester) async {
      final h = await pumpInboxView(tester, size: desktopSize, rows: rows());
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.enter);
      await settleInbox(tester);
      expect(h.opened, ['item a']);
      expect(h.api.calls, ['read a']);
    });

    testWidgets('Space peeks the selected row', (tester) async {
      final h = await pumpInboxView(tester, size: desktopSize, rows: rows());
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.keyJ);
      await key(tester, LogicalKeyboardKey.space);
      await tester.pumpAndSettle();
      expect(find.descendant(of: find.byType(BottomSheet), matching: find.byKey(const ValueKey('peek-b'))), findsOneWidget);
      expect(h.api.calls, ['read b']);
    });

    testWidgets('a click selects the row; no swipe on the desktop', (tester) async {
      final h = await pumpInboxView(tester, size: desktopSize, rows: rows());
      await tester.tap(find.text('Third'));
      await tester.pump();
      expect(detail('c'), findsOneWidget);
      await tester.drag(find.text('First'), const Offset(300, 0));
      await tester.pumpAndSettle();
      await settleInbox(tester);
      expect(h.api.calls, ['read c']);
      expect(find.text('First'), findsOneWidget);
      await key(tester, LogicalKeyboardKey.keyK); // keys still work after a click
      expect(detail('b'), findsOneWidget);
    });
  });
}
