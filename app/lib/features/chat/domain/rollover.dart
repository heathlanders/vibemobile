// "Write handoff & start fresh" (ADR 0028): instead of letting a long session auto-compact
// (lossy, at a full window), the session writes a Handoff file on purpose and a new chat
// resumes from it. Strings + the create call → unit-tested (proposal 81 H1).

import '../../sessions/data/session_api.dart';
import '../../sessions/domain/session.dart';
import 'session_mode.dart';

/// Share of the way to the compaction point (or the window) at which the app offers it.
const double freshNudgeAt = 0.6;

/// Sent to the CURRENT session. Falls back sensibly when a project has no WORKFLOW.md.
const String handoffInstruction =
    'Write a Handoff for this session to docs/handoffs/YYYY-MM-DD-<slug>.md (follow docs/WORKFLOW.md if it exists). '
    'Sections: State (branch, last commit, tests passing?), Done, Not done, Next step (one concrete action), '
    'Gotchas, Commands to resume. Move unfinished scope into the Roadmap (PLAN.md) as Milestones. '
    'Commit the file, then reply with just its path.';

/// First turn of the fresh session: reads the exact file the old session wrote, not "the newest"
/// (parallel sessions race on that).
String resumeInstruction(String handoffPath) =>
    'Start by reading CLAUDE.md, the open Milestones in PLAN.md, and the handoff at $handoffPath. '
    'Then tell me in a few lines where we left off and propose the next step. Do not start building until I agree.';

/// Why "start fresh" is off for [s], or null when it is offered. A worktree session's handoff
/// lands in its worktree while the fresh session would read the project root (until 81 H3).
String? freshBlockedReason(Session s) => s.worktreeBranch != null ? 'not yet for worktree sessions' : null;

final _handoffPath = RegExp(r'[\w.~/-]*docs/handoffs/[\w.-]+\.md');

/// The handoff path in the agent's reply ("docs/handoffs/x.md", in backticks, or absolute); the
/// last one wins. Null when the reply names none.
String? handoffPathFrom(String? reply) {
  if (reply == null) return null;
  final all = _handoffPath.allMatches(reply).toList();
  return all.isEmpty ? null : all.last.group(0);
}

/// Thrown when the handoff turn's reply names no handoff file: no fresh session is opened.
class NoHandoffPath implements Exception {
  const NoHandoffPath();
  @override
  String toString() => 'The reply did not name a handoff file in docs/handoffs/.';
}

/// Effort for fresh sessions by id, set by the chat once the daemon reports its effort levels:
/// POST /sessions takes no effort, so it goes over the socket like a manual change.
final pendingFreshEffort = <String, String>{};

/// Create the fresh session that resumes from the handoff named in [reply], keeping the old
/// session's [mode], [model] and [effort]. With [stopOld], the old session is stopped once the
/// new one is live (it would hold a session slot). Throws [NoHandoffPath] (without calling
/// [api]) when [reply] names no path.
Future<Session> createFreshSession(
  SessionApi api, {
  required Session old,
  required String? reply,
  required String title,
  SessionMode? mode,
  String? model,
  String? effort,
  bool stopOld = false,
}) async {
  final path = handoffPathFrom(reply);
  if (path == null) throw const NoHandoffPath();
  final s = await api.create(
    old.projectId,
    kind: 'claude',
    title: title,
    model: model ?? old.model,
    mode: mode,
    initialPrompt: resumeInstruction(path),
  );
  if (effort != null) pendingFreshEffort[s.id] = effort;
  if (stopOld && s.isLive) {
    // DELETE is the only stop the daemon offers a client. If it fails the fresh chat still
    // opens; the idle reaper frees the old one later.
    try {
      await api.delete(old.id);
    } catch (_) {}
  }
  return s;
}
