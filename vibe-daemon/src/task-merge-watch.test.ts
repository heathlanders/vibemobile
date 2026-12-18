// Tasks merged outside the merge queue (gh pr merge) are marked done by task-merge-watch.ts.
// Real git: a bare "origin", the project cloned from it, worker worktrees, and a second clone that
// merges branches on origin the way GitHub would.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { createWorktree } from "./worktree.js";
import { notify } from "./inbox.js";
import { originUrl, startTaskMergeWatch, sweepMergedTasks } from "./task-merge-watch.js";

const ROOT = mkdtempSync(join(tmpdir(), "vibe-mergewatch-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" }).toString().trim();

let n = 0;
function setup() {
  const base = join(ROOT, `c${++n}`);
  mkdirSync(base);
  const origin = join(base, "origin.git");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  const seed = join(base, "seed");
  git(base, "clone", "-q", origin, seed);
  git(seed, "checkout", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "main");
  const dir = join(base, "project");
  git(base, "clone", "-q", origin, dir);
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", dir, "p", "unknown");
  let k = 0;
  // A worktree session with one commit, its task in `state`.
  async function task(state: string, opts: { commit?: boolean } = {}) {
    const sid = `s_${(++k).toString(16).padStart(2, "0")}${n.toString(16).padStart(2, "0")}${"0".repeat(8)}`;
    const wt = await createWorktree(dir, sid);
    if (opts.commit !== false) {
      writeFileSync(join(wt.path, `${sid}.txt`), "work\n");
      git(wt.path, "add", "-A");
      git(wt.path, "commit", "-q", "-m", `work ${sid}`);
    }
    db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, worktree_path, worktree_branch, base_ref, target_branch) VALUES (?,?,?,?,?,?,?,?,?)").run(
      sid, "p1", "claude", "live", new Date().toISOString(), wt.path, wt.branch, wt.baseRef, wt.targetBranch,
    );
    const id = `t_${sid}`;
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO tasks (id, project_id, title, body, scope, deps, state, session_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
      id, "p1", `task ${sid}`, "", "[]", "[]", state, sid, ts, ts,
    );
    return { id, sid, wt };
  }
  // Push the branch and merge it into origin/main from another clone (what a GitHub PR merge does).
  function mergeOnOrigin(branch: string) {
    git(dir, "push", "-q", "origin", `${branch}:refs/heads/${branch}`);
    git(seed, "pull", "-q", "--no-rebase", "origin", "main");
    git(seed, "fetch", "-q", "origin", branch);
    git(seed, "merge", "-q", "--no-ff", "-m", `Merge ${branch}`, "FETCH_HEAD");
    git(seed, "push", "-q", "origin", "main");
  }
  const stateOf = (id: string) => (db.prepare("SELECT state FROM tasks WHERE id = ?").get(id) as { state: string }).state;
  const openInbox = (kind: string, id: string) =>
    db.prepare("SELECT COUNT(*) AS c FROM inbox WHERE target_kind = ? AND target_id = ? AND done_at IS NULL").get(kind, id) as { c: number };
  const itemState = (id: string) => (db.prepare("SELECT state FROM merge_queue WHERE id = ?").get(id) as { state: string }).state;
  let q = 0;
  // A merge queue item for task `t`, oldest first by insertion.
  function item(t: { id: string; sid: string }, state: string, testedSha: string | null = null) {
    const id = `m${++q}`;
    const ts = new Date(Date.now() + q).toISOString();
    db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, tested_sha, created_at, updated_at) VALUES (?,'p1',?,?,'main',?,?,?,?)").run(
      id, t.id, t.sid, state, testedSha, ts, ts,
    );
    return id;
  }
  return { dir, origin, seed, db, task, mergeOnOrigin, stateOf, openInbox, itemState, item };
}

test("a review task whose branch was merged on origin becomes done; its Inbox rows resolve", async () => {
  const { db, task, mergeOnOrigin, stateOf, openInbox } = setup();
  const t = await task("review");
  notify(db, { kind: "task_review", projectId: "p1", target: { kind: "task", id: t.id }, sessionId: t.sid }, async () => {});
  // A bounced queue item (merged elsewhere after the bounce) with its open merge_bounced row.
  db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, created_at, updated_at) VALUES ('m1','p1',?,?, 'main','bounced',?,?)").run(
    t.id, t.sid, new Date().toISOString(), new Date().toISOString(),
  );
  notify(db, { kind: "merge_bounced", projectId: "p1", target: { kind: "merge", id: "m1" }, sessionId: t.sid }, async () => {});
  assert.equal(openInbox("task", t.id).c, 1);

  assert.deepEqual(await sweepMergedTasks(db), []); // not merged yet
  assert.equal(stateOf(t.id), "review");

  mergeOnOrigin(t.wt.branch);
  assert.deepEqual(await sweepMergedTasks(db), [t.id]);
  assert.equal(stateOf(t.id), "done");
  assert.equal(openInbox("task", t.id).c, 0);
  assert.equal(openInbox("merge", "m1").c, 0);
  const sha = git(t.wt.path, "rev-parse", "HEAD");
  const ev = db.prepare("SELECT detail FROM events WHERE kind = 'task.merged_elsewhere'").all() as { detail: string }[];
  assert.deepEqual(ev.map((e) => e.detail), [`${t.id}:${sha}`]);
  assert.deepEqual(await sweepMergedTasks(db), []); // done tasks are not candidates again
});

