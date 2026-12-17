// "Write handoff & start fresh" (ADR 0028): instead of letting a long session auto-compact
// (lossy, at a full window), the session writes a Handoff file on purpose and resumes from it with
// a clean context. Since 81 H3 the daemon does it in place (`POST /sessions/:id/rollover`); the
// new-session path below (H1) stays as the fallback for a daemon without that route. Pure → unit-tested.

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

/// Why the H1 path (a NEW session resuming from the handoff) can't serve [s], or null. A worktree
/// session's handoff lands in its worktree while a new session would read the project root. The
/// in-place rollover (81 H3, `POST /sessions/:id/rollover`) has no such limit; this only gates the
/// fallback for an older daemon and the composer's "Resume handoff".
String? newSessionBlockedReason(Session s) => s.worktreeBranch != null ? 'not for worktree sessions' : null;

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

/// What the fresh session is created with: the old session's project, mode, model and effort,
/// and a first turn that reads the exact handoff file.
class FreshSessionRequest {
  const FreshSessionRequest({required this.projectId, required this.title, required this.initialPrompt, this.mode, this.model, this.effort});
  final String projectId;
  final String title;
  final String initialPrompt;
  final SessionMode? mode;
  final String? model;
  final String? effort;
}

/// The request for a fresh session resuming from the handoff named in [reply]. Throws
/// [NoHandoffPath] when [reply] names none.
FreshSessionRequest freshSessionRequest({
  required Session old,
  required String? reply,
  required String title,
  SessionMode? mode,
  String? model,
  String? effort,
}) {
  final path = handoffPathFrom(reply);
  if (path == null) throw const NoHandoffPath();
  return FreshSessionRequest(
    projectId: old.projectId,
    title: title,
    initialPrompt: resumeInstruction(path),
    mode: mode,
    model: model ?? old.model,
    effort: effort,
  );
}

/// Create the fresh session for [request]; then, with [stopOld], stop the old session once the
/// new one is live (it would hold a session slot). A failed stop doesn't fail the rollover: the
/// fresh chat still opens and the idle reaper frees the old one later.
Future<Session> startFresh(
  FreshSessionRequest request, {
  required Future<Session> Function(FreshSessionRequest request) create,
  Future<void> Function()? stopOld,
}) async {
  final s = await create(request);
  if (stopOld != null && s.isLive) {
    try {
      await stopOld();
    } catch (_) {}
  }
  return s;
}
