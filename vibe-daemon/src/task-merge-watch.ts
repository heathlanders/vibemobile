// Tasks merged outside the daemon (`gh pr merge`, a merge on GitHub): the merge queue never sees them,
// so their task would stay in review/ready and keep holding its file scope. Every 2 minutes this fetches
// each affected project's target branch from origin and marks a task done once its branch tip is an
// ancestor of origin/<target>. Merge queue items waiting on the owner (queued / awaiting_approval / bounced)
// whose task is done or whose work is on origin/<target> are closed the same way, so already-merged work
// never asks for approval or blocks the items behind it. Fetch only: nothing is pushed or written on the remote. This is the
// daemon's only network git call; see originUrl for how it is kept off agent-written config.

import type { DB } from "./db.js";
import { gitRun } from "./git-run.js";
import { withProjectLock } from "./project-lock.js";
import { resolve as resolveInbox } from "./inbox.js";
import { logEvent } from "./auth.js";
import { ACTIVE_STATES, CLOSABLE_STATES, closeMergedElsewhere, sessionInQueue } from "./merge-queue.js";
import { runningCliSessions } from "./external.js";
import { removeWorktree } from "./worktree.js";
import { dropClone } from "./worker-db.js";

export const SWEEP_MS = 2 * 60_000;
export const SWEEP_LIMIT = 50;
const FETCH_MS = 60_000;
// Branch names come from the DB (git symbolic-ref / vibe/s_…), but they end up in argv and a refspec.
const SAFE_REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

type Candidate = { id: string; project_id: string; path: string; branch: string; base_ref: string | null; target: string };

// review/ready tasks with a session that has a worktree branch: the bound one, else (a run step released
// back to ready) the session its last step_started event recorded. Tasks with an active merge queue item
// are the queue's to finish.
const candidates = (db: DB): Candidate[] =>
  db
    .prepare(
      `SELECT t.id, t.project_id, p.path, s.worktree_branch AS branch, s.base_ref, COALESCE(s.target_branch, 'main') AS target
       FROM tasks t
       JOIN projects p ON p.id = t.project_id
       JOIN sessions s ON s.id = COALESCE(t.session_id,
         (SELECT json_extract(e.data, '$.session_id') FROM run_events e WHERE e.task_id = t.id AND e.kind = 'step_started' ORDER BY e.id DESC LIMIT 1))
       WHERE t.state IN ('review','ready') AND s.worktree_branch IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM merge_queue m WHERE m.task_id = t.id AND m.state IN (${ACTIVE_STATES.map((s) => `'${s}'`).join(",")}))
       ORDER BY t.updated_at LIMIT ${SWEEP_LIMIT}`,
    )
    .all() as Candidate[];

type Item = { id: string; project_id: string; path: string; branch: string | null; base_ref: string | null; target: string; tested_sha: string | null };
const closableSql = CLOSABLE_STATES.map((s) => `'${s}'`).join(",");

// Queue items not in flight whose task is not done yet (those close without git, see doneItems).
const itemCandidates = (db: DB): Item[] =>
  db
    .prepare(
      `SELECT m.id, m.project_id, p.path, s.worktree_branch AS branch, s.base_ref, m.target, m.tested_sha
       FROM merge_queue m
       JOIN tasks t ON t.id = m.task_id
       JOIN projects p ON p.id = m.project_id
       LEFT JOIN sessions s ON s.id = m.session_id
       WHERE m.state IN (${closableSql}) AND t.state != 'done'
       ORDER BY m.created_at, m.rowid LIMIT ${SWEEP_LIMIT}`,
    )
    .all() as Item[];

const doneItems = (db: DB): { id: string; tested_sha: string | null }[] =>
  db
    .prepare(`SELECT m.id, m.tested_sha FROM merge_queue m JOIN tasks t ON t.id = m.task_id WHERE m.state IN (${closableSql}) AND t.state = 'done' ORDER BY m.created_at, m.rowid`)
    .all() as { id: string; tested_sha: string | null }[];

type Reap = { id: string; project_id: string; path: string; wt: string; branch: string; base_ref: string | null; target: string; claude_session_id: string | null };

