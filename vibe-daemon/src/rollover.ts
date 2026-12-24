// In-place handoff rollover (proposal 81 H3, spike H2): the session writes a Handoff, the daemon
// streams `/clear` into the same SDK process, then pushes a resume prompt that reads that file.
// Pure helpers here; the turn sequencing lives in ClaudeSession.rollover().

import { statSync, type Stats } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { gitRun } from "./git-run.js";

/** The handoff turn. Same text as the app's `handoffInstruction` (app/lib/features/chat/domain/rollover.dart). */
export const HANDOFF_INSTRUCTION =
  "Write a Handoff for this session to docs/handoffs/YYYY-MM-DD-<slug>.md (follow docs/WORKFLOW.md if it exists). " +
  "Sections: State (branch, last commit, tests passing?), Done, Not done, Next step (one concrete action), " +
  "Gotchas, Commands to resume. Move unfinished scope into the Roadmap (PLAN.md) as Milestones. " +
  "Commit the file, then reply with just its path.";

/** First turn after the `/clear`: reads the exact file the handoff turn wrote. */
export const resumePrompt = (path: string): string => `Read ${path} and continue from it.`;

// ---- automatic rollover (proposal 81 H4) ----------------------------------------

/** Hand off by itself from here on: under the 400k where the CLI's default auto-compaction starts. */
export const AUTO_HANDOFF_TOKENS = 300_000;

/** At the automatic handoff point: 300k, or 80% of the way to compaction on a smaller window. */
export const atHandoffPoint = (c: { tokens: number; max: number; autoCompactAt: number | null }, limit = AUTO_HANDOFF_TOKENS): boolean =>
  c.tokens >= Math.min(limit, 0.8 * (c.autoCompactAt ?? c.max));

/** Mid-turn notice (PostToolUse additionalContext): a long turn must end before a handoff can start. */
export const WRAP_UP_NOTICE =
  "[Notice from VibeMobile, not typed by the user.] This conversation is close to its context limit. Pause here, " +
  "even though the task is not finished: do not start the next step or a subagent, only leave files and git in a safe " +
  "state, then end your turn. Nothing is lost: you will be asked for a Handoff right after, and then continue the task " +
  "from it with a clean context.";

/** The automatic handoff turn: written but not committed, and nothing else touched (owner decision, proposal 81). */
export const AUTO_HANDOFF_INSTRUCTION =
  "[Notice from VibeMobile, not typed by the user.] Write a Handoff for this session to docs/handoffs/YYYY-MM-DD-<slug>.md " +
  "(follow docs/WORKFLOW.md if it exists). Sections: State (branch, last commit, tests passing?), Done, Not done, " +
  "Next step (one concrete action), Waiting on the owner (open questions word for word, and what they already approved " +
  "or ruled out), Gotchas, Commands to resume. Do not commit it and change no other file. Then reply with just its path.";

/** The turn after an automatic `/clear`: nobody asked for it, so it must not invent work or answer for the owner. */
export const autoResumePrompt = (path: string): string =>
  `[Notice from VibeMobile, not typed by the user.] Read ${path}; it is your own Handoff from before the context was cleared. ` +
  "If work was in progress, continue it. If the work was finished or is waiting on the owner, start nothing: " +
  "repeat any open question in a few lines and end your turn.";

// Same rule as the app's H1 parser: plain, backticked or absolute; the last one wins.
const HANDOFF_PATH = /[\w.~/-]*docs\/handoffs\/[\w.-]+\.md/g;

export function handoffPathFrom(reply: string | null | undefined): string | null {
  if (!reply) return null;
  const all = reply.match(HANDOFF_PATH);
  return all ? all[all.length - 1] : null;
}

export type HandoffCheck = { path: string } | { why: string };

/**
 * Checks that [path] names a non-empty file under [root] that was written at or after [since] (ms, the
 * start of the handoff turn; 1 s of slack for coarse file times): an older handoff named by mistake must
 * not lead to a `/clear`. Gives the path relative to [root], the reason it was refused, or null when it is
 * not under [root] at all.
 * Lexical containment only: docs/handoffs may be a symlink out of the checkout (it is in
 * VibeMobile itself), and the daemon only checks its size and time, it never reads the file.
 */
export function handoffFileUnder(root: string, path: string, since: number): HandoffCheck | null {
  if (path.startsWith("~")) return null;
  const base = resolve(root);
  const abs = resolve(base, path);
  if (!abs.startsWith(base + sep)) return null;
  let st: Stats;
  try {
    st = statSync(abs);
  } catch {
    return { why: `${path} does not exist` };
  }
  if (!st.isFile()) return { why: `${path} does not exist` };
  if (st.size === 0) return { why: `${path} is empty` };
  if (st.mtimeMs < since - 1000) return { why: `${path} was not written by this handoff` };
  return { path: relative(base, abs) };
}

/**
 * The same check in the other worktrees of [cwd]'s repository, as git lists them: a lane chat runs in the main
 * checkout but works, and writes its Handoff, in a worktree elsewhere. Gives the absolute path, because the
 * resume turn runs in [cwd].
 */
export async function handoffFileInWorktrees(cwd: string, path: string, since: number): Promise<HandoffCheck> {
  const outside = { why: `${path} is outside this session's project` };
  if (!isAbsolute(path)) return outside;
  let list: string;
  try {
    list = (await gitRun(cwd, ["worktree", "list", "--porcelain"])).stdout;
  } catch {
    return outside; // not a repository, or one git may not run in
  }
  for (const line of list.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const found = handoffFileUnder(line.slice("worktree ".length), path, since);
    if (found) return "path" in found ? { path: resolve(path) } : found;
  }
  return outside;
}
