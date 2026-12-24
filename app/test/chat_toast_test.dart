import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/chat/presentation/chat_screen.dart';
import 'package:vibemobile/features/chat/presentation/chat_session_controller.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

/// Copy, then paste: the "copied" toast must not sit on the message box.
void main() {
  const session = Session(id: 's1', projectId: 'p1', kind: 'claude', status: 'live', createdAt: '2026-01-01T00:00:00Z');

  for (final keyboard in [0.0, 300.0]) {
    testWidgets('copy toasts stay above the composer (keyboard $keyboard)', (t) async {
      SharedPreferences.setMockInitialValues({});
      t.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (_) async => null);
      addTearDown(() => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
      t.view.devicePixelRatio = 1;
      t.view.physicalSize = const Size(400, 850); // a phone
      t.view.viewInsets = FakeViewPadding(bottom: keyboard);
      addTearDown(t.view.reset);
      final c = ChatSessionController(url: Uri.parse('ws://x/session/s1'), token: 't');
      addTearDown(c.dispose);
      await t.pumpWidget(ProviderScope(
        child: MaterialApp(
          theme: AppTheme.dark,
          home: ChatScreen(creds: const Creds('http://127.0.0.1:1', 't'), session: session, controller: c),
        ),
      ));
      c.applyFrame({'t': 'assistant', 'text': 'Run:\n\n```\nhello\n```'});
      await t.pump(const Duration(seconds: 1));

      Future<void> check(String toast) async {
        await t.pump();
        await t.pump(const Duration(milliseconds: 500));
        expect(find.text(toast), findsOneWidget);
        final bar = find.ancestor(of: find.text(toast), matching: find.byType(Material)).first;
        expect(t.getBottomLeft(bar).dy, lessThanOrEqualTo(t.getTopLeft(find.byType(TextField)).dy));
        await t.tap(find.byType(TextField)); // reachable while the toast shows
        for (var i = 0; i < 8; i++) {
          await t.pump(const Duration(seconds: 1)); // let it leave
        }
        expect(find.text(toast), findsNothing);
      }

      await t.tap(find.byTooltip('Copy code'));
      await check('Code copied');
      await t.tap(find.byType(PopupMenuButton<String>));
      await t.pump();
      await t.pump(const Duration(milliseconds: 500));
      await t.tap(find.text('Copy transcript'));
      await t.pump();
      await t.pump(const Duration(milliseconds: 500));
      await check('Transcript copied');
    });
  }
}
