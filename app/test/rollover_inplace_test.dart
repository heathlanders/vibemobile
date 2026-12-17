import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/core/theme.dart';
import 'package:vibemobile/core/token_store.dart';
import 'package:vibemobile/features/chat/data/rollover_api.dart';
import 'package:vibemobile/features/chat/domain/chat_message.dart';
import 'package:vibemobile/features/chat/domain/rollover.dart';
import 'package:vibemobile/features/chat/presentation/chat_screen.dart';
import 'package:vibemobile/features/chat/presentation/chat_session_controller.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

// Proposal 81 H3: "start fresh" asks the daemon to roll the session over in place; a worktree
// session is no longer blocked; a daemon without the route (404) gets the H1 new-session path.

/// Records start() calls and answers with [result].
class FakeRolloverApi extends RolloverApi {
  FakeRolloverApi(this.result) : super(Dio());
  RolloverResult result;
  final calls = <String>[];

  @override
  Future<RolloverResult> start(String sessionId) async {
    calls.add(sessionId);
    return result;
  }
}

const plain = Session(id: 's1', projectId: 'p1', kind: 'claude', status: 'live', createdAt: '2026-12-17T00:00:00Z');
const worktree = Session(id: 's1', projectId: 'p1', kind: 'claude', status: 'live', createdAt: '2026-12-17T00:00:00Z', worktreeBranch: 'vibe/s1');

void main() {
  /// A chat whose context is past the nudge, so the strip offers "Fresh session ›".
  Future<ChatSessionController> pumpChat(WidgetTester t, Session s, FakeRolloverApi api) async {
    final c = ChatSessionController(url: Uri.parse('ws://x/session/s1'), token: 't');
    addTearDown(c.dispose);
    await t.pumpWidget(ProviderScope(
      child: MaterialApp(
        theme: AppTheme.dark,
        home: ChatScreen(creds: const Creds('http://127.0.0.1:1', 't'), session: s, controller: c, rolloverApi: api),
      ),
    ));
    c.applyFrame({'t': 'context', 'tokens': 700, 'max': 2000, 'percent': 35, 'autoCompactAt': 1000, 'categories': <dynamic>[], 'model': 'm'});
    await t.pump();
    return c;
  }

  testWidgets('the button calls the rollover route; no handoff turn is sent from the app', (t) async {
    final api = FakeRolloverApi(const RolloverResult(RolloverStart.started));
    final c = await pumpChat(t, plain, api);
    await t.tap(find.text('Fresh session ›'));
    await t.pump();
    expect(api.calls, ['s1']);
    expect(c.messages.where((m) => m.role == ChatRole.user), isEmpty, reason: 'the daemon sends the handoff turn');
    expect(find.textContaining('this chat then clears'), findsOneWidget);
  });

  testWidgets('a worktree session is no longer blocked', (t) async {
    final api = FakeRolloverApi(const RolloverResult(RolloverStart.started));
    await pumpChat(t, worktree, api);
    expect(find.textContaining('not yet for worktree'), findsNothing);
    await t.tap(find.text('Fresh session ›'));
    await t.pump();
    expect(api.calls, ['s1']);
  });

  testWidgets('404 from an older daemon falls back to the H1 path (handoff turn from the app)', (t) async {
    final api = FakeRolloverApi(const RolloverResult(RolloverStart.unsupported));
    final c = await pumpChat(t, plain, api);
    await t.tap(find.text('Fresh session ›'));
    await t.pump();
    expect(api.calls, ['s1']);
    expect(c.messages.where((m) => m.role == ChatRole.user).single.text, handoffInstruction);
    expect(find.textContaining('a fresh chat opens'), findsOneWidget);
  });

  testWidgets('404 on a worktree session: no fallback (a new chat would miss the worktree)', (t) async {
    final api = FakeRolloverApi(const RolloverResult(RolloverStart.unsupported));
    final c = await pumpChat(t, worktree, api);
    await t.tap(find.text('Fresh session ›'));
    await t.pump();
    expect(c.messages.where((m) => m.role == ChatRole.user), isEmpty);
    expect(find.text('Start fresh: not for worktree sessions on this server version.'), findsOneWidget);
  });

  testWidgets('a refusal (409) shows the daemon reason', (t) async {
    final api = FakeRolloverApi(const RolloverResult(RolloverStart.refused, 'the session is mid-turn'));
    await pumpChat(t, plain, api);
    await t.tap(find.text('Fresh session ›'));
    await t.pump();
    expect(find.textContaining('the session is mid-turn'), findsOneWidget);
  });

  test('rolled_over frame adds the "Handed off" notice and drops the stale context reading', () {
    final c = ChatSessionController(url: Uri.parse('ws://x/session/s1'), token: 't');
    addTearDown(c.dispose);
    c.applyFrame({'t': 'context', 'tokens': 700, 'max': 2000, 'percent': 35, 'autoCompactAt': 1000, 'categories': <dynamic>[], 'model': 'm'});
    c.applyFrame({'t': 'rolled_over', 'path': 'docs/handoffs/2026-12-17-x.md'});
    expect(c.messages.last.role, ChatRole.notice);
    expect(c.messages.last.text, 'Handed off → docs/handoffs/2026-12-17-x.md');
    expect(c.context, isNull);
  });

  test('route response mapping', () {
    expect(RolloverResult.fromResponse(202, {'status': 'started'}).status, RolloverStart.started);
    expect(RolloverResult.fromResponse(404, {'error': 'Route POST:/sessions/s1/rollover not found'}).status, RolloverStart.unsupported);
    final r = RolloverResult.fromResponse(409, {'error': 'the session is mid-turn'});
    expect(r.status, RolloverStart.refused);
    expect(r.error, 'the session is mid-turn');
  });
}