// Stale worker sessions whose tasks are all done and none in a live run (nor orchestrating one): once
// their tree is clean and their tip is on origin/<target>, the worktree and the row go, freeing a
// worktree slot (same effect as DELETE /sessions/:id).
const reapCandidates = (db: DB): Reap[] =>
  (
    db
      .prepare(
        `SELECT s.id, s.project_id, p.path, s.worktree_path AS wt, s.worktree_branch AS branch, s.base_ref,
                COALESCE(s.target_branch, 'main') AS target, s.claude_session_id
         FROM sessions s JOIN projects p ON p.id = s.project_id
         WHERE s.status = 'stale' AND s.worktree_path IS NOT NULL AND s.worktree_branch IS NOT NULL
           AND EXISTS (SELECT 1 FROM tasks t WHERE t.session_id = s.id AND t.state = 'done')
           AND NOT EXISTS (SELECT 1 FROM tasks t LEFT JOIN runs ru ON ru.id = t.run_id
                           WHERE t.session_id = s.id AND (t.state != 'done' OR ru.state = 'running'))
           AND NOT EXISTS (SELECT 1 FROM runs ru WHERE ru.orchestrator_session_id = s.id AND ru.state = 'running')
         ORDER BY s.created_at LIMIT ${SWEEP_LIMIT}`,
      )
      .all() as Reap[]
  ).filter((r) => !sessionInQueue(db, r.id) && !(r.claude_session_id && runningCliSessions().has(r.claude_session_id)));

const failing = new Set<string>(); // project ids whose last fetch failed: logged once until one succeeds

// The agent can write .git/config, and gitRun's hardening does not cover what a fetch runs:
// remote.<name>.uploadpack / .proxy / .vcs, core.gitProxy, url.*.insteadOf. So the fetch never goes by
// remote name: it reads origin's URL, accepts only https, ssh (URL or scp form) or an absolute local path,
// refuses any url.*.insteadOf rewrite, pins --upload-pack and allows only those transports.
const URL_OK = [
  /^https:\/\/(?!-)[^\s]+$/,
  /^ssh:\/\/(?:[A-Za-z0-9._-]+@)?(?!-)[^\s]+$/,
  /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9.-]*:(?!\/\/)[^\s]+$/, // git@github.com:owner/repo.git
  /^\/[^\s]*$/,
];
const FETCH_ARGS = [
  "-c", "protocol.allow=never",
  "-c", "protocol.https.allow=always",
  "-c", "protocol.ssh.allow=always",
  "-c", "protocol.file.allow=always",
];

export async function originUrl(path: string): Promise<string> {
  const keys = (await gitRun(path, ["config", "-z", "--list"])).stdout.split("\0").map((e) => e.split("\n", 1)[0].toLowerCase());
  if (keys.some((k) => /^url\..+\.(pushinsteadof|insteadof)$/.test(k))) throw new Error("a url.*.insteadOf rewrite is configured");
  const url = (await gitRun(path, ["config", "--get", "remote.origin.url"])).stdout.trim();
  if (url.includes("::") || !URL_OK.some((re) => re.test(url))) throw new Error("origin URL is not https, ssh or a local path");
  return url;
}

const moved = new Set<string>(); // project ids whose origin no longer matches the pin: logged once

// The first successful fetch pins origin's URL on the project; every later fetch goes there, so an agent that
// rewrites remote.origin.url cannot make its branch read as merged (and its worktree reaped). An owner who
// really moves origin clears projects.origin_url to re-pin.
async function originFor(db: DB, projectId: string, path: string): Promise<{ url: string; pinned: boolean }> {
  const url = await originUrl(path);
  const pinned = (db.prepare("SELECT origin_url FROM projects WHERE id = ?").get(projectId) as { origin_url: string | null } | undefined)?.origin_url ?? null;
  if (pinned === null) return { url, pinned: false };
  if (pinned !== url && !moved.has(projectId)) {
    moved.add(projectId);
    console.error(`[task-merge-watch] project ${projectId}: origin URL changed; fetching the pinned one`);
  }
  return { url: pinned, pinned: true };
}

async function branchSha(path: string, branch: string): Promise<string | null> {
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    const sha = await gitRun(path, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).then((r) => r.stdout.trim(), () => "");
    if (sha) return sha;
  }
  return null;
}

