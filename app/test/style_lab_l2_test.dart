import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/chat/presentation/chat_screen.dart';
import 'package:vibemobile/features/chat/presentation/chat_session_controller.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

// Proposal 84 L2: tool calls as collapsible Warp-style blocks.

Map<String, dynamic> _tool(String name, Map<String, dynamic> input, {String? result, String id = 't'}) => {
  'role': 'tool',
  'tool_json': jsonEncode({'name': name, 'input': input, 'id': id, 'result': ?result}),
};

ChatSessionController _controller(List<Map<String, dynamic>> rows) {
  final c = ChatSessionController(url: Uri.parse('ws://x/session/s1'), token: 't');
  c.applyFrame({'t': 'history', 'messages': rows});
  return c;
}

Future<void> _pump(WidgetTester tester, ChatSessionController c, {bool disableAnimations = false}) async {
  SharedPreferences.setMockInitialValues({});
  await tester.pumpWidget(
    ProviderScope(
      child: MaterialApp(
        theme: AppTheme.dark,
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(disableAnimations: disableAnimations),
          child: child!,
        ),
        home: ChatScreen(
          creds: const Creds('http://127.0.0.1:1', 't'),
          session: const Session(id: 's1', projectId: 'p', kind: 'claude', status: 'live', createdAt: 't'),
          controller: c,
        ),
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 300));
  await tester.pump(const Duration(milliseconds: 300));
}

/// Tap, then let the frame-after-tap start and finish any fade.
Future<void> _tap(WidgetTester tester, Finder f) async {
  await tester.tap(f);
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
}

