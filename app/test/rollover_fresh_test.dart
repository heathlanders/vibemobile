import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/chat/domain/context_usage.dart';
import 'package:vibemobile/features/chat/domain/rollover.dart';
import 'package:vibemobile/features/chat/domain/session_mode.dart';
import 'package:vibemobile/features/chat/presentation/context_sheet.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

// Proposal 81 H1: the fresh session reads the exact handoff path, keeps mode, model and effort,
// the old session stops once the new one is live, and worktree sessions can't start fresh yet.

/// Records create/stop calls in order; the create returns a session with [status].
class Recorder {
  final calls = <String>[]; // 'create' / 'stop', in order
  final requests = <FreshSessionRequest>[];
  String status = 'live';

  Future<Session> create(FreshSessionRequest r) async {
    calls.add('create');
    requests.add(r);
    return Session(id: 's2', projectId: r.projectId, kind: 'claude', status: status, createdAt: '2026-12-17T00:00:00Z');
  }

  Future<void> stop() async => calls.add('stop');
}

const old = Session(id: 's1', projectId: 'p1', kind: 'claude', status: 'live', createdAt: '2026-12-17T00:00:00Z', model: 'opus');
const worktreeOld = Session(id: 's1', projectId: 'p1', kind: 'claude', status: 'live', createdAt: '2026-12-17T00:00:00Z', worktreeBranch: 'vibe/s1');

Map<String, dynamic> frame(int tokens) =>
    {'t': 'context', 'tokens': tokens, 'max': 2000, 'percent': 0, 'autoCompactAt': 1000, 'categories': <dynamic>[], 'model': 'm'};

void main() {
  group('handoffPathFrom', () {
    test('plain path', () {
      expect(handoffPathFrom('docs/handoffs/2026-12-17-rollover.md'), 'docs/handoffs/2026-12-17-rollover.md');
    });
    test('path in backticks inside a sentence', () {
      expect(handoffPathFrom('Committed. `docs/handoffs/2026-12-17-rollover.md`'), 'docs/handoffs/2026-12-17-rollover.md');
    });
    test('absolute path', () {
      expect(handoffPathFrom('/home/user/proj/docs/handoffs/a.md'), '/home/user/proj/docs/handoffs/a.md');
    });
    test('no path → null', () {
      expect(handoffPathFrom('I could not write the file.'), isNull);
      expect(handoffPathFrom('See docs/WORKFLOW.md'), isNull);
      expect(handoffPathFrom(null), isNull);
    });
  });

  test('fresh session request carries the exact path, mode, model and effort', () {
    final r = freshSessionRequest(
        old: old, reply: 'Done: `docs/handoffs/2026-12-17-x.md`', title: '⟳ t', mode: SessionMode.plan, model: 'sonnet', effort: 'high');
    expect(r.projectId, 'p1');
    expect(r.title, '⟳ t');
    expect(r.mode, SessionMode.plan);
    expect(r.model, 'sonnet');
    expect(r.effort, 'high');
    expect(r.initialPrompt, contains('docs/handoffs/2026-12-17-x.md'));
    expect(r.initialPrompt, isNot(contains('newest')));
  });

  test("model falls back to the old session's", () {
    expect(freshSessionRequest(old: old, reply: 'docs/handoffs/a.md', title: 't').model, 'opus');
  });

  test('no path in the reply → error, no fresh session', () {
    expect(() => freshSessionRequest(old: old, reply: 'Something went wrong.', title: 't'), throwsA(isA<NoHandoffPath>()));
  });

  test('old session is stopped only after the new one is live', () async {
    final rec = Recorder();
    final r = freshSessionRequest(old: old, reply: 'docs/handoffs/a.md', title: 't', effort: 'high');
    final s = await startFresh(r, create: rec.create, stopOld: rec.stop);
    expect(s.id, 's2');
    expect(rec.calls, ['create', 'stop']);
    expect(rec.requests.single, same(r));
  });

  test('old session kept when the new one is not live, or when not asked', () async {
    final r = freshSessionRequest(old: old, reply: 'docs/handoffs/a.md', title: 't');
    final dead = Recorder()..status = 'dead';
    await startFresh(r, create: dead.create, stopOld: dead.stop);
    final notAsked = Recorder();
    await startFresh(r, create: notAsked.create);
    expect(dead.calls, ['create']);
    expect(notAsked.calls, ['create']);
  });

  test('a failed stop still returns the fresh session', () async {
    final rec = Recorder();
    final r = freshSessionRequest(old: old, reply: 'docs/handoffs/a.md', title: 't');
    final s = await startFresh(r, create: rec.create, stopOld: () async => throw Exception('net'));
    expect(s.id, 's2');
  });

  test('worktree sessions are blocked with a reason', () {
    expect(freshBlockedReason(old), isNull);
    expect(freshBlockedReason(worktreeOld), 'not yet for worktree sessions');
  });

  testWidgets('worktree session: sheet button disabled with the reason', (t) async {
    var taps = 0;
    await t.pumpWidget(MaterialApp(
      home: Scaffold(
        body: ContextSheet(
          usage: ContextUsage.fromFrame(frame(700)),
          onCompact: () {},
          onFresh: () => taps++,
          freshBlocked: freshBlockedReason(worktreeOld),
        ),
      ),
    ));
    final button = t.widget<ButtonStyleButton>(find.widgetWithText(OutlinedButton, 'Write handoff & start fresh'));
    expect(button.onPressed, isNull);
    expect(find.textContaining('not yet for worktree sessions'), findsOneWidget);
    expect(taps, 0);
  });

  testWidgets('worktree session: strip shows the reason, not the nudge', (t) async {
    await t.pumpWidget(MaterialApp(
      home: Scaffold(
        body: ContextStrip(usage: ContextUsage.fromFrame(frame(700)), onTap: () {}, onFresh: () {}, freshBlocked: 'not yet for worktree sessions'),
      ),
    ));
    expect(find.textContaining('Fresh session ›'), findsNothing);
    expect(find.text('Fresh session: not yet for worktree sessions'), findsOneWidget);
  });
}
