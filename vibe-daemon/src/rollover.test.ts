import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handoffFileInWorktrees, handoffFileUnder, handoffPathFrom, resumePrompt, HANDOFF_INSTRUCTION } from "./rollover.js";

test("handoffPathFrom: plain, backticked, absolute; last wins; none → null", () => {
  assert.equal(handoffPathFrom("docs/handoffs/2026-12-17-a.md"), "docs/handoffs/2026-12-17-a.md");
  assert.equal(handoffPathFrom("Committed. `docs/handoffs/2026-12-17-a.md`"), "docs/handoffs/2026-12-17-a.md");
  assert.equal(handoffPathFrom("/home/user/p/docs/handoffs/a.md"), "/home/user/p/docs/handoffs/a.md");
  assert.equal(handoffPathFrom("docs/handoffs/a.md then docs/handoffs/b.md"), "docs/handoffs/b.md");
  assert.equal(handoffPathFrom("See docs/WORKFLOW.md"), null);
  assert.equal(handoffPathFrom(""), null);
  assert.equal(handoffPathFrom(null), null);
});

test("handoffFileUnder: exists under cwd → relative path; missing → why; outside → null", () => {
  const since = Date.now();
  const root = mkdtempSync(join(tmpdir(), "rollover-"));
  mkdirSync(join(root, "docs/handoffs"), { recursive: true });
  writeFileSync(join(root, "docs/handoffs/a.md"), "x");
  assert.deepEqual(handoffFileUnder(root, "docs/handoffs/a.md", since), { path: "docs/handoffs/a.md" });
  assert.deepEqual(handoffFileUnder(root, join(root, "docs/handoffs/a.md"), since), { path: "docs/handoffs/a.md" });
  assert.deepEqual(handoffFileUnder(root, "docs/handoffs/missing.md", since), { why: "docs/handoffs/missing.md does not exist" });
  assert.equal(handoffFileUnder(root, "../x/docs/handoffs/a.md", since), null);
  assert.equal(handoffFileUnder(root, "/etc/docs/handoffs/a.md", since), null);
  assert.equal(handoffFileUnder(root, "~/docs/handoffs/a.md", since), null);
  assert.deepEqual(handoffFileUnder(root, "docs/handoffs", since), { why: "docs/handoffs does not exist" }); // a directory, not a file
});

test("handoffFileUnder: a file from before the handoff turn, or an empty one, is not this handoff", () => {
  const root = mkdtempSync(join(tmpdir(), "rollover-"));
  const file = join(root, "docs/handoffs/a.md");
  mkdirSync(join(root, "docs/handoffs"), { recursive: true });
  writeFileSync(file, "# Handoff");
  const now = Date.now();
  utimesSync(file, new Date(now - 60_000), new Date(now - 60_000));
  assert.deepEqual(handoffFileUnder(root, "docs/handoffs/a.md", now), { why: "docs/handoffs/a.md was not written by this handoff" });
  utimesSync(file, new Date(now), new Date(now)); // rewritten during the turn
  assert.deepEqual(handoffFileUnder(root, "docs/handoffs/a.md", now), { path: "docs/handoffs/a.md" });
  writeFileSync(file, "");
  assert.deepEqual(handoffFileUnder(root, "docs/handoffs/a.md", now), { why: "docs/handoffs/a.md is empty" });
});

test("handoffFileInWorktrees: another worktree of the same repo → absolute path; anything else → why", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rollover-")));
  const main = join(root, "main");
  const lane = join(root, "lane");
  const git = (cwd: string, ...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" });
  const write = (dir: string, text = "# Handoff") => {
    mkdirSync(join(dir, "docs/handoffs"), { recursive: true });
    writeFileSync(join(dir, "docs/handoffs/a.md"), text);
    return join(dir, "docs/handoffs/a.md");
  };
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "commit", "-q", "--allow-empty", "-m", "x");
  git(main, "worktree", "add", "-q", "--detach", lane);
  const since = Date.now();
  const file = write(lane);
  assert.deepEqual(await handoffFileInWorktrees(main, file, since), { path: file });
  assert.deepEqual(await handoffFileInWorktrees(lane, write(main), since), { path: join(main, "docs/handoffs/a.md") });

  const outside = (p: string) => ({ why: `${p} is outside this session's project` });
  const other = write(join(root, "lane-2")); // shares the prefix, not a worktree
  assert.deepEqual(await handoffFileInWorktrees(main, other, since), outside(other));
  const up = `${lane}/../lane-2/docs/handoffs/a.md`;
  assert.deepEqual(await handoffFileInWorktrees(main, up, since), outside(up));
  assert.deepEqual(await handoffFileInWorktrees(join(root, "lane-2"), file, since), outside(file)); // not a repo
  assert.deepEqual(await handoffFileInWorktrees(main, "~/docs/handoffs/a.md", since), outside("~/docs/handoffs/a.md"));

  const old = new Date(since - 60_000);
  utimesSync(file, old, old);
  assert.deepEqual(await handoffFileInWorktrees(main, file, since), { why: `${file} was not written by this handoff` });
  write(lane, "");
  assert.deepEqual(await handoffFileInWorktrees(main, file, since), { why: `${file} is empty` });
});

test("prompts name the standard files", () => {
  assert.match(HANDOFF_INSTRUCTION, /docs\/handoffs\//);
  assert.equal(resumePrompt("docs/handoffs/a.md"), "Read docs/handoffs/a.md and continue from it.");
});
