import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/session_attention.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/dashboard/presentation/dashboard_screen.dart';
import 'package:vibemobile/features/dashboard/presentation/desktop_shell.dart';
import 'package:vibemobile/features/inbox/data/inbox_notifier.dart';
import 'package:vibemobile/features/inbox/presentation/inbox_screen.dart';
import 'package:vibemobile/features/prompts/presentation/prompt_list_screen.dart';
import 'package:vibemobile/features/usage/presentation/usage_screen.dart';
import 'package:vibemobile/features/workspace/presentation/workspace_screen.dart';

import 'inbox_fakes.dart';

void main() {
  const creds = Creds('http://127.0.0.1:1', 't');

  /// The pages fetch on mount (the test binding answers every request with a
  /// 400). Dio runs its stages on timers that need fake time to advance, then
  /// real time for the I/O; drain both so no timer outlives the test.
  Future<void> drainRequests(WidgetTester tester) async {
    for (var round = 0; round < 3; round++) {
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 10));
      }
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    }
    await tester.pump(const Duration(milliseconds: 10));
  }

  testWidgets('workspace: empty state, Ctrl+K opens the palette', (tester) async {
    // 1280 logical px: the default 3x ratio would make this window compact.
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.binding.setSurfaceSize(const Size(1280, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(const ProviderScope(child: MaterialApp(home: WorkspaceScreen(creds: creds))));
    await tester.pump();

    expect(find.text('No session open'), findsOneWidget);
    expect(find.text('Projects'), findsOneWidget); // sidebar header

    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await tester.pump();
    expect(find.text('Open session…'), findsOneWidget);

    await drainRequests(tester);
  });

  testWidgets('rail swaps pages in place; no Projects or Multi-chat page (79 U1)', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1280, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(const ProviderScope(child: MaterialApp(home: DesktopShell(creds: creds))));

    expect(find.byType(NavigationRail), findsOneWidget);
    Finder rail(String label) => find.descendant(of: find.byType(NavigationRail), matching: find.text(label));
    expect(find.byType(WorkspaceScreen), findsOneWidget); // home page
    // The Workspace is the only project home; Multi-chat lives in the Ctrl+K palette.
    expect(rail('Projects'), findsNothing);
    expect(rail('Multi-chat'), findsNothing);
    for (final label in ['Workspace', 'Inbox', 'Runs', 'Prompts', 'Search', 'Usage', 'System', 'Settings']) {
      expect(rail(label), findsOneWidget, reason: label);
    }

    await tester.tap(rail('Prompts'));
    await tester.pump();
    expect(find.byType(PromptListScreen), findsOneWidget);
    expect(find.byType(DashboardScreen), findsNothing);
    expect(find.byType(BackButton), findsNothing); // a page, not a pushed route
    // The workspace stays mounted (offstage) so its tabs keep their sockets.
    expect(find.byType(WorkspaceScreen, skipOffstage: false), findsOneWidget);

    await tester.tap(rail('Usage'));
    await tester.pump();
    expect(find.byType(UsageScreen), findsOneWidget);

    await drainRequests(tester);
  });

  testWidgets('the attention badge sits on Inbox (unread rows), not on Workspace', (tester) async {
    await tester.binding.setSurfaceSize(const Size(1280, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final api = FakeInboxApi()
      ..rows = [ibJson('i1'), ibJson('i2', kind: 'done'), ibJson('i3', kind: 'done', read: DateTime.utc(2026, 10, 10, 10))];
    final events = FakeConnector();
    await tester.pumpWidget(ProviderScope(
      overrides: inboxOverrides(api, events),
      child: const MaterialApp(home: DesktopShell(creds: creds)),
    ));
    Finder rail(String label) => find.descendant(of: find.byType(NavigationRail), matching: find.text(label));
    expect(rail('Inbox'), findsOneWidget);
    expect(rail('Live'), findsNothing);

    ProviderScope.containerOf(tester.element(find.byType(DesktopShell))).read(inboxProvider.notifier).start(testCreds);
    await tester.runAsync(() => settle(60));
    await tester.pump(const Duration(milliseconds: 50));

    // Unread count lives in the Inbox icon's badge only.
    FlashingBadge inboxBadge() => tester.widgetList<FlashingBadge>(find.byType(FlashingBadge)).single;
    expect(inboxBadge().count, 2);
    expect(find.descendant(of: find.byType(FlashingBadge), matching: find.byIcon(Icons.inbox_outlined)), findsOneWidget);
    expect(find.descendant(of: find.byType(FlashingBadge), matching: find.byIcon(Icons.space_dashboard_outlined)), findsNothing);

    // A chat flagged by the old in-memory attention no longer lights the rail.
    ProviderScope.containerOf(tester.element(find.byType(DesktopShell))).read(sessionAttentionProvider.notifier).raise('s1', Attention.done);
    await tester.pump(const Duration(milliseconds: 50));
    expect(inboxBadge().count, 2);

    await tester.tap(rail('Inbox'));
    await tester.pump();
    expect(find.byType(InboxScreen), findsOneWidget);
    expect(find.text('Needs you · 1'), findsOneWidget);
    expect(find.text('In review · 2'), findsOneWidget);

    await drainRequests(tester);
  });
}