/// The product of the [Opacity] ancestors of [f] — 1.0 when nothing fades it.
double _fade(WidgetTester tester, Finder f) =>
    tester.widgetList<Opacity>(find.ancestor(of: f, matching: find.byType(Opacity))).fold(1.0, (a, o) => a * o.opacity);

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('a tool call renders as one header line and unfolds on tap', (tester) async {
    final c = _controller([
      {'role': 'user', 'content': 'go'},
      _tool('Bash', {'command': 'npm test\nmore'}, result: 'ALL-PASSED'),
    ]);
    addTearDown(c.dispose);
    await _pump(tester, c);

    // The run is folded: just its header.
    expect(find.text('1 tool call'), findsOneWidget);
    expect(find.text('Bash'), findsNothing);
    await _tap(tester, find.text('1 tool call'));

    // The call's header: name, short target (first line only), done status; output folded.
    expect(find.text('Bash'), findsOneWidget);
    expect(find.text('npm test'), findsOneWidget);
    expect(find.byIcon(Icons.check), findsOneWidget);
    expect(find.textContaining('ALL-PASSED'), findsNothing);

    await _tap(tester, find.text('Bash'));
    expect(find.textContaining('ALL-PASSED'), findsOneWidget);

    await _tap(tester, find.text('Bash'));
    expect(find.textContaining('ALL-PASSED'), findsNothing);
  });

  testWidgets('the group header counts calls and edits', (tester) async {
    final c = _controller([
      {'role': 'user', 'content': 'go'},
      _tool('Read', {'file_path': '/r/a.dart'}, result: 'x', id: '1'),
      _tool('Edit', {'file_path': '/r/a.dart'}, result: 'ok', id: '2'),
      _tool('Bash', {'command': 'ls'}, result: 'x', id: '3'),
      _tool('Write', {'file_path': '/r/b.dart'}, result: 'ok', id: '4'),
      _tool('Read', {'file_path': '/r/c.dart'}, result: 'x', id: '5'),
    ]);
    addTearDown(c.dispose);
    await _pump(tester, c);
    expect(find.textContaining('5 tool calls · 2 edits'), findsOneWidget);
  });

  testWidgets('the live run is open with its newest call expanded; earlier calls fold', (tester) async {
    final c = _controller([
      {'role': 'user', 'content': 'go'},
      _tool('Read', {'file_path': '/r/a.dart'}, result: 'OLD-OUTPUT', id: '1'),
      _tool('Bash', {'command': 'sleep 9'}, id: '2'),
    ]);
    addTearDown(c.dispose);
    c.busy = true;
    await _pump(tester, c);
    expect(find.text('a.dart'), findsOneWidget, reason: 'live run is open');
    expect(find.text('sleep 9'), findsOneWidget);
    expect(find.textContaining('OLD-OUTPUT'), findsNothing, reason: 'earlier call stays folded');
    expect(find.text('\$ sleep 9'), findsOneWidget, reason: 'newest call is expanded');
    expect(find.byType(CircularProgressIndicator), findsWidgets);
  });

  testWidgets('approval buttons stay visible while the tool block is collapsed', (tester) async {
    final c = _controller([
      {'role': 'user', 'content': 'go'},
      _tool('Read', {'file_path': '/r/a.dart'}, result: 'x', id: '1'),
    ]);
    addTearDown(c.dispose);
    c.applyFrame({
      't': 'permission_request',
      'toolUseID': 'p1',
      'toolName': 'Bash',
      'input': {'command': 'rm x'},
    });
    await _pump(tester, c);
    expect(find.text('1 tool call'), findsOneWidget);
    expect(find.text('Read'), findsNothing, reason: 'block collapsed');
    expect(find.widgetWithText(FilledButton, 'Allow'), findsOneWidget);
    expect(find.widgetWithText(TextButton, 'Deny'), findsOneWidget);
  });

  testWidgets('no expand animation when the platform disables animations', (tester) async {
    final c = _controller([
      {'role': 'user', 'content': 'go'},
      _tool('Bash', {'command': 'ls'}, result: 'OUT'),
    ]);
    addTearDown(c.dispose);
    await _pump(tester, c, disableAnimations: true);
    await tester.tap(find.text('1 tool call'));
    await tester.pump();
    expect(find.text('Bash'), findsOneWidget, reason: 'open in one frame');
    expect(_fade(tester, find.text('Bash')), 1.0, reason: 'fully shown, no fade');
  });

  testWidgets('expanding animates when animations are on', (tester) async {
    final c = _controller([
      {'role': 'user', 'content': 'go'},
      _tool('Bash', {'command': 'ls'}, result: 'OUT'),
    ]);
    addTearDown(c.dispose);
    await _pump(tester, c);
    await tester.tap(find.text('1 tool call'));
    await tester.pump();
    expect(_fade(tester, find.text('Bash')), lessThan(1.0), reason: 'the unfolded body fades in');
    await tester.pump(const Duration(milliseconds: 400));
    expect(_fade(tester, find.text('Bash')), 1.0);
  });

  testWidgets('a block opened by default (live run) renders without a fade', (tester) async {
    final c = _controller([
      {'role': 'user', 'content': 'go'},
      _tool('Read', {'file_path': '/r/a.dart'}, result: 'x', id: '1'),
    ]);
    addTearDown(c.dispose);
    await _pump(tester, c);
    c.busy = true;
    c.applyFrame({
      't': 'tool_use',
      'name': 'Bash',
      'input': {'command': 'sleep 9'},
      'id': '2',
    });
    await tester.pump();
    expect(find.text('sleep 9'), findsOneWidget, reason: 'live run opened itself');
    expect(_fade(tester, find.text('sleep 9')), 1.0, reason: 'no tap, no motion');
    expect(_fade(tester, find.text('\$ sleep 9')), 1.0);
  });

  testWidgets('an open block scrolled away and back renders statically', (tester) async {
    final c = _controller([
      for (var i = 0; i < 60; i++) ...[
        {'role': 'user', 'content': 'question $i'},
        {'role': 'assistant', 'content': 'answer $i'},
      ],
      _tool('Bash', {'command': 'ls'}, result: 'OUT'),
      // Not the newest row: that one has its own entrance (FadeSlideIn).
      {'role': 'assistant', 'content': 'done'},
    ]);
    addTearDown(c.dispose);
    await _pump(tester, c);
    final scroll = tester.widget<ListView>(find.byType(ListView).first).controller!;
    scroll.jumpTo(scroll.position.maxScrollExtent);
    await tester.pump();
    await _tap(tester, find.text('1 tool call'));
    expect(find.text('Bash'), findsOneWidget);
    // Let the tap's ink splash finish: an active splash keeps its row alive.
    await tester.pump(const Duration(seconds: 2));

    scroll.jumpTo(0);
    await tester.pump();
    expect(find.text('Bash', skipOffstage: false), findsNothing, reason: 'row recycled away');
    scroll.jumpTo(scroll.position.maxScrollExtent);
    await tester.pump();
    expect(find.text('Bash'), findsOneWidget, reason: 'still open');
    expect(_fade(tester, find.text('Bash')), 1.0, reason: 'recycled row must not replay the fade');
  });

  testWidgets('a 500-message transcript builds only the visible blocks', (tester) async {
    final rows = <Map<String, dynamic>>[];
    for (var i = 0; i < 125; i++) {
      rows
        ..add({'role': 'user', 'content': 'question $i'})
        ..add(_tool('Read', {'file_path': '/r/f$i.dart'}, result: 'x', id: 'r$i'))
        ..add(_tool('Bash', {'command': 'echo $i'}, result: 'x', id: 'b$i'))
        ..add({'role': 'assistant', 'content': 'answer $i'});
    }
    final c = _controller(rows);
    addTearDown(c.dispose);
    expect(c.messages.length, 500);
    await _pump(tester, c);

    int built(String type) => find.byWidgetPredicate((w) => w.runtimeType.toString() == type, skipOffstage: false).evaluate().length;
    final bubbles = built('_Bubble');
    final runs = built('_ToolRunTile');
    // 375 rows (250 bubbles + 125 runs); only a viewport's worth plus cache extent is built.
    expect(bubbles + runs, greaterThan(0));
    expect(bubbles + runs, lessThan(60), reason: 'built $bubbles bubbles + $runs runs');
    expect(built('_ToolCallBlock'), 0, reason: 'folded runs build no call blocks');
  });
}
