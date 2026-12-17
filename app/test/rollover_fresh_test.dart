import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vibemobile/features/chat/domain/context_usage.dart';
import 'package:vibemobile/features/chat/domain/rollover.dart';
import 'package:vibemobile/features/chat/domain/session_mode.dart';
import 'package:vibemobile/features/chat/presentation/context_sheet.dart';
import 'package:vibemobile/features/sessions/data/session_api.dart';
import 'package:vibemobile/features/sessions/domain/session.dart';

// Proposal 81 H1: the fresh session reads the exact handoff path, keeps mode, model and effort,
// the old session stops once the new one is live, and worktree sessions can't start fresh yet.

class FakeApi extends SessionApi {
  FakeApi() : super(Dio());
  final creates = <Map<String, Object?>>[];
  final calls = <String>[]; // 'create' / 'delete:<id>', in order
  String status = 'live';

  @override
  Future<Session> create(String projectId,
      {String kind = 'terminal', String? title, String? initialPrompt, String? model, String? preset, SessionMode? mode, bool worktree = false}) async {
    calls.add('create');
    creates.add({'project': projectId, 'kind': kind, 'title': title, 'prompt': initialPrompt, 'model': model, 'mode': mode, 'worktree': worktree});
    return Session(id: 's2', projectId: 'p1', kind: 'claude', status: status, createdAt: '2026-12-17T00:00:00Z');
  }

  @override
  Future<WorktreeKept?> delete(String sessionId) async {
    calls.add('delete:$sessionId');
    return null;
  }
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

  test('fresh session carries the exact path, mode, model and effort', () async {
    final api = FakeApi();
    final s = await createFreshSession(api,
        old: old, reply: 'Done: `docs/handoffs/2026-12-17-x.md`', title: '⟳ t', mode: SessionMode.plan, model: 'sonnet', effort: 'high');
    expect(s.id, 's2');
    expect(api.creates, hasLength(1));
    final c = api.creates.single;
    expect(c['project'], 'p1');
    expect(c['kind'], 'claude');
    expect(c['mode'], SessionMode.plan);
    expect(c['model'], 'sonnet');
    expect(c['prompt'], contains('docs/handoffs/2026-12-17-x.md'));
    expect(c['prompt'], isNot(contains('newest')));
    expect(pendingFreshEffort.remove('s2'), 'high'); // applied by the new chat over its socket
  });

  test('old session is stopped only after the new one is live', () async {
    final api = FakeApi();
    await createFreshSession(api, old: old, reply: 'docs/handoffs/a.md', title: 't', stopOld: true);
    expect(api.calls, ['create', 'delete:s1']);
  });

  test('old session kept when the new one is not live, or when not asked', () async {
    final api = FakeApi()..status = 'dead';
    await createFreshSession(api, old: old, reply: 'docs/handoffs/a.md', title: 't', stopOld: true);
    final api2 = FakeApi();
    await createFreshSession(api2, old: old, reply: 'docs/handoffs/a.md', title: 't');
    expect(api.calls, ['create']);
    expect(api2.calls, ['create']);
  });

  test('model falls back to the old session\'s', () async {
    final api = FakeApi();
    await createFreshSession(api, old: old, reply: 'docs/handoffs/a.md', title: 't');
    expect(api.creates.single['model'], 'opus');
  });

  test('no path in the reply → error, no fresh session', () async {
    final api = FakeApi();
    await expectLater(createFreshSession(api, old: old, reply: 'Something went wrong.', title: 't', stopOld: true),
        throwsA(isA<NoHandoffPath>()));
    expect(api.calls, isEmpty);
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