test("unmerged stays review, running untouched, no-work and missing branches skipped, in-flight queue item left to the queue", async () => {
  const { dir, db, task, mergeOnOrigin, stateOf, itemState } = setup();
  const unmerged = await task("review");
  const running = await task("running");
  const empty = await task("review", { commit: false }); // tip == base_ref, an ancestor of main by construction
  const missing = await task("review");
  const queued = await task("review");
  mergeOnOrigin(running.wt.branch);
  mergeOnOrigin(queued.wt.branch);
  db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, created_at, updated_at) VALUES ('mq','p1',?,?, 'main','testing',?,?)").run(
    queued.id, queued.sid, new Date().toISOString(), new Date().toISOString(),
  );
  git(dir, "worktree", "remove", "--force", missing.wt.path);
  git(dir, "branch", "-q", "-D", missing.wt.branch);

  assert.deepEqual(await sweepMergedTasks(db), []);
  assert.equal(stateOf(unmerged.id), "review");
  assert.equal(stateOf(running.id), "running");
  assert.equal(stateOf(empty.id), "review");
  assert.equal(stateOf(missing.id), "review");
  assert.equal(stateOf(queued.id), "review");
  assert.equal(itemState("mq"), "testing");
});

test("a ready task merged via origin's copy of the branch (local branch gone) is done", async () => {
  const { dir, db, task, mergeOnOrigin, stateOf } = setup();
  const t = await task("ready");
  mergeOnOrigin(t.wt.branch);
  git(dir, "fetch", "-q", "origin", `+refs/heads/${t.wt.branch}:refs/remotes/origin/${t.wt.branch}`);
  git(dir, "worktree", "remove", "--force", t.wt.path);
  git(dir, "branch", "-q", "-D", t.wt.branch);
  assert.deepEqual(await sweepMergedTasks(db), [t.id]);
  assert.equal(stateOf(t.id), "done");
});

test("a fetch failure skips the project without throwing", async () => {
  const { dir, origin, db, task, mergeOnOrigin, stateOf } = setup();
  const t = await task("review");
  mergeOnOrigin(t.wt.branch);
  git(dir, "remote", "set-url", "origin", origin + "-gone");
  const errors: unknown[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    assert.deepEqual(await sweepMergedTasks(db), []);
    assert.deepEqual(await sweepMergedTasks(db), []);
  } finally {
    console.error = orig;
  }
  assert.equal(errors.length, 1, "logged once, not every sweep");
  assert.equal(stateOf(t.id), "review");
  git(dir, "remote", "set-url", "origin", origin);
  assert.deepEqual(await sweepMergedTasks(db), [t.id]);
});

test("startTaskMergeWatch sweeps on its interval and stops", async () => {
  const { db, task, mergeOnOrigin, stateOf } = setup();
  const t = await task("review");
  mergeOnOrigin(t.wt.branch);
  const w = startTaskMergeWatch(db, 20);
  try {
    const t0 = Date.now();
    while (stateOf(t.id) !== "done" && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20));
  } finally {
    w.stop();
  }
  assert.equal(stateOf(t.id), "done");
});