/** One pass. Returns the ids of the tasks it marked done (queue items it closes are audited, not returned). */
export async function sweepMergedTasks(db: DB): Promise<string[]> {
  const byProject = new Map<string, { path: string; list: Candidate[]; items: Item[]; reaps: Reap[] }>();
  const slot = (projectId: string, path: string) =>
    byProject.get(projectId) ?? byProject.set(projectId, { path, list: [], items: [], reaps: [] }).get(projectId)!;
  for (const c of candidates(db)) {
    if (!SAFE_REF.test(c.branch) || !SAFE_REF.test(c.target)) continue;
    slot(c.project_id, c.path).list.push(c);
  }
  for (const m of itemCandidates(db)) {
    if (!SAFE_REF.test(m.target) || (m.branch !== null && !SAFE_REF.test(m.branch))) continue;
    slot(m.project_id, m.path).items.push(m);
  }
  for (const r of reapCandidates(db)) {
    if (!SAFE_REF.test(r.target)) continue;
    slot(r.project_id, r.path).reaps.push(r);
  }
  const done: string[] = [];
  const landedItems: { id: string; sha: string }[] = [];
  const reaped: Reap[] = [];
  for (const [projectId, { path, list, items, reaps }] of byProject) {
    const merged = await withProjectLock(path, async () => {
      const out: { id: string; sha: string }[] = [];
      const fetched = new Set<string>();
      for (const target of new Set([...list.map((c) => c.target), ...items.map((m) => m.target), ...reaps.map((r) => r.target)])) {
        try {
          const { url, pinned } = await originFor(db, projectId, path);
          await gitRun(
            path,
            [...FETCH_ARGS, "fetch", "--quiet", "--no-tags", "--upload-pack=git-upload-pack", "--", url, `+refs/heads/${target}:refs/remotes/origin/${target}`],
            { timeout: FETCH_MS },
          );
          if (!pinned && db.prepare("UPDATE projects SET origin_url = ? WHERE id = ? AND origin_url IS NULL").run(url, projectId).changes)
            logEvent(db, "merge_watch.origin_pinned", null, `${projectId}:${url}`);
          fetched.add(target);
        } catch (e) {
          if (!failing.has(projectId)) console.error(`[task-merge-watch] fetch failed for project ${projectId}:`, (e as Error)?.message ?? e);
          failing.add(projectId);
          return out; // skip the whole project this sweep
        }
      }
      failing.delete(projectId);
      for (const c of list) {
        if (!fetched.has(c.target)) continue;
        const sha = await branchSha(path, c.branch);
        if (!sha || sha === c.base_ref) continue; // no branch, or no work on it: its tip is trivially merged
        const ancestor = await gitRun(path, ["merge-base", "--is-ancestor", sha, `refs/remotes/origin/${c.target}`]).then(() => true, () => false);
        if (ancestor) out.push({ id: c.id, sha });
      }
      // A queue item: its tested commit (if it got that far) or its branch tip, with work on it, on origin/<target>.
      for (const m of items) {
        if (!fetched.has(m.target)) continue;
        const tip = m.branch ? await branchSha(path, m.branch) : null;
        for (const sha of [m.tested_sha, tip === m.base_ref ? null : tip]) {
          if (!sha || !/^[0-9a-f]{40}$/.test(sha)) continue;
          if (await gitRun(path, ["merge-base", "--is-ancestor", sha, `refs/remotes/origin/${m.target}`]).then(() => true, () => false)) {
            landedItems.push({ id: m.id, sha });
            break;
          }
        }
      }
      for (const r of reaps) {
        if (!fetched.has(r.target)) continue;
        const res = await removeWorktree(path, { path: r.wt, branch: r.branch, baseRef: r.base_ref ?? "" }, { landedOn: `refs/remotes/origin/${r.target}` });
        if (!res.kept) reaped.push(r);
      }
      return out;
    }).catch(() => []);
    for (const { id, sha } of merged) {
      // Same UPDATE as the merge queue, also from ready; a task re-dispatched meanwhile (running) is not touched.
      const changed = db.prepare("UPDATE tasks SET state='done', updated_at=? WHERE id=? AND state IN ('review','ready')").run(new Date().toISOString(), id).changes;
      if (!changed) continue;
      resolveInbox(db, { targetKind: "task", targetId: id, kind: "task_review" });
      for (const m of db.prepare("SELECT id FROM merge_queue WHERE task_id = ?").all(id) as { id: string }[]) resolveInbox(db, { targetKind: "merge", targetId: m.id });
      logEvent(db, "task.merged_elsewhere", null, `${id}:${sha}`);
      done.push(id);
    }
  }
  // After the task pass, so an item whose task it just marked done closes in the same sweep.
  for (const { id, sha } of landedItems) closeMergedElsewhere(db, id, sha);
  for (const m of doneItems(db)) closeMergedElsewhere(db, m.id, m.tested_sha);
  // Like DELETE /sessions/:id: dismiss the transcript so discovery won't re-list it, drop the row (and its
  // port block) and the worker DB clone. A session revived meanwhile keeps its row; its worktree is gone and
  // a reattach says so (session-ws.ts).
  for (const r of reaped) {
    const gone = db.transaction(() => {
      if (!db.prepare("DELETE FROM sessions WHERE id = ? AND status = 'stale'").run(r.id).changes) return false;
      if (r.claude_session_id)
        db.prepare("INSERT OR IGNORE INTO dismissed_transcripts (claude_session_id, dismissed_at) VALUES (?,?)").run(r.claude_session_id, new Date().toISOString());
      return true;
    })();
    logEvent(db, "session.worktree.reaped", null, r.id);
    if (gone) void dropClone(db, r.id).catch(() => {});
  }
  return done;
}

export function startTaskMergeWatch(db: DB, intervalMs = SWEEP_MS): { stop(): void } {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    sweepMergedTasks(db)
      .catch((e) => console.error("[task-merge-watch] sweep failed", (e as Error)?.message ?? e))
      .finally(() => (busy = false));
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
