// Worktree-per-session (ADR 0022). A Claude session can run in its own git
// worktree so parallel sessions don't trample one checkout.
//
// All git goes through gitRun (ADR 0024): fixed argv, repo-planted hooks/config
// neutralised. Nothing here takes text from the client — the path and branch are
// derived from the server-minted session id, which is checked against its exact
// shape before use.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gitRun, UnsafeGitConfigError } from "./git-run.js";
import { canonical, inside } from "./file-scope.js";

export const WORKTREE_DIR = ".vibe-worktrees";
const SESSION_ID = /^s_[0-9a-f]{12}$/; // sessions.ts newId()
const SLOW_MS = 60_000; // checkout of a big repo; the 5 s default is for status

export type Worktree = { path: string; branch: string; baseRef: string; targetBranch: string | null };
export class WorktreeError extends Error {}

export const worktreePathFor = (projectPath: string, sessionId: string): string =>
  join(projectPath, WORKTREE_DIR, sessionId);
export const branchFor = (sessionId: string): string => `vibe/${sessionId}`;

function assertSessionId(sessionId: string): void {
  if (!SESSION_ID.test(sessionId)) throw new WorktreeError("bad session id");
}

// Keep `.vibe-worktrees/` out of the project's `git status` without touching any
// tracked file (info/exclude is local to this clone).
function excludeWorktreeDir(projectPath: string, excludeFile: string): void {
  const file = resolve(projectPath, excludeFile);
  const line = `${WORKTREE_DIR}/`;
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (cur.split("\n").includes(line)) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}${line}\n`);
}

const WORKER_BRANCH = /^vibe\/s_[0-9a-f]{12}$/;
const DAEMON_ID = ["-c", "user.name=vibe-daemon", "-c", "user.email=vibe-daemon@vibe.local"];
export const STACK_CONFLICT = "dependency branches conflict";

// `stack` (run steps, proposal 78 O2): worker branches this worktree builds on. It starts on a new branch
// from the first one's tip and merges the others in (stacked branches: the dependency's work is not merged
// to the target yet and the owner approves merges). baseRef is then where this session's own work starts.
export async function createWorktree(projectPath: string, sessionId: string, stack: string[] = []): Promise<Worktree> {
  assertSessionId(sessionId);
  const path = worktreePathFor(projectPath, sessionId);
  // Defence in depth: the result must sit strictly inside the project.
  if (!inside(canonical(path), canonical(projectPath))) throw new WorktreeError("worktree path escapes project");

  let baseRef: string;
  let targetBranch: string | null = null;
  try {
    const bare = (await gitRun(projectPath, ["rev-parse", "--is-bare-repository"])).stdout.trim();
    if (bare !== "false") throw new WorktreeError("project is a bare repository");
    baseRef = (await gitRun(projectPath, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
    // Where the merge queue lands this work (ADR 0032 §2). Fails on a detached HEAD: no target.
    targetBranch = (await gitRun(projectPath, ["symbolic-ref", "--short", "HEAD"]).catch(() => ({ stdout: "" }))).stdout.trim() || null;
  } catch (e) {
    if (e instanceof WorktreeError) throw e;
    if (e instanceof UnsafeGitConfigError) throw new WorktreeError(e.message);
    throw new WorktreeError("project is not a git repository with at least one commit");
  }

  const branch = branchFor(sessionId);
  let start = "HEAD";
  if (stack.length) {
    if (stack.some((b) => !WORKER_BRANCH.test(b))) throw new WorktreeError("bad dependency branch");
    try {
      start = (await gitRun(projectPath, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${stack[0]}^{commit}`])).stdout.trim();
    } catch {
      throw new WorktreeError("a dependency's branch is gone");
    }
  }
  try {
    const { stdout } = await gitRun(projectPath, ["rev-parse", "--git-path", "info/exclude"]);
    excludeWorktreeDir(projectPath, stdout.trim());
    // --no-checkout, then check out from INSIDE the worktree: gitRun's driver check must
    // see the worktree's own includes (includeIf gitdir: matches differently there).
    await gitRun(projectPath, ["worktree", "add", "--no-checkout", "--no-track", "-b", branch, "--", path, start], { timeout: SLOW_MS });
    try {
      await gitRun(path, ["reset", "--hard", "--quiet"], { timeout: SLOW_MS });
      for (const other of stack.slice(1)) {
        try {
          await gitRun(path, [...DAEMON_ID, "merge", "--no-edit", "--no-gpg-sign", "--no-ff", "--end-of-options", `refs/heads/${other}`], { timeout: SLOW_MS });
        } catch {
          await gitRun(path, ["merge", "--abort"]).catch(() => {});
          throw new WorktreeError(STACK_CONFLICT);
        }
      }
      if (stack.length) baseRef = (await gitRun(path, ["rev-parse", "--verify", "HEAD"])).stdout.trim();
    } catch (e) {
      // Ours and just made: nothing in it to lose.
      await gitRun(projectPath, ["worktree", "remove", "--force", "--", path], { timeout: SLOW_MS }).catch(() => {});
      await gitRun(projectPath, ["branch", "-D", "--", branch]).catch(() => {});
      throw e;
    }
  } catch (e) {
    if (e instanceof WorktreeError) throw e;
    throw new WorktreeError(e instanceof UnsafeGitConfigError ? e.message : "could not create the worktree");
  }
  return { path, branch, baseRef, targetBranch };
}