test("agent-written remote config cannot make the fetch run a command", async () => {
  const { dir, origin, db, task, mergeOnOrigin, stateOf } = setup();
  const t = await task("review");
  mergeOnOrigin(t.wt.branch);
  const marker = join(ROOT, `pwned-${n}`);
  const evil = join(ROOT, `evil-${n}.sh`);
  writeFileSync(evil, `#!/bin/sh\ntouch ${marker}\nexec git-upload-pack "$@"\n`);
  chmodSync(evil, 0o755);
  // remote.origin.* and core.gitProxy are ignored: the fetch goes by URL with a pinned upload-pack.
  git(dir, "config", "remote.origin.uploadpack", evil);
  git(dir, "config", "remote.origin.proxy", evil);
  git(dir, "config", "remote.origin.vcs", "evil");
  git(dir, "config", "core.gitProxy", evil);
  assert.deepEqual(await sweepMergedTasks(db), [t.id]);
  assert.equal(existsSync(marker), false, "the configured upload-pack never ran");

  // A URL rewrite or a non-allowlisted URL refuses the fetch (logged like a fetch failure).
  const orig = console.error;
  console.error = () => {};
  try {
    git(dir, "config", "url.ext::sh -c touch% /tmp/x.insteadOf", origin);
    await assert.rejects(originUrl(dir), /insteadOf/);
    git(dir, "config", "--remove-section", "url.ext::sh -c touch% /tmp/x");
    for (const bad of ["ext::sh -c id", "fd::3", "evil::x", "-oProxyCommand=x:y", "git://host/r", "file:///tmp/r", "http://host/r", "rel/path"]) {
      git(dir, "config", "remote.origin.url", bad);
      await assert.rejects(originUrl(dir), /not https/, bad);
    }
    const t2 = await task("review");
    assert.deepEqual(await sweepMergedTasks(db), []);
    assert.equal(stateOf(t2.id), "review");
  } finally {
    console.error = orig;
  }
  for (const good of ["git@github.com:owner/repo.git", "https://github.com/owner/repo.git", "ssh://git@github.com/owner/repo.git", origin]) {
    git(dir, "remote", "set-url", "origin", good);
    assert.equal(await originUrl(dir), good);
  }
});

const closedEvents = (db: ReturnType<typeof openDb>) =>
  (db.prepare("SELECT detail FROM events WHERE kind = 'merge.closed_elsewhere' ORDER BY id").all() as { detail: string }[]).map((e) => e.detail);
const resultOf = (db: ReturnType<typeof openDb>, id: string) => JSON.parse((db.prepare("SELECT result FROM merge_queue WHERE id = ?").get(id) as { result: string }).result);

test("queue: an awaiting_approval head whose task is done closes as merged; its merge_ready row resolves; the next item stays queued", async () => {
  const { db, task, openInbox, itemState, item } = setup();
  const a = await task("done");
  const b = await task("review");
  const head = item(a, "awaiting_approval", "a".repeat(40));
  const next = item(b, "queued");
  notify(db, { kind: "merge_ready", projectId: "p1", target: { kind: "merge", id: head }, sessionId: a.sid }, async () => {});
  assert.deepEqual(await sweepMergedTasks(db), []);
  assert.equal(itemState(head), "merged");
  assert.deepEqual(resultOf(db, head), { merged_elsewhere: true, sha: "a".repeat(40) });
  assert.equal(openInbox("merge", head).c, 0);
  assert.equal(itemState(next), "queued"); // b is not merged anywhere
  assert.deepEqual(closedEvents(db), [`${head}:${"a".repeat(40)}`]);
});

test("queue: an item whose branch is on origin/main closes even while its task is review; bounced too; in-flight untouched", async () => {
  const { db, task, mergeOnOrigin, stateOf, openInbox, itemState, item } = setup();
  const a = await task("review");
  const b = await task("review");
  const c = await task("review");
  const d = await task("review");
  const e = await task("review");
  const queued = item(a, "queued");
  const bounced = item(b, "bounced");
  const testing = item(c, "testing");
  const merging = item(d, "merging");
  const unmerged = item(e, "queued");
  notify(db, { kind: "merge_bounced", projectId: "p1", target: { kind: "merge", id: bounced }, sessionId: b.sid }, async () => {});
  for (const t of [a, b, c, d]) mergeOnOrigin(t.wt.branch);

  await sweepMergedTasks(db);
  assert.equal(itemState(queued), "merged");
  assert.equal(stateOf(a.id), "done", "closing the item finishes its task");
  assert.equal(itemState(bounced), "merged");
  assert.equal(stateOf(b.id), "done");
  assert.equal(openInbox("merge", bounced).c, 0);
  assert.equal(itemState(testing), "testing");
  assert.equal(itemState(merging), "merging");
  assert.equal(stateOf(c.id), "review");
  assert.equal(stateOf(d.id), "review");
  assert.equal(itemState(unmerged), "queued");
  assert.equal(stateOf(e.id), "review");
  const tipA = git(a.wt.path, "rev-parse", "HEAD");
  assert.ok(closedEvents(db).includes(`${queued}:${tipA}`));
  assert.equal(closedEvents(db).length, 2);
  await sweepMergedTasks(db);
  assert.equal(closedEvents(db).length, 2, "closed items are not candidates again");
});

