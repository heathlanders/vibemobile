// In-place handoff rollover (proposal 81 H3, spike H2): the session writes a Handoff, the daemon
// streams `/clear` into the same SDK process, then pushes a resume prompt that reads that file.
// Pure helpers here; the turn sequencing lives in ClaudeSession.rollover().

import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** The handoff turn. Same text as the app's `handoffInstruction` (app/lib/features/chat/domain/rollover.dart). */
export const HANDOFF_INSTRUCTION =
  "Write a Handoff for this session to docs/handoffs/YYYY-MM-DD-<slug>.md (follow docs/WORKFLOW.md if it exists). " +
  "Sections: State (branch, last commit, tests passing?), Done, Not done, Next step (one concrete action), " +
  "Gotchas, Commands to resume. Move unfinished scope into the Roadmap (PLAN.md) as Milestones. " +
  "Commit the file, then reply with just its path.";

/** First turn after the `/clear`: reads the exact file the handoff turn wrote. */
export const resumePrompt = (path: string): string => `Read ${path} and continue from it.`;

// Same rule as the app's H1 parser: plain, backticked or absolute; the last one wins.
const HANDOFF_PATH = /[\w.~/-]*docs\/handoffs\/[\w.-]+\.md/g;

export function handoffPathFrom(reply: string | null | undefined): string | null {
  if (!reply) return null;
  const all = reply.match(HANDOFF_PATH);
  return all ? all[all.length - 1] : null;
}

/**
 * The handoff path relative to [cwd] when it names an existing file under it, else null.
 * Lexical containment only: docs/handoffs may be a symlink out of the checkout (it is in
 * VibeMobile itself), and the daemon only checks existence, it never reads the file.
 */
export function handoffFileUnder(cwd: string, path: string): string | null {
  if (path.startsWith("~")) return null;
  const root = resolve(cwd);
  const abs = isAbsolute(path) ? resolve(path) : resolve(root, path);
  if (!abs.startsWith(root + sep)) return null;
  try {
    if (!existsSync(abs) || !statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return relative(root, abs);
}
