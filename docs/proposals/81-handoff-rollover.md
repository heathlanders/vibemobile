# 81 — Handoff rollover: fix the shipped flow, then opt-in automatic

**Status:** building — H1, H2, H3 shipped 2026-12-17; H4 built 2026-12-22, live after the next daemon restart. Accepted 2026-12-17 (owner asked
for "auto handoff and clear within a session"; recommended answers taken). Builds on [40](40-context-meter-compact.md) and
[ADR 0028](../decisions/0028-work-management-standard.md) item 7.

## Why
Long sessions get slow and lossy; the owner's rule is "write a Handoff and start fresh rather than
rely on auto-compaction". The manual version already ships but has gaps, and nothing happens when
no one is watching (overnight work, run workers).

## What exists (prior art, checked 2026-12-17)
- **In VibeMobile:** "Write handoff & start fresh" (nudge at 60% of the auto-compaction point,
  buttons in the context sheet and composer): `app/lib/features/chat/domain/rollover.dart`,
  `chat_screen.dart` `_openFresh`. Gaps: the fresh session drops worktree and mode, the resume
  prompt reads "the newest file in docs/handoffs/" (races between parallel sessions), the old
  session stays live and holds a session slot, and in worktree sessions the handoff lands in the
  worktree while the fresh session reads the project root.
- **Claude Code / Agent SDK:** no handoff command (feature request
  [#11455](https://github.com/anthropics/claude-code/issues/11455) open). PreCompact/PostCompact
  and SessionStart(`compact`|`clear`) hooks; `conversation_reset` frame with trigger
  `clear`/`fresh_session` and `new_conversation_id` (sdk.d.ts); auto-compaction, idle compaction,
  precomputed summaries.
- **Anthropic guidance:** [long-running harnesses](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
  ("compaction isn't sufficient"; fresh sessions read a progress file + git log);
  [context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
  (compaction for back-and-forth, notes for milestone work).
- **Other tools:** Amp replaced `/compact` with a manual `/handoff` draft
  ([post](https://ampcode.com/news/handoff)); Cline `new_task` proposes a handoff and asks first;
  community Claude Code repos do automatic handoff at a threshold
  ([salmanzafar949/claude-code-handoff](https://github.com/salmanzafar949/claude-code-handoff)).
- No controlled evidence that handoff beats compaction on quality. Typical chats sit at 2–3% of a
  1M window, so automatic rollover will fire rarely; it matters for long unattended work.

## Steps
- **H1 — fix the shipped flow (app + daemon, small):** resume prompt reads the exact path the
  agent replied with (daemon checks it exists under the session cwd), not "the newest file"; the
  fresh session keeps mode, model and effort; the old session is stopped once the new one is
  live; for worktree sessions "start fresh" is disabled with a reason until H3. (H3 lifted
  it; the new-session path is now only the fallback for a daemon without the H3 route.)
- **H2 — spike: in-place clear over the SDK.** Handoff turn → daemon sends `/clear` → expect
  `conversation_reset`, store `new_conversation_id`, notice row "Handed off → path", send the
  resume prompt. Confirms: it works, the id changes, resume after a daemon restart lands on the
  new conversation. Record the re-run command.
- **H3 — in-place rollover (if H2 passes):** the button uses in-place clear (same session row,
  worktree, mode, clients; no slot held by an old session). If H2 fails: an "adopt worktree"
  create option instead.
- **H4 — opt-in automatic:** per-session toggle (default off; on for run workers if the owner
  wants). Daemon decides on proposal 67's 30 s tick: only at a turn's end, idle, user not typing,
  tokens/autoCompactAt ≥ 0.6, at most once per N turns. SDK auto-compaction stays the safety net.
  Automatic handoffs are written but not committed.

## Risks
- A rollover mid-task loses in-flight reasoning: only at turn end, never while busy.
- Handoff written at a huge context may already be degraded: the 60% threshold, not 95%.
- Handoffs live in a gitignored private symlink in this repo: never force-add them to a branch.

## Owner decisions (2026-12-17, recommended taken)
- Manual stays the default; automatic is opt-in per session.
- Automatic handoffs are not committed.

## Owner decision (2026-12-22): automatic for every chat
"I never want to auto compact … we like handoffs … stop before the 400k." This replaces "opt-in per
session" and the 60% threshold above; automatic handoffs still aren't committed.

## What shipped
- **Stale handoffs refused (2026-12-22).** The named file must be non-empty and written since the handoff
  turn began, else nothing is cleared. Headings are not checked: real handoffs vary.
- **H4 — automatic (2026-12-22).** A Claude chat whose turn ends at 300k tokens or more
  (`AUTO_HANDOFF_TOKENS`; 80% of the compaction point on a smaller window) rolls over by itself. The
  CLI's default compacts current 1M models near 400k. A turn still running past 300k is told to
  pause through a `PostToolUse` hook, again every 2 min, because a rollover can only start between
  turns. The resume prompt continues unfinished work, but starts nothing when the work was done or
  waiting on the owner. A failed handoff clears nothing and is tried again after the next turn.
  - **The CLI's own compaction:** `CLAUDE_CODE_AUTO_COMPACT_WINDOW=1000000` moves it to about 967k as a
    last resort, and `idleCompaction: false` turns off the idle kind.
  - **Skipped:** plan mode, ticket sessions, run/task workers (the file would land in a reviewed
    diff), during a drain, after an error or Stop, and while a background task or a prompt is open.
  - **Real check:** with the limit lowered, Haiku 4.5 and Opus 5.6 each paused after step 1 of 12,
    handed off, and did steps 2–12 after the clear. A question left open for the owner was
    repeated, not answered. Not yet seen at a real 300k.
- **H3 — in-place rollover (2026-12-17, PR #124).** `POST /sessions/:id/rollover` (bearer; `202`
  started, `409` mid-turn or not running, `400` non-Claude, `404` unknown). The daemon sends the
  handoff instruction as a turn, parses the `docs/handoffs/….md` path from the final reply (same
  rule as the app's H1 parser), checks that the file exists under the session's cwd or worktree,
  streams `/clear`, stores the notice `Handed off → <path>`, sends `{t:"rolled_over", path}` and
  pushes `Read <path> and continue from it.`. The session row, worktree, mode, model, effort and
  clients stay the same, so worktree sessions are supported. No path, a missing file or a failed
  handoff turn sends `error` "Rollover stopped: …" and nothing is cleared. The resumable id stays
  the post-reset `init` `session_id`, never `new_conversation_id` (H2); a test pins it.
  Files: `vibe-daemon/src/rollover.ts`, `claude.ts` (`rollover()`, `afterRollTurn`), `sessions.ts`;
  app `chat/data/rollover_api.dart`, `chat_screen.dart` (`_startFresh`; a `404` from an older
  daemon falls back to H1, except for worktree sessions), `chat_session_controller.dart`
  (`rolled_over` notice). Protocols: `claude-ws.md`, `session-rest.md`.
  Tests: `claude.test.ts` (fake SDK stream: full flow, no path, missing file, busy),
  `sessions.test.ts` (route), `rollover.test.ts`; app `rollover_inplace_test.dart`. Real check:
  a real SDK session with Haiku in a scratch repo rolled over end to end, and the next turn read
  the handoff file with an empty context.