export type RemoveResult = { kept: false } | { kept: true; reason: "dirty" | "commits" | "error" };

// Remove only when nothing would be lost: clean tree and no commits beyond the
// base, or (landedOn, a fetched origin ref) every commit already on the remote.
// Never --force. A directory someone already deleted by hand is just pruned.
export async function removeWorktree(
  projectPath: string,
  wt: { path: string; branch: string; baseRef: string },
  opts: { landedOn?: string } = {},
): Promise<RemoveResult> {
  // Without a real base commit and branch we cannot prove nothing is lost: an empty
  // baseRef would make `..branch` mean `HEAD..branch` and read as "no new commits".
  if (!/^[0-9a-f]{40}$/.test(wt.baseRef) || !wt.branch.startsWith("vibe/")) return { kept: true, reason: "error" };
  try {
    if (!existsSync(wt.path)) {
      await gitRun(projectPath, ["worktree", "prune"]);
      return { kept: false };
    }
    const dirty = (await gitRun(wt.path, ["status", "--porcelain", "--ignore-submodules=all"])).stdout.trim().length > 0;
    if (dirty) return { kept: true, reason: "dirty" };
    // `worktree remove` also deletes ignored files. Build output is fine to lose; a .env may exist only here.
    const env = (await gitRun(wt.path, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ":(glob)**/.env*", ":(exclude,glob)**/node_modules/**"])).stdout;
    if (env) return { kept: true, reason: "dirty" };
    const ahead = Number((await gitRun(projectPath, ["rev-list", "--count", `${wt.baseRef}..${wt.branch}`])).stdout.trim());
    const landed =
      !(ahead === 0) &&
      opts.landedOn !== undefined &&
      (await gitRun(projectPath, ["merge-base", "--is-ancestor", `refs/heads/${wt.branch}`, opts.landedOn]).then(() => true, () => false));
    if (!(ahead === 0) && !landed) return { kept: true, reason: "commits" };
    await gitRun(projectPath, ["worktree", "remove", "--", wt.path], { timeout: SLOW_MS });
    // merged-only; harmless if not. A landed branch is merged into origin, not HEAD, so -d would refuse it.
    await gitRun(projectPath, ["branch", landed ? "-D" : "-d", "--", wt.branch]).catch(() => {});
    return { kept: false };
  } catch {
    return { kept: true, reason: "error" };
  }
}