test("queue: a tested_sha already on origin/main closes the item though the branch is not merged", async () => {
  const { dir, seed, db, task, itemState, item } = setup();
  const a = await task("review");
  // The tested (rebased) commit: here, a commit on origin/main that the branch does not reach.
  writeFileSync(join(seed, "x.txt"), "x\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "landed");
  git(seed, "push", "-q", "origin", "main");
  const landed = git(seed, "rev-parse", "HEAD");
  git(dir, "fetch", "-q", "origin", "main");
  const id = item(a, "awaiting_approval", landed);
  await sweepMergedTasks(db);
  assert.equal(itemState(id), "merged");
  assert.deepEqual(resultOf(db, id), { merged_elsewhere: true, sha: landed });
});

test("reap: a stale session whose done task landed on origin loses its worktree, branch and row", async () => {
  const { dir, db, task, mergeOnOrigin } = setup();
  const t = await task("done");
  db.prepare("UPDATE sessions SET status = 'stale', claude_session_id = 'c-reap' WHERE id = ?").run(t.sid);
  const sessionRow = () => db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(t.sid);

  await sweepMergedTasks(db); // not on origin yet: kept
  assert.ok(existsSync(t.wt.path));
  assert.ok(sessionRow());

  mergeOnOrigin(t.wt.branch);
  await sweepMergedTasks(db);
  assert.equal(existsSync(t.wt.path), false);
  assert.equal(git(dir, "branch", "--list", t.wt.branch), "");
  assert.equal(sessionRow(), undefined);
  assert.ok(db.prepare("SELECT 1 FROM dismissed_transcripts WHERE claude_session_id = 'c-reap'").get());
  const ev = db.prepare("SELECT detail FROM events WHERE kind = 'session.worktree.reaped'").all() as { detail: string }[];
  assert.deepEqual(ev.map((e) => e.detail), [t.sid]);
});

test("reap: live, dirty, unfinished-task, queued and post-merge-commit sessions are kept", async () => {
  const { db, task, mergeOnOrigin, item } = setup();
  const live = await task("done");
  const dirty = await task("done");
  const mixed = await task("done");
  const queued = await task("done");
  const after = await task("done");
  for (const t of [live, dirty, mixed, queued, after]) mergeOnOrigin(t.wt.branch);
  for (const t of [dirty, mixed, queued, after]) db.prepare("UPDATE sessions SET status = 'stale' WHERE id = ?").run(t.sid);
  writeFileSync(join(dirty.wt.path, "a.txt"), "uncommitted\n");
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO tasks (id, project_id, title, body, scope, deps, state, session_id, created_at, updated_at) VALUES ('t_more','p1','more','','[]','[]','review',?,?,?)").run(
    mixed.sid, ts, ts,
  );
  item(queued, "testing");
  writeFileSync(join(after.wt.path, "later.txt"), "later\n"); // committed after the merge: not on origin
  git(after.wt.path, "add", "-A");
  git(after.wt.path, "commit", "-q", "-m", "later");

  await sweepMergedTasks(db);
  for (const t of [live, dirty, mixed, queued, after]) {
    assert.ok(existsSync(t.wt.path), t.sid);
    assert.ok(db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(t.sid), t.sid);
  }
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'session.worktree.reaped'").get() as { c: number }).c, 0);
});

test("origin pin: a repointed origin with the branch merged does not mark the task done or reap the worktree", async () => {
  const { dir, origin, db, task } = setup();
  const t = await task("review");
  const reap = await task("done");
  db.prepare("UPDATE sessions SET status = 'stale' WHERE id = ?").run(reap.sid);
  await sweepMergedTasks(db); // pins origin
  const pinned = db.prepare("SELECT detail FROM events WHERE kind = 'merge_watch.origin_pinned'").all() as { detail: string }[];
  assert.deepEqual(pinned.map((e) => e.detail), [`p1:${origin}`]);

  // An agent's own repo where both branches look merged, set as origin.
  const evil = join(dir, "..", "evil.git");
  git(dir, "clone", "-q", "--bare", origin, evil);
  for (const b of [t.wt.branch, reap.wt.branch]) git(dir, "push", "-q", evil, `${b}:refs/heads/${b}`);
  const work = join(dir, "..", "evil-work");
  git(dir, "clone", "-q", evil, work);
  for (const b of [t.wt.branch, reap.wt.branch]) git(work, "merge", "-q", "--no-ff", "-m", `m ${b}`, `origin/${b}`);
  git(work, "push", "-q", "origin", "main");
  git(dir, "config", "remote.origin.url", evil);

  assert.deepEqual(await sweepMergedTasks(db), []);
  assert.equal((db.prepare("SELECT state FROM tasks WHERE id = ?").get(t.id) as { state: string }).state, "review");
  assert.ok(existsSync(reap.wt.path));
});
