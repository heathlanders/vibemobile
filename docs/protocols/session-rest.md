# Protocol — session lifecycle (REST)

Session **creation and teardown** live on REST; the WebSocket endpoints
(`/pty/:id`, `/session/:id`) are **attach-only**. This split is what makes
terminal reattach clean: a reconnecting socket always attaches an existing
session, never races to create one.

Builds on / required by:
[reattach.md](./reattach.md) ·
[ADR 0004 tmux-backed PTY](../decisions/0004-tmux-backed-pty.md) ·
`PLAN.md §3` (data model), `§4` (flows).

## Why creation moved off the WebSocket

The M0 spike spawned the shell on WS connect (`serve-pty.ts:20`). That conflates
"open a session" with "attach to it" — a dropped-then-reconnecting client would
re-create instead of resume. Splitting them gives:

- **Attach-only WS** → reconnect = re-attach, with no "is this first-open?" state.
- **Honest `4404`** → attaching a session whose shell exited is an error the
  client can surface ("session ended"), not a silent fresh shell (reattach.md).
- A first-class `sessions` row exists **before** any socket — the dashboard can
  list sessions that have no client attached.

## Endpoints

All require the device bearer token (`PLAN.md §2C`, M1). Daemon binds localhost;
reached over the tailnet via `tailscale serve` (ADR 0005). Base:
`https://<machine>.<tailnet>.ts.net`.

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/sessions` | Create a session (terminal or claude) |
| `GET`  | `/models` | Selectable models for the picker (ADR 0007) |
| `GET`  | `/sessions?project_id=…` | List sessions (dashboard) |
| `GET`  | `/sessions/:id` | One session's metadata + status |
| `PATCH` | `/sessions/:id` | Rename / retag ([proposal 12](../proposals/12-session-rename-tags.md)). A `title` PATCH also pins it against the auto-titler. `continueAfterLimit: boolean` (Claude sessions only; audited as `session.continue_after_limit`) opts the session in to resuming after the 5-hour usage limit resets ([proposal 67](../proposals/67-continue-after-limit.md)); any change clears a stored wait and the in-a-row count. `GET /sessions` and `/sessions/:id` also return `continueAfterLimit` (bool) and `continueAt` (ISO\|null, the pending continuation). The daemon sends a fixed continue prompt at most 3 times in a row (a user turn resets the count), pushes `limit_paused` / `limit_continued` / `limit_gave_up`, and never changes the permission mode |
| `DELETE` | `/sessions/:id` | End + remove a session |
| `POST` | `/sessions/:id/stop` | End the engine but keep the session: row stays (`status` → `stale`, out of the live cap, attaching revives it), worktree and runs untouched. `409` mid-turn, `404` unknown, `204` otherwise (also with no engine running). Used by "Write handoff & start fresh" (proposal 81 H1) |
| `POST` | `/sessions/:id/rollover` | In-place handoff rollover of a live Claude session (proposal 81 H3): the daemon sends the handoff instruction as a turn, parses `docs/handoffs/….md` from the final reply (plain, backticked or absolute; last wins), checks the file is under the session's cwd or another worktree of the same repository (`git worktree list`), not empty and written since the handoff turn began, streams `/clear`, then pushes `Read <path> and continue from it.`. Same row, worktree, mode, model, effort and clients. `202 {status:"started"}`; progress on the WS (`rolled_over`, or `error` and nothing cleared). `409` mid-turn or no engine running (open the chat first), `400` non-Claude engine, `404` unknown. A `404` from an older daemon → the app falls back to the H1 new-session path |
| `POST` | `/sessions/prune` | Bulk-delete a project's `stale` rows: `{project_id, older_than_days?}` → `{deleted}` (plus `worktreesKept` when a stale worktree session had work to keep, ADR 0022). See [External sessions](#external-sessions-discovery) |
| `POST` | `/sessions/:id/attachments` | Upload an image blob (raw image body) for a `kind=claude` turn → `{attachmentId, mediaType}` |
| `GET`  | `/attachments/:id` | Fetch a stored blob (client thumbnail / history redraw) |
| `GET`  | `/sessions/:id/file-edits` | Changed-files list for the session ([proposal 20](../proposals/20-session-file-viewer.md)) |
| `GET`  | `/sessions/:id/file-edits/diff?path=` | Per-file unified diffs of the session's edits |
| `GET`  | `/sessions/:id/file?path=` | Current content of an edited file (full-file view) |
| `GET`  | `/sessions/:id/tree?q=&limit=` | File **names** under the session's project, for `@file` autocomplete ([ADR 0010](../decisions/0010-session-tree-read-surface.md)) |
| `GET`  | `/sessions/:id/image?path=` | Raw bytes of an **image** file in the session's project, for chat previews ([ADR 0021](../decisions/0021-session-image-read-surface.md)) |
| `GET`  | `/sessions/:id/pending` | Waiting `permission_request` / `user_dialog` frames + `title` — what a push renders ([ADR 0013](../decisions/0013-push-notifications.md)) |
| `POST` | `/sessions/:id/permission` | `{toolUseID, allow}` — answer an approval without a WS attach. `204`, or `410` if no longer pending |
| `POST` | `/sessions/:id/dialog` | `{dialogId, completed, result?}` — answer a question without a WS attach. `204`, or `410` |
| `GET`  | `/devices` | Paired devices; the caller's own row is flagged `current` |
| `POST` | `/devices/fcm` | `{token}` — register the caller's FCM token for pushes (ADR 0013) |
| `DELETE` | `/devices/:id` | Revoke a device's token (security.md #4) |
| `GET`  | `/events?limit=&before=&kind=` | Audit log, newest first ([proposal 23](../proposals/23-project-cockpit.md), security.md #14). **Read-only** |
| `GET`  | `/projects/:id/git-status` | Working-tree status: `{repo, branch, ahead, behind, clean, files[], truncated}` ([ADR 0011](../decisions/0011-git-surface.md)). **Read-only** — no commit/push route exists |
| `GET`  | `/projects/:id/notes` | Project notes/TODOs ([proposal 31](../proposals/31-project-notes.md)): open items oldest first, then done items most recently ticked first |
| `POST` | `/projects/:id/notes` | `{text}` (1–4000 chars, trimmed) → `201` note; `404` unknown project |
| `PUT`  | `/notes/:id` | Partial `{text?, done?}` → the updated note |
| `DELETE` | `/notes/:id` | Delete a note. `204`, idempotent |

### Swarm tasks

[Proposal 65](../proposals/65-swarm-tasks-and-leases.md). Bearer-gated, shaped like notes. A task has
`{id, project_id, title, body, scope[], deps[], state, session_id, created_at, updated_at}`;
`state` is `ready | running | review | done`.

| Method | Path | Notes |
|--------|------|-------|
| `GET`  | `/projects/:id/tasks` | The project's tasks, oldest first; `404` unknown project |
| `POST` | `/projects/:id/tasks` | `{title, body?, scope?, deps?}` -> `201` task in `ready`. Title 1-200 chars, body <= 20000, `deps` are task ids of this project. `scope` is normalised (repo-relative prefixes; `..`, leading `/`, `.git` refused; <= 50 entries of <= 512 chars); `400` on any violation |
| `PUT`  | `/tasks/:id` | Partial `{title?, body?, scope?, deps?, state?}`. Fields only while `ready` (`409` otherwise). `state` may be set to `ready` (from any state; clears `session_id`, lifting the lease) or `done` (from `review` only, else `409`). `review` → `done` means the user merged it: every other live Claude session in the project then gets a daemon turn listing the files the task branch changed since its base (falls back to the scope), asking it to rebase/pull if it touches them (audit `task.broadcast`) |
| `DELETE` | `/tasks/:id` | `204`, idempotent |
| `POST` | `/tasks/:id/dispatch` | Creates a worktree Claude session (same path as `POST /sessions`, so caps apply), sets the task `running`, and starts the first turn server-side with no client attached. -> `{task, session_id}`. `409` with the blocker named: task not `ready`, a dependency not `done`, an overlapping `running`/`review` task, or `VIBE_SWARM_MAX` (default 3) running tasks. Session-creation failures pass through (`429`, `507`, `400`) and leave the task `ready` |

**Merged outside the daemon** (`task-merge-watch.ts`). A task whose PR was merged with `gh pr merge` or on
GitHub never passes the merge queue, so it would stay `review`/`ready` and keep its scope lease. Every
2 minutes (unref'd timer from `server.ts`) the daemon takes up to 50 `review`/`ready` tasks (oldest
`updated_at` first) whose session has a `worktree_branch` (the bound session, else for a released run step the
session its last `step_started` event names), skipping any task with an active merge queue item. Per project
it runs `git fetch origin +refs/heads/<target>:refs/remotes/origin/<target>` (target = the session's
`target_branch`, else `main`; fetch only, nothing is pushed) under the project lock; a failed fetch skips that
project for the sweep and is logged once until a fetch succeeds. This is the daemon's only network git call,
and the agent can write `.git/config`, so the fetch never goes by remote name (that would honour
`remote.origin.uploadpack`/`.proxy`/`.vcs`): it reads `remote.origin.url`, accepts only `https://`, `ssh://`,
scp-form `user@host:path` or an absolute local path (no `<helper>::`, no host starting with `-`), refuses the
project if any `url.*.insteadOf`/`pushInsteadOf` is configured, and runs `git fetch --upload-pack=git-upload-pack
-- <url> <refspec>` with `protocol.allow=never` plus only https/ssh/file allowed, on top of `GIT_HARDEN_ARGS`.
The URL that first fetches successfully is pinned in `projects.origin_url` (audit `merge_watch.origin_pinned`,
`<projectId>:<url>`); later fetches use the pin, so an agent that repoints origin changes nothing (a changed
origin is logged once). An owner who really moves origin clears `projects.origin_url` to re-pin. The branch sha is the local
`refs/heads/<branch>`, else `refs/remotes/origin/<branch>`; no ref, or a tip equal to the session's
`base_ref` (no work), is skipped. If `git merge-base --is-ancestor <sha> origin/<target>` holds, the task goes
`done` (guarded `UPDATE … WHERE state IN ('review','ready')`, so a `running` task is never touched), its open
`task_review` Inbox row and any open rows of its merge queue items resolve, and `task.merged_elsewhere`
(`<taskId>:<sha>`) is audited. No broadcast to other sessions (unlike `PUT state=done`), and a run step's
`step_state` is left as it is.

The same sweep closes **merge queue items merged outside the queue** (run steps are auto-enqueued, but the lead
merges their PRs on GitHub; an `awaiting_approval` head would otherwise wait for the owner forever and block
every item behind it). Per project, up to 50 items in `queued` / `awaiting_approval` / `bounced` (oldest first)
are checked in the same locked pass with the same hardened fetch (no second network call): an item closes if
its task is already `done` (no git needed; checked after the task pass, so a task it just finished counts), or
if its `tested_sha` or its session branch tip (skipped when equal to `base_ref`) is an ancestor of
`origin/<target>`. Closing (`closeMergedElsewhere` in `merge-queue.ts`) is a guarded
`UPDATE … SET state='merged', result={"merged_elsewhere":true,"sha":…} WHERE state IN ('queued','awaiting_approval','bounced')`,
so an item in `rebasing`/`testing`/`merging` (in flight) is never touched; in the same transaction the task goes
`done` from `review`/`ready`. Then the pin ref is dropped, the item's open `merge_ready`/`merge_bounced` Inbox
rows resolve (`inbox.remove` frames, as on a normal merge), the task's `task_review` row too if it just went
done, other live sessions get the usual task-done broadcast, `merge.closed_elsewhere` (`<itemId>:<sha>`, `-` if
the task was done and the item never got a tested sha) is audited, and the project's queue worker is kicked so
the next `queued` item becomes the head. Unmerged items are left alone: the owner still approves those.

The same sweep also **reaps merged worker worktrees**, so they stop holding `VIBE_MAX_WORKTREES` slots. Candidates
(up to 50) are `stale` sessions with a worktree and at least one task bound to them. Every one of those tasks
must be `done`, and none may be in a `running` run. The session must not be orchestrating a running run, must
not be in the merge queue, and must not be a CLI running right now. After the same locked fetch,
`removeWorktree` runs with `landedOn = origin/<target>`. It keeps the worktree when the tree is dirty, and when
the branch has commits past `base_ref` that are not an ancestor of `origin/<target>`. Otherwise
`git worktree remove` (never `--force`) and `git branch -D` run. Then, as with `DELETE /sessions/:id`, the
transcript is dismissed, the row is deleted (guarded `status = 'stale'`) and the worker DB clone is dropped.
Audit `session.worktree.reaped` (`<sessionId>`).

Audit kinds: `task.create`, `task.update`, `task.delete`, `task.dispatch` (REST); `task.claim`,
`task.complete`, `lease.deny` (sessions); `task.merged_elsewhere`, `merge.closed_elsewhere`,
`merge_watch.origin_pinned`, `session.worktree.reaped` (merge watch). Peer tools for the same list are in
[proposal 30](../proposals/30-session-peer-tools.md#swarm-task-tools-proposal-65).

### Orchestration runs

[Proposal 78](../proposals/78-orchestration-graph-and-loop.md) (O2), [security.md](../security.md) #39. A run is a
dependency graph of swarm tasks created by an orchestrator-mode session through the `create_run` peer tool
([proposal 30](../proposals/30-session-peer-tools.md#orchestration-run-tools-proposal-78-o2)). Bearer-gated. A run is
`{id, project_id, orchestrator_session_id, title, state, created_at, updated_at}`, `state` is
`running | done | failed | cancelled`; a step's `state` is `waiting | running | verifying | completed | failed | incomplete | skipped | cancelled`
(`verifying`: the worker called `complete_task` and the verification gate is checking it; `incomplete`: verification could not finish, e.g. the budget ran out, so the work is unverified and not queued for merge; a run with an incomplete step ends `failed` once nothing else can progress).

| Method | Path | Notes |
|--------|------|-------|
| `PUT`  | `/sessions/:id/orchestrator` | `{on: boolean}` -> `{id, orchestrator}`. The only way to turn orchestrator mode on or off (the session row shows `orchestrator` 0/1). `400` for a non-boolean or a non-Claude session, `404` unknown. Audit `session.orchestrator` |
| `GET`  | `/runs?project=ID` | Runs newest first (all projects when `project` is omitted; <= 100), each with `steps: {total, waiting?, running?, completed?, failed?, skipped?, cancelled?}` |
| `GET`  | `/runs/:id` | The run plus `steps: [{task_id, key, title, state, task_state, session_id, model (`opus`/`sonnet`/`haiku`, null = default), cost_usd, deps (step keys), scope, verification}]` and `events: [{id, ts, kind, task_id, data}]` (append-only, oldest first). Event kinds: `run_created`, `step_dispatched`, `step_started`, `step_completed`, `step_failed`, `step_incomplete`, `step_deferred {key, reason}` (the governor's reason, e.g. `plan 5-hour window 93% (resets 14:00 UTC)`; a new event, and one orchestrator notice, whenever the reason changes, not on every 30 s retry), `message_injected`, `run_finished`, `run_cancelled`, and the verification kinds `verify_started {cycle}`, `verify_tests {cycle, status: pass|fail|timeout|none, output_tail}`, `verify_reviewed {cycle, reviewer: spec|standards, verdict, findings}`, `verify_findings {cycle, findings: [{source, severity, file, line?, claim, evidence, judgement: confirmed|needs_validation|rejected, reason}]}` (rejected findings included), `verify_result {cycle, decision: pass|retry|failed|incomplete|moved, reason?, cost_usd, ignored?}` (reasons before tests include `uncommitted changes`, `work not on the step branch` (the worktree's checkout is not the step branch, e.g. the worker committed on its own `feat/...`; the gate only reads, it never moves the branch) and `empty diff`; `moved`: the branch changed during verification, so it is verified again without counting a cycle; `ignored`: the run or step changed meanwhile, result recorded only), `merge_enqueued {ok, error?}`. `verification` is `null` for a step never verified, else the latest cycle: `{cycle, decision, reason, tests, reviewers: [{reviewer, verdict, findings}], findings, cost_usd}`. `404` unknown |
| `POST` | `/runs/:id/cancel` | No further step starts; waiting steps become `cancelled`; running workers are not killed. `409` if the run is not `running`. Audit `run.cancel` |

A step's task is an ordinary swarm task (`run_id`, `step_key`, `step_state`, `brief_data`, `model` columns): when its worker calls
`complete_task` it moves to `review` as today; the run then verifies it (`verifying`, [proposal 78](../proposals/78-orchestration-graph-and-loop.md) O3: project test command, two fresh read-only reviewers, a disprover) and counts the step complete only on a pass, when the daemon also queues it in the merge queue (`POST /tasks/:id/enqueue` is refused with `409` while the step is `verifying`). A failed cycle goes back to the worker as a "not typed by the user" turn and the step returns to `running` (up to `VIBE_VERIFY_MAX_CYCLES`, default 3, then `failed` plus a `verify_failed` Inbox item). A run's tasks cannot be dispatched
or claimed by hand, and `PUT /tasks/:id` and `DELETE /tasks/:id` refuse them (`409`, message naming the step state, e.g. "This step is still running: its task belongs to a running run") except: a run task in `review` may be marked `done` when its run is finished or its step is `completed` (`step_state` is unchanged, nothing restarts); it may be deleted when its run is finished (done/failed/cancelled), or when its step is `completed`/`failed` and no waiting/running/verifying step depends on it. Field edits and reset to `ready` stay refused for run tasks. A dependent step starts on a stacked branch built from its dependencies' worker branches (not yet merged); the owner rejecting a step's merge marks the step `failed`. A running run is cancelled if its orchestrator flag is turned off or the session is deleted. A step that cannot start is announced to the orchestrator once and, after 10 minutes, raises a `run_stalled` Inbox item.

### Merge queue

[ADR 0032](../decisions/0032-swarm-merge-queue.md). Bearer-gated, phone-only (no peer tool). Brings a
finished task's commits back to the project's main checkout: rebase, test, then a phone-approved
fast-forward. An item is `{id, project_id, task_id, session_id, target, source_sha, target_sha,
tested_sha, state, attempt, result, created_at, updated_at}`; `state` is `queued | rebasing | testing |
awaiting_approval | merging | merged | bounced`. `merging` means approved with the fast-forward in flight; it is claimed
before the fast-forward so a reject can't land in the middle (reject answers `409`). `result` is `{diffstat, commits[], untested, test_ok?, test_exit?,
timed_out?, output?, reason?, notes?}` (`output` is the last 64 KB of the test run, or the failed step's
output on a bounce). The daemon needs `VIBE_MERGE_DIR` (absolute, outside the project) for the scratch
worktrees and refuses with `503` without it. Optional tuning: `VIBE_MERGE_TEST_TIMEOUT_MS` (10 min),
`VIBE_MERGE_TEST_MEMORY_MAX` (`4G`), `VIBE_MERGE_SYSTEMD=0` (skip `systemd-run`), `VIBE_TEST_PATH` (the
fixed PATH test runners are found on, default the daemon's own Node directory then
`/usr/local/bin:/usr/bin:/bin`, so the gate's `node`/`npm` match the daemon's Node).

| Method | Path | Notes |
|--------|------|-------|
| `POST` | `/tasks/:id/enqueue` | -> `201` item. `409` unless the task is `review`, its session has a worktree and a `target_branch` (the main checkout's branch when the worktree was made; none on a detached HEAD), the worktree is clean ("commit first"), the layout check passes, and it isn't queued already or bounced (requeue that). `503` without `VIBE_MERGE_DIR` |
| `GET`  | `/projects/:id/merge-queue` | The 50 newest items, newest first; `404` unknown project |
| `POST` | `/merge-queue/:id/approve` | `{sha}` = the full `tested_sha` shown to the user. `400` if not 40 hex, `409` if it differs from `tested_sha`, the item isn't `awaiting_approval`, the main checkout isn't on the target or has tracked changes, or the merge would add a path that already exists on disk / under `.vibe-worktrees/` / under `.git`, or the main checkout's `origin` is a GitHub repository ("This project merges on GitHub. Open its pull request there.", [proposal 87](../proposals/87-merge-through-github.md); the item stays `awaiting_approval`). If the target moved since the test the item goes back to `queued` and the response is `409 … requeued`. Success: `merge --ff-only`, author branch moved to the merged sha, `sessions.base_ref` set, task `done`, change broadcast for `<target_sha>..<tested_sha>` -> the item (state `merged`) |
| `POST` | `/merge-queue/:id/reject` | From `queued` or `awaiting_approval` -> bounced ("rejected from the phone") |
| `POST` | `/merge-queue/:id/requeue` | From `bounced`, while the task is still `review` for that session and `attempt < 3` (else `409`: reset the task). Increments `attempt` |
| `GET`/`PUT` | `/projects/:id/settings` | `{test_command, worker_ports, worker_db, heavy_patterns}`, each `null` when unset. `PUT` takes any of the four keys (a value, or `null` to clear); keys not in the body stay. `test_command`: `string[]`, an argv array (no shell string): 1-32 args of <= 256 chars, `argv[0]` a bare name from `npm pnpm yarn node npx dart flutter cargo make pytest python3 go` that resolves on the fixed PATH to a path outside the project; `400` otherwise. With none set, items reach approval marked `untested`. The worker keys are in [Worker environment](#worker-environment). Every key written is audited `project.settings` |

A bounce (conflict, red test, timeout, rejection) tells a live author session with a daemon turn labelled "not
typed by the user" carrying the capped output as data; otherwise the task goes back to `ready`. Both send
the content-free push `merge_bounced`; an item reaching approval sends `merge_ready`. While an item is
active, `DELETE /sessions/:id`, prune, and `DELETE`/`PUT state` on its task return `409`.

Audit kinds: `merge.enqueue`, `merge.test`, `merge.bounce`, `merge.reject`, `merge.requeue`, `merge.ff`,
`project.settings`. On startup the daemon removes the scratch worktree of items left in `rebasing`/`testing` and requeues them; an item left in
`merging` becomes `merged` if the target already contains its tested commit (audit `merge.recover`), else returns to
`awaiting_approval`. If the author's worktree can't follow the fast-forward (e.g. an uncommitted file in the way) the
author branch is rolled back, `result.notes` says "not synced", and a live author session is told to rebase itself.

The byte/event channels stay on WS, unchanged: `WS /pty/:id` (terminal,
[pty-ws.md](./pty-ws.md)), `WS /session/:id` (claude, Agent SDK).

### Concurrency caps

`POST /sessions` rejects with `429` once the host is full, counted over `live`
rows of the kind (DELETE frees a slot; the idle reaper does not):

| Env | Kind | Default |
|-----|------|---------|
| `VIBE_MAX_CLAUDE` | claude | 6 (was 4; raised for the multi-chat grid, [proposal 19](../proposals/19-multi-chat-grid.md)) |
| `VIBE_MAX_TERMINAL` | terminal | 8 |

## POST /sessions

Request:

```json
{ "project_id": "p_…", "kind": "terminal", "title": "build logs" }
```

`kind` ∈ `terminal` | `claude`. `title` optional — when omitted the daemon
auto-names a claude session from its first turn ([ADR 0009](../decisions/0009-auto-session-title.md))
and records that in `sessions.title_auto`; a title passed here, or set later by
`PATCH /sessions/:id`, clears that flag and is never overwritten.
`model` (optional string, **claude only**, ADR 0007) selects the upstream model
routed by the local gateway; ignored for `terminal`, and null = the gateway/CLI
default. Any string is accepted — the gateway rejects unknown ids at runtime (no
coupling to `/models`). The effective model is also reported back to the phone on
attach via the `init` frame ([claude-ws.md](./claude-ws.md)).
`mode` (optional, **claude only**, [proposal 25](../proposals/25-permission-modes.md))
is the session's starting mode: `'ask'` | `'auto'` | `'plan'`, anything else (or
any `mode` on a terminal session) → `400`. Omitted = the daemon default (`auto`).
Stored in `sessions.mode`; afterwards it changes only via the `mode` WS frame.
`worktree` (optional boolean, **Claude engine only**, [ADR 0022](../decisions/0022-worktree-sessions.md))
runs the session in its own git worktree, `<project>/.vibe-worktrees/<id>` on branch
`vibe/<id>`, forked from the project's current `HEAD`. `400` for a terminal, a
native-provider model, a non-boolean, or a project that isn't a git repo with a commit
(a generic message — git's own stderr is never echoed); `429` past `VIBE_MAX_WORKTREES`
(default 12, counting kept ones). Persisted as `sessions.worktree_path` /
`worktree_branch` / `base_ref`; the Agent SDK then runs with that path as `cwd`, and
every per-session file route (`/file-edits`, `/tree`, `/image`, rewind) is rooted
there. Auto-mode file scope is the checkout + `~/.claude` only. Audited
`session.worktree.create`.

Server, by kind:

- **terminal** — create the detached tmux session, then insert the row:
  ```
  tmux -L vibe new-session -d -s vibe-<id> -x 80 -y 24 \; \
       set -g history-limit 10000 \; setw -g aggressive-resize on
  ```
  cwd = the project's `path`. The shell is now live and detached, waiting for
  `WS /pty/:id` to attach (reattach.md).
- **claude** — insert the row only. No Agent SDK process yet; it starts on
  `WS /session/:id` attach, and the real `claude_session_id` is captured from
  the SDK `init` event (`spikes/M0-spike1`) and written back for resume.

Response `201`:

```json
{ "id": "s_…", "project_id": "p_…", "kind": "terminal",
  "title": "build logs", "status": "live", "created_at": "2026-06-09T…Z",
  "model": null, "worktree_branch": null }
```

`worktree_branch` is `vibe/<id>` when `worktree:true` was honoured, else `null`.

## GET /models

Returns the **non-secret** model registry for the picker (ADR 0007). The list is
**auto-updating**: in the default direct-Anthropic mode the daemon pulls the live
Anthropic Models API (`GET /v1/models`, authed with the same CLI-login OAuth token
`/usage` reuses) so new Anthropic releases appear with no code or config change,
then merges any operator `VIBE_GATEWAY_MODELS` overrides (JSON `[{id,label,provider}]`
— same id overrides the label/provider, new ids are appended). The live result is
cached (1 h TTL) and **fails soft** to a small static fallback (current Opus/Sonnet/
Haiku) if the API is unreachable. In gateway mode (`VIBE_GATEWAY_URL` set) the
operator `VIBE_GATEWAY_MODELS` list is authoritative — its `provider` values drive
engine routing — and the daemon never auto-fetches; it degrades to a single
`default` entry when that env is unset. Never exposes provider keys.

```json
{ "models": [ { "id": "claude-opus-4-8", "label": "Opus 4.8", "provider": "anthropic" },
              { "id": "ollama:llama3:8b", "label": "llama3:8b", "provider": "ollama" } ] }
```

**Native providers + discovery (ADR 0016).** In direct mode the list also holds
every configured native provider's models, discovered live and namespaced
`provider:model` (`ollama:llama3:8b`). Since ADR 0037 (subscription only) that is
**Ollama only** (`VIBE_OLLAMA_URL` set): providers that need an API key (OpenAI,
Google, xAI, Mistral, DeepSeek, Groq, OpenRouter) are never configured, probed or
listed, even with their key in the daemon's env, and a session on one (a stored
`openai:…` id, or an operator entry whose `provider` is one of them) ends its turn
with an `error` frame ("disabled: it bills an API key") without calling the provider.
Entries may carry optional hints from the operator models file
(`~/.config/vibe-daemon/models.json`): `price` (`{in,out}` USD per 1M tokens),
`context` (tokens), `tags` (strings).

```json
{ "id": "ollama:qwen2.5-coder:14b", "label": "qwen2.5-coder:14b", "provider": "ollama",
  "context": 32768, "tags": ["coding", "local"] }
```

## GET /projects

Scans `VIBE_PROJECT_ROOTS` (default `/home/user`), syncs the catalog and returns
it, newest activity first (`scanner.ts`, filesystem only).
- **What counts as a project (2026-10-06):** an immediate child dir that's a git
  checkout (a `.git` dir, or a worktree's `.git` file) or has `package.json`,
  `pubspec.yaml` or `composer.json`. Scratch dirs, `Downloads`, SDKs without git
  and the like are skipped.
- **`VIBE_PROJECT_IGNORE`:** comma-separated dir names to hide anyway (this box
  sets `flutter`, the SDK checkout).
- **Pruning:** a rescan deletes rows whose dir vanished or no longer qualifies.
  Rows that have sessions, project-scoped prompts or notes are kept, because
  deleting them would cascade.
- A git-less `POST /projects` with no marker files is still returned and listed
  right after creation. It drops out on a later scan unless it has a session by
  then.

## GET /spend

Token/cost ledger aggregates (ADR 0017). `group` ∈ `model` (default) |
`project` | `provider` | `day`, and `days` is 1–365 (default 30).

```json
{ "group": "model", "days": 30, "since": "…",
  "totals": { "turns": 40, "input": 20000, "output": 30000, "cacheRead": 900000, "cacheWrite": 80000, "cost": 6.2 },
  "rows": [ { "key": "claude-opus-4-8", "label": null, "turns": 25, "…": "same sums" } ] }
```

`label` is the project name when grouped by project. `input` counts uncached
tokens only. Rows are sorted by cost, except by-day rows, which are
chronological. Project rows also carry `claudeMdBytes`: the size of the
project's root `CLAUDE.md`, or null if there is none (a server-side `stat`; the
absolute path is not returned). It feeds the CLAUDE.md-size saving tip.

## GET /spend/session/:id

One session's all-time ledger (ADR 0017), for the chat menu's **Token usage**
sheet: `{ "totals": {…same sums}, "rows": [ one per model ] }`, rows by cost.
An unknown id returns zero totals and no rows (the id is only a bound SQL
parameter). Read-only, bearer-gated.

## GET /usage/plan

Max-plan meters outside any chat (ADR 0020). This is the same cached value as
the chat `usage` frame (`usage.ts`, 5-minute TTL), so polling never reaches
upstream more often than that.

```json
{ "usage": { "session": { "label": "Session", "pct": 45, "resetsAt": "…", "severity": "normal" },
             "weekly": [ { "label": "All models", "pct": 12, "resetsAt": "…" } ] },
  "fetchedAt": "2026-10-06T12:00:00.000Z" }
```

`usage` and `fetchedAt` are null until the daemon has one good fetch (they stay
null in gateway mode).

## GET /system

Read-only server health (ADR 0019). The client polls it about every 3 seconds.

```json
{ "hostname": "snf", "uptimeSec": 624886, "load": [3.2, 3.1, 2.4],
  "cpu": { "cores": 4, "pct": 26.9, "tempC": 41 },
  "mem": { "total": 16705454080, "available": 4311351296, "swapTotal": 4294963200, "swapFree": 180224 },
  "disks": [ { "path": "/", "total": 249322430464, "free": 19291127808 } ],
  "net": [ { "iface": "eno1", "rx": 19506957456, "tx": 14664075567 } ],
  "gpus": [ { "name": "NVIDIA GeForce GTX 1070", "utilPct": 0, "memUsedMb": 2, "memTotalMb": 8192, "tempC": 51 } ],
  "top": [ { "pid": 2586468, "name": "postgres", "cpuPct": 0, "rssKb": 2294372 } ],
  "services": [ { "name": "tailscaled", "scope": "system", "state": "active" } ],
  "diagnostics": {
    "tailscale": { "available": true, "state": "Running", "dnsName": "box.tailnet.ts.net", "serving": true },
    "node": { "daemon": "v18.20.8", "shell": "v20.20.2", "mismatch": true },
    "daemon": { "uptimeSec": 5400, "sdkVersion": "0.3.291", "fcm": true } },
  "alerts": [ { "key": "disk:/", "message": "Disk / 92% full" } ] }
```

`diagnostics` (proposal 29) is refreshed at most every 5 minutes.
- `tailscale.serving`: some `tailscale serve` handler still proxies to
  `127.0.0.1`/`localhost` on the daemon port.
- `node.shell`: what a fresh interactive terminal's `node -v` prints.
- `tailscale` alert: the backend state isn't `Running`.
- `tailscale-serve` alert: the state is `Running` but nothing forwards to the
  daemon.

Byte fields are bytes; `rssKb` is KiB. `cpu.tempC` is `null` when the box has no
CPU hwmon sensor. `net` holds byte counters since boot for real interfaces
(`lo`, `veth*`, `br-*`, `docker*`, `virbr*` dropped); the client turns two polls
into rates.

## Drain (`/drain`)

Owner-only drain before a daemon restart ([proposal 82](../proposals/82-drain-before-restart.md),
[security.md](../security.md) #47). Bearer-gated like every route; no peer tool, run worker or Discord path calls it.
State is in memory: a restart ends the drain. There is no restart endpoint.

- `POST /drain` `{ timeoutSec? }` (default 600, clamped 60..3600) starts the drain and returns the view below.
  Calling it while draining is idempotent: the current view, no second notice. Audited `drain.start`.
- A ticker (every 2 s, only while draining) sends **one** fixed-text turn "not typed by the user" to each chat
  session that is busy or waiting on a prompt and not yet notified, including sessions that became busy after the
  POST (finish the step, start nothing new, commit or stash, finish or abort a rebase, write a handoff if work is
  left, end the turn). Idle sessions get nothing; terminal sessions are listed, never touched. Nothing is sent to a
  session that is rolling over (the notice would land between the handoff turn and `/clear`; the ticker sends it
  once the rollover ends) or whose task is over its budget (the turn would be stored for replay). "Notified" is
  tracked per engine instance: a worker restarted under the same session id (after failed verification) is a new
  engine and is notified once itself.
- `GET /drain` returns `{active, startedAt, deadline, ready, forced, sessions:[{id, projectId, title, kind, state}],
  work:[{kind, id, projectId, title, state}]}`. `state` is derived live: `busy`, `waiting_owner` (a prompt waits on
  the owner), `safe`, `timed_out` (not safe at the deadline) or `terminal`. A chat session is `safe` only after it
  has been continuously idle for 30 s: no running or queued turn, no pending prompt, not rolling over, no live
  background task; an engine that cannot report `busy()` is never safe. After a notice the 30 s counts only once the notice
  is confirmed: two turns have finished since it was sent (the running one, then the notice's own; the engine counts
  them, so a turn shorter than the ticker interval is not missed), or a tick has seen the session go idle and then
  busy again. Until then it needs 120 s of continuous idle: a notice absorbed into the running turn ends only one
  turn and cannot be told apart from one that has not started. `work` lists what has no live session:
  `verify` (a step being verified in a running run; a cancelled run leaves its step marked, which does not count) and `merge` (an item rebasing, testing or merging).
  `ready` = every chat session is `safe` and `work` is empty, **or** the deadline passed. `forced: true` means it is
  ready only because the deadline passed; a client must never show that as safe. Terminals never block `ready`.
- `DELETE /drain` cancels and re-admits (audited `drain.cancel`): each notified session still present gets one
  fixed turn "The restart was cancelled. If you stopped only because of the restart notice, continue; otherwise do
  nothing. (not typed by the user)" (only to the engine instance that was notified; not while rolling over), and
  queued merge items proceed. A drain nobody cancels expires 30 min after its deadline (audited `drain.expired`,
  same path), so automatic work never stays paused forever.

While draining, `governor.admit` refuses the automatic kinds `run_step` (the step is deferred and retried; no
"cannot start yet" turn is sent to the orchestrator), `schedule` and `continue` (retried next tick) with reason
`draining before a restart`, and the merge queue starts no new rebase/test (items stay `queued`, never bounced).
`POST /tasks/:id/dispatch` is a phone action, so it still works and the response carries
`warning: "draining before a restart"`. **Work already in motion finishes normally**: a verification, a merge test
already claimed, and `governor.heavy()` slots are not gated. If verification feedback restarts a worker, the ticker
notifies it like any busy session.

Background tasks: the SDK's `background_tasks_changed` message (a full replacement set; ambient tasks ignored) is
tracked per session and counted as busy. Checked against the real CLI on 2026-12-22 (one run, a background Bash
task); background subagents were not checked. Treat it as best effort: a background shell or subagent the CLI does
not report is not covered by `safe`.

## GET /governor

Resource governor read model ([proposal 78](../proposals/78-orchestration-graph-and-loop.md) O1).
Bearer-gated like every route. Byte fields are bytes; nothing here carries prompt text.

```json
{ "enabled": true,
  "readings": { "memTotal": 33591689216, "memAvailable": 8095064064, "swapUsedPct": 14.8,
                "swapIn": 1203344, "swapInPerS": 0, "memPsi": 0, "cpuPsi": 9.44,
                "cgroup": { "current": 5577478144, "high": 11811160064, "pinned": 2516582400,
                            "psi": 0, "swapMax": "max" },
                "cgroupPct": 47, "pinnedPct": 21 },
  "thresholds": { "minAvailGb": 4, "maxSwapPct": 90, "swapMinAvailGb": 8, "maxMemPsi": 20, "heavySlots": 2,
                  "taskUsd": 5, "maxPlanPct": 90, "pinnedPct": 80 },
  "headroom": { "ok": true, "reasons": [] },
  "plan": { "fiveHourPct": 42, "fiveHourResetsAt": "2026-12-17T14:00:00.000Z",
            "weeklyPct": 17, "weeklyResetsAt": "2026-12-21T09:00:00.000Z",
            "maxPct": 90, "paused": false, "reasons": [] },
  "heavy": { "used": 0, "total": 2, "waiting": 0 },
  "queue": [ { "kind": "heavy", "since": "2026-12-16T12:00:00.000Z" } ],
  "spend": { "day": null,
             "pausedTasks": [ { "taskId": "…", "spentUsd": 5.2, "capUsd": 5 } ] } }
```

A reading the box cannot give (`null`: no PSI, no cgroup v2, no swap) is ignored, never blocking.
`headroom.ok` is false ([proposal 80](../proposals/80-governor-memory-signal-and-usage.md) G1) when
available memory is under `minAvailGb`; swap is used at or above `maxSwapPct` **and** available memory
is under `swapMinAvailGb` (swap used alone never blocks: idle services park cold pages there);
system memory PSI or the daemon cgroup's own `memory.pressure` (`some avg10`) is at or above `maxMemPsi`;
the daemon cgroup's pinned memory (`memory.stat` anon + shmem + kernel) is at or above `pinnedPct` of
`memory.high`; or the plan's 5-hour or weekly usage window is at or above `maxPlanPct`.
`cgroupPct` (`memory.current`, which page cache fills to `memory.high` by design) is display only.
`swapInPerS` (`pswpin` pages per second from `/proc/vmstat` between two readings; `null` on the first)
is display only. `cgroup.swapMax` is `memory.swap.max` (`"max"`, bytes, or `null`). `reasons` says which (e.g. `plan 5-hour window 93% (resets 14:00 UTC)`).
`plan` is the Max meter's cached reading (`GET /usage/plan`; no extra network call): percent and
reset time per window, `null` when unknown. Unknown usage never blocks, and a window past its
reset time reads as unknown until the meter refreshes. `spend.day` is always `null` (the dollar
day budget was replaced by the plan's own limits; the key stays for older apps). `cpuPsi` is shown, not gating. Thresholds come from env: `VIBE_GOV_MIN_AVAIL_GB` (4),
`VIBE_GOV_MAX_SWAP_PCT` (90), `VIBE_GOV_SWAP_MIN_AVAIL_GB` (8), `VIBE_GOV_MAX_MEM_PSI` (20), `VIBE_GOV_HEAVY_SLOTS` (2),
`VIBE_GOV_MAX_PLAN_PCT` (90), `VIBE_BUDGET_TASK_USD` (5).

`POST /governor/budget` raises a task's cap: `{scope:"task", taskId, usd}` (stored on the task).
`scope:"day"` is `400` (the day budget was replaced by the plan's own limits). `usd` must be above
the current cap, else `400`; an unknown task is `404`. Returns `{ok, scope, capUsd, spentUsd, paused}`. A raise that
clears the cap resolves the `budget_paused` Inbox item and resumes held input / queued starts.
Audited as `governor.budget_raise`.

Where the governor gates (automatic starts only; the owner's own starts are never blocked):
scheduled runs wait (`waiting: …` status, retried each tick), continue-after-limit retries next
tick, `POST /tasks/:id/dispatch` answers `503 {error, reason, retry:true}` with `Retry-After: 30`,
and the merge queue's test run waits for a heavy slot. `POST /sessions` may add
`headroom:{ok:false, reasons}` to its `201` body when the box is short; the session still starts.
Audit kinds: `governor.low_headroom`, `governor.start_queued`, `governor.reap`,
`governor.pause_task`, `governor.pause_day`, `governor.queue_dropped`, `task.dispatch_refused`.

`GET /governor` also carries `workerDbs: {ready, failed: [{sessionId, error, at}]}` (cloned databases in use, and
the last 10 clones that failed; `error` is a short message with any URL removed).

`GET /governor` also carries `usage[]` and `orphans[]` ([proposal 80](../proposals/80-governor-memory-signal-and-usage.md)
G2, security.md #43), sampled every 30 s from the daemon cgroup's `cgroup.procs`; both are `[]` until the
first sample. **Approximate:** RSS double-counts shared pages and page cache is not per process.

```json
"usage": [
  { "scope": "session", "sessionId": "…", "projectId": "…", "cpuPct": 112.4, "rssBytes": 1610612736,
    "procs": 6, "comms": ["claude", "node", "esbuild"], "approximate": true },
  { "scope": "project", "sessionId": null, "projectId": "…", "cpuPct": 112.4, "rssBytes": 1610612736,
    "procs": 6, "comms": ["claude", "node", "esbuild"], "approximate": true },
  { "scope": "unattributed", "sessionId": null, "projectId": null, "cpuPct": 4, "rssBytes": 402653184,
    "procs": 3, "comms": ["node", "bash"], "approximate": true } ],
"orphans": [
  { "pid": 41234, "comm": "node (vitest 3)", "sessionId": "…", "projectId": "…", "cpuPct": 99.8,
    "rssBytes": 838860800, "ageS": 7260, "inboxTargetId": "orphan:41234:91234567" } ]
```

A process belongs to a session when its environment's `CLAUDE_CODE_SESSION_ID` matches
`sessions.claude_session_id`; the `claude` CLI itself (untagged) is matched through a tagged child's
`CLAUDE_PID`. Anything else (the daemon, terminals, `env -i` children, a tag with no session row) is
`unattributed`. `cpuPct` is percent of one core over the last 30 s (`null` on the first sample);
`comms` lists up to 5 process names (`comm`, never the command line), largest RSS first.
A process is in `orphans[]` when its parent is outside the cgroup, it is not the daemon's main pid, it
is at least 1 h old, and it averaged at least 50% of one core over the last 10 min (`cpuPct` is that
average). Each one raises one feed-only `orphan_process` Inbox item (`target_kind: "system"`,
`target_id` = `inboxTargetId`, `projectId` when attributed; never pushed), resolved when the pid exits;
a dismissed item is not raised again for the same process. Nothing is killed.

## GET /governor/metrics

`?days=7` (1-90, default 7; `400` otherwise). One row per local day, oldest first, empty days included:

```json
{ "days": [ { "day": "2026-12-16", "stepsMerged": 2, "costPerMergedStepUsd": 3.0,
              "heavyWaits": 3, "heavyWaitMedianS": 3, "heavyWaitMaxS": 20,
              "admissionWaits": 1, "admissionWaitMedianS": 60, "admissionWaitMaxS": 60,
              "reviewMedianS": 9000, "reviewMaxS": 14400 } ] }
```

`stepsMerged` counts merge-queue items that reached `merged` that day; `costPerMergedStepUsd` is their tasks'
spend (all sessions of the task, see below) averaged, `null` on a day with no merge. `heavyWaits` is every
heavy-slot acquisition (merge test runs and worker build/test commands; a wait of 0 counts, so the median is
honest); `admissionWaits` is each queued start the governor released after waiting for headroom. Owner review
time is `merged - ready_at`, where `merge_queue.ready_at` is set on entering `awaiting_approval`. Waits live in
the `governor_waits` table; a wait of 1 s or more is also audited `governor.heavy_wait` (`<session or item>:<s>s`).
Medians and maxima are `null` when the day has none. Per-task spend is summed over `sessions.task_id`
(set at dispatch/claim; backfilled from the merge queue, then `tasks.session_id`) plus the task's current
session, so a re-dispatched task keeps what its earlier sessions cost; a deleted session's cost is gone with its row.

## Worker environment

[Proposal 78](../proposals/78-orchestration-graph-and-loop.md) O1b. A **worktree** session (`worktree:true`) is a
worker and gets its own execution environment; every other session is unchanged. Set per project by a paired
device through `PUT /projects/:id/settings`, never from the repo and never through a peer tool:

- `worker_ports`: `{ENV_NAME: offset}`, <= 16 entries. Each worker has its own block of
  `VIBE_WORKER_PORT_BLOCK` (10) ports starting at `VIBE_WORKER_PORT_BASE` (20000), stored in `worker_ports`,
  never shared by two live sessions, freed when the session row goes. The daemon sets each named var to
  `block base + offset` and always `VIBE_PORT_BASE`. Env names match `^[A-Z][A-Z0-9_]{0,63}$`, offsets are
  `0..block-1`, and `PATH HOME SHELL USER NODE_OPTIONS`, `LD_*`, `DYLD_*`, `CLAUDE_*`, `ANTHROPIC_*`, `VIBE_*`,
  `GIT_*`, `NPM_CONFIG_*`, `SSH_*` are refused (also dropped again in `sessionEnv()`).
- `worker_db`: `{template, admin_url_env, vars: {WORKER_VAR: DAEMON_ENV_NAME}}`. `template` is a database name
  (`^[a-z][a-z0-9_]{0,40}$`, not `vibe_w_*`); `admin_url_env` and every `vars` value are env var **names**
  matching `^VIBE_PG_[A-Z0-9_]{1,40}$`, whose values live only in the daemon's environment. On creating a
  worktree session the daemon runs `CREATE DATABASE "vibe_w_<id>" TEMPLATE "<template>"` with the admin URL
  (before the `201`; it is a file copy, see the proposal for timings) and sets each `WORKER_VAR` to the URL in
  its source env var with the database swapped for the clone. A failed clone (template busy, server down, env
  var missing) never blocks the session: it starts without the DB vars, audits `worker_db.clone_failed` and
  shows on `GET /governor` `workerDbs.failed`. The clone is dropped (`DROP DATABASE ... WITH (FORCE)`) when the
  session is deleted or pruned, and a startup sweep drops clones whose session is gone. The daemon only ever
  drops a database that starts with `vibe_w_` **and** is recorded in its `worker_dbs` table as created by it.
  Audit: `worker_db.create` (`<session>:<name>:<ms>ms`), `worker_db.clone_failed`, `worker_db.drop`,
  `worker_db.drop_failed`, `worker_db.drop_refused`, `worker_db.sweep`. Sessions created before the setting
  existed are not back-filled.
- `heavy_patterns`: up to 30 regex strings (<= 100 chars each, must compile), matched against a worker's Bash
  command; default `\bnpm (run )?test\b`, `\bnpx vitest\b`, `\bvitest\b`, `\bjest\b`, `\btsc\b`,
  `\bflutter (test|build|analyze)\b`, `\bgradle\b`, `\./gradlew\b`, `\bcargo (build|test)\b`,
  `\bpnpm (run )?(test|build)\b`, `\bnpm run build\b`. Patterns with a backreference or a nested quantifier are
  refused (`400`) and only the first 512 chars of a command are tested. A match waits in the `PreToolUse` hook for one of the
  `VIBE_GOV_HEAVY_SLOTS` governor slots (and box headroom) before the command runs; `PostToolUse`,
  `PostToolUseFailure` and `PermissionDenied` free it, and so do an interrupt, a stop or the end of the SDK loop. A wait
  longer than 25 min runs the command anyway (audit `governor.heavy_wait_timeout`); a slot is freed after 60 min
  whatever happens. Ticket-origin sessions keep one composed hook: its plan-mode denial runs first and wins.
  Known limits: a backgrounded command frees its slot when the tool call returns; a command that
  asks the phone takes its slot after the approval.

## GET /presets

Agent CLIs (ADR 0016) installed on the server, ids + labels only:
`{ "presets": [ { "id": "codex", "label": "Codex CLI" } ] }`. Start one with
`POST /sessions { "kind": "terminal", "preset": "codex" }`. The server types its
fixed command into a new tmux shell, and the session title defaults to the
label. You get a 400 for an unknown or non-string preset, a preset on a
`claude` session, or a CLI that isn't installed.

The `id` is server-assigned and **stable for the session's life** — the client
stores it and reuses it for every WS (re)attach (reattach.md: a new id orphans
the tmux session).

## DELETE /sessions/:id

Tears the session down for good (distinct from a WS close, which only detaches):

- terminal → `tmux -L vibe kill-session -t vibe-<id>`
- claude → stop the Agent SDK process if running
- delete the `sessions` row (cascade `messages`)

A worktree session's checkout is removed **only if nothing would be lost** — clean
tree, no git-ignored `.env*` outside `node_modules` (reported as `dirty`), no commits beyond `base_ref`, never `--force` (a hand-deleted directory is
just pruned). Otherwise it stays on disk and the response is `200`
`{ "kept": true, "path": "…", "branch": "vibe/s_…", "reason": "dirty"|"commits"|"error" }`
(the session row is deleted either way). Audited `session.worktree.remove` /
`session.worktree.kept`.

Response `204` (or the `200` above). Idempotent: deleting an already-gone session is `204`, not `404`.

## Attachments (image input, claude sessions)

`POST /sessions/:id/attachments` (`kind=claude` only) takes the **raw image bytes
as the request body** (not multipart — the daemon buffers them with a per-parser
`bodyLimit`), validates and stores it, and returns a ref the `user` WS frame
carries (`images:[attachmentId]` — [claude-ws.md](./claude-ws.md#attachments-image-input)).
Why REST not WS: a multi-MB blob doesn't belong in the JSON event stream; this
keeps the same lifecycle-on-REST / stream-on-WS split as session creation.

- **Validate by magic bytes**, not extension or client `Content-Type`: png/jpeg/
  webp/gif only. Reject over the size cap **before** buffering the whole body.
- Stored as a **SQLite BLOB** keyed by a **server-minted random id** — no
  client-supplied path (traversal), no filesystem write surface at all.
- `messages` rows reference the attachmentId; blobs are deleted with the session on
  `DELETE /sessions/:id` (the `attachments` row cascades on the FK).
- `GET /attachments/:id` serves the blob (bearer-gated, same as every route) for
  thumbnail and history redraw.
- Audit each upload to `events` (size, mediaType, session). Rejections are
  audited as `attachment.reject` (`<session>:<too_large|unsupported_type>:<bytes>`),
  including the parser-level `bodyLimit` 413 (route `errorHandler`).
- **Client normalizes before upload** (`chat/domain/image_normalize.dart`): any
  non-allowlisted format or >1568px image is decoded by the engine, downscaled,
  and re-encoded PNG. Needed because `Pasteboard.image` on Windows returns BMP
  (→ 415 before 2026-10-06). The 415/413 error shows `(HTTP <code>)` in the
  snackbar and is written to the client log (Settings → Copy logs).

## File edits (session file viewer)

Post-hoc, git-style view of what a claude session changed
([proposal 20](../proposals/20-session-file-viewer.md)). Reconstructed from the
persisted `messages.tool_json` rows — works for live **and** past sessions, no
WS change.

- `GET /sessions/:id/file-edits` →
  `[{path, relPath, edits, adds, dels, written, lastTs}]` — Edit/Write/MultiEdit
  ops grouped by `input.file_path`, `isError` ops skipped. `written` = a `Write`
  overwrote/created the file. DB-only, no filesystem access.
- `GET /sessions/:id/file-edits/diff?path=<abs>` →
  `{path, relPath, edits:[{ts, tool, replaceAll, diff, adds, dels, truncated}]}`
  — one unified-diff section per edit in ts order (edits are **not** chained:
  they're disjoint snippets of an unknown full file). `Write` renders as
  all-additions. Cuts append a visible `… +N lines truncated` marker — never
  silent. DB-only.
- `GET /sessions/:id/file?path=<abs>` →
  `{path, relPath, content, size, truncated}` — the only filesystem read.
  Guards in order: path must be in the session's own **edit set** (capability,
  not a file browser) → `realpath` + `pathInRoots` re-check → regular file →
  size cap (`VIBE_MAX_FILEVIEW_BYTES`, default 512 KiB) → NUL sniff ⇒ `415`.
  Every read audited to `events` (`file.read`).

## Session tree (`@file` autocomplete)

`GET /sessions/:id/tree?q=<substr>&limit=<n>` →
`{root, files:[{relPath}], truncated}` — file **names** under the session's
project ([ADR 0010](../decisions/0010-session-tree-read-surface.md),
`security.md` #13). Names only: content still needs the edit-set capability of
`GET /sessions/:id/file` above.

Guards: project path in `pathInRoots` (else `403`; unknown session or session
without a project ⇒ `404`) → pure `node:fs` walk, no shell-out → symlinks skipped
(never followed) → dotdirs + `node_modules`/`build`/`dist`/`target`/`vendor`/
`coverage` excluded → ≤5000 entries walked, `limit` clamped to 50 → `truncated`
set whenever anything was cut (never silent). Audited as `session.tree`,
rate-limited 30/min.

The daemon does **not** resolve a mention: the client inserts the literal
`@lib/core/theme.dart` text into the `user` frame and Claude reads it with its own
gated Read tool. No wire change.

## Session image (chat preview)

`GET /sessions/:id/image?path=<rel-or-abs>` → raw image bytes, `Content-Type`
from the sniff, `Cache-Control: no-store`
([ADR 0021](../decisions/0021-session-image-read-surface.md), `security.md` #23,
[proposal 33](../proposals/33-chat-images.md)). The client previews image paths
Claude mentions in a reply.

Guards: session with a project (else `404`; no `path` ⇒ `400`) → relative path
resolved against the project root; root and target `realpath`'d, target must be
inside **this session's** project (sibling project, outside path, symlink escape
⇒ `403`) + `pathInRoots` → regular file (else `404`) → ≤ `VIBE_MAX_ATTACH_BYTES`
(else `413`) → bytes must sniff png/jpeg/webp/gif (else `415`, whatever the
extension). Audited as `file.image`, rate-limited 120/min.

## Rewind (file checkpoints)

`POST /sessions/:id/rewind {messageId, dryRun?}` undoes a user message's file edits
**and everything after** ([ADR 0023](../decisions/0023-checkpoint-rewind.md),
[M8 spike](../spikes/M8-spike-checkpoint-rewind.md), `security.md` #24). `messageId`
is a daemon `messages.id` (from the `history` frame) of a *user* message in this
session. `dryRun` defaults to **true**; send `false` to really rewind.

Response `200`: `{canRewind, dryRun, filesChanged[], insertions?, deletions?, skippedLinks?}`
— `filesChanged` are project-relative (absolute if outside the project but inside
another root). A real run returns the file list from its dry run (the SDK returns none).
`canRewind:false` + `error` when the SDK refuses.

Errors: `400` bad body · `404` unknown session / not a claude session / message not a
user row of this session / row has no checkpoint uuid (older turns) · `409` session
not running (open the chat), a turn is running, or a rewind already in flight · `403`
the SDK's file list reaches outside the project roots (nothing is rewound) · `400`
engine has no rewind (native). Audited `session.rewind` / `session.rewind.dry` /
`session.rewind.denied`. Edits made through **Bash** are not tracked and not undone.

## File browser

`GET /sessions/:id/browse?path=<folder>` and `GET /sessions/:id/browse/file?path=<file>`
([proposal 46](../proposals/46-file-browser.md), `security.md` #31). Bearer-gated, **read-only**,
90/min. Paths are relative to the session's checkout (its worktree if it has one); `path` omitted =
the root.

- Folder → `{path, entries:[{name, type:"dir"|"file"|"link", size?, readable}], truncated}` — folders
  first, then files, case-insensitive; max 500 entries. `.git` is never listed. `readable:false` marks
  secret-looking files and links that leave the project (listed, not openable).
- File → `{path, size, truncated, content}`; text only, first 256 KiB.
- Errors: `400` bad/NUL/over-long path, a file where a folder is expected or vice versa · `403` outside
  the project (**identical whether or not the target exists**), `.git`, or a secret-looking file ·
  `404` not found / session unknown · `415` binary. Successful reads are audited `file.browse`.

## Project files

[ADR 0030](../decisions/0030-project-file-writes.md), [proposal 59](../proposals/59-project-files-transfer.md),
`security.md` #33. Every route exists under **both** `/projects/:id/files…` (the project path) and
`/sessions/:id/files…` (the session's worktree, else the project path; any session kind). Bearer-gated.
`path` is relative to that root; same confinement as the [file browser](#file-browser) (`403` outside the
project, identical whether or not the target exists; `.git` and secret-looking files refused for read,
download and write). Error bodies are `{error}` with a short fixed sentence, never a path.

- `GET …/files?path=` → folder listing, same shape as the browser. 90/min.
- `GET …/files/text?path=` → `{path, content, sha, mtime, size}`; `sha` = SHA-256 hex of the bytes,
  `mtime` ISO-8601. `413` over `VIBE_MAX_EDIT_BYTES` (never truncated), `415` binary (NUL in the first
  8 KiB) or not valid UTF-8, `400` not a regular file. A UTF-8 BOM is kept in `content`. Audited `file.read`. 90/min.
- `PUT …/files/text` JSON `{path, content, baseSha}` (save an existing file) or `{path, content, create:true}`
  (new file); exactly one of the two. → `{path, sha, mtime, size}`. `409 {error, sha}` when the current bytes
  don't hash to `baseSha` (`sha` is the current one); `409` when `create` and the name exists (a dangling
  symlink counts as existing); `413` content over the edit cap (UTF-8 bytes); `404` missing file/folder
  (folders are never created); `400` bad name (empty, `.`/`..`, `\`, control characters, over 255 bytes) or body; `403` `.git`
  or secret-looking name. Audited `file.write`. 30/min.
- `GET …/files/raw?path=` → the bytes, `Content-Type: application/octet-stream`, `Content-Length`,
  `Content-Disposition: attachment; filename="<ascii fallback>"; filename*=UTF-8''<name>`,
  `X-Content-Type-Options: nosniff`. `413` over `VIBE_MAX_DOWNLOAD_BYTES`. Audited `file.download`. 30/min.
- `PUT …/files/raw?path=&overwrite=0|1` body `application/octet-stream`, streamed to disk (never buffered
  whole) → `{path, sha, size}`. `409` target exists and `overwrite` isn't `1`; `404` folder missing;
  `413` over `VIBE_MAX_UPLOAD_BYTES` (also when `Content-Length` says so up front; temp file removed,
  audited `file.upload_reject`); `415` any other content type; `507` disk-guard refused (ADR 0025 message); `400` interrupted upload.
  Audited `file.upload`. 30/min. These routes use their own content-type parser, separate from the
  5 MiB image-attachment one.

Writes are atomic (temp file `.<name>.vibe-<hex>.tmp` in the target's real folder, fsync, rename), keep
the existing file's mode (new files 0644), and write through an in-root symlink to its real file. One
write at a time per project. Audit detail is `<projects|sessions>:<id>:<bytes>:<path>` (path last; it may contain `:`).

| Env var | Default | Meaning |
| --- | --- | --- |
| `VIBE_MAX_EDIT_BYTES` | 2 MiB | largest text file readable/savable through `files/text` |
| `VIBE_MAX_DOWNLOAD_BYTES` | 200 MiB | largest `files/raw` download |
| `VIBE_MAX_UPLOAD_BYTES` | 100 MiB | largest `files/raw` upload |

## Pull request & CI status

`GET /sessions/:id/ci` and `GET /projects/:id/ci` ([proposal 45](../proposals/45-pr-ci-status.md),
`security.md` #30). Bearer-gated, 30/min, **read-only**, cached 30 s per checkout. Always `200`
for a known project/session (`404` unknown, `403` outside the allowed roots):

- `{available:false, reason}` — origin isn't a GitHub repo, detached HEAD, not a git repo, `gh`
  missing / not signed in, repo not found, GitHub unreachable. `reason` is one of a few fixed sentences.
- `{available:true, repo:"owner/name", branch, pr, checks, checksState, runs}` — `pr` is `null` or
  `{number, title, state, url, base, isDraft, review, mergeState}` (`base` is the branch the PR merges into); `checks[]` / `runs[]` are
  `{name, state:"passing"|"failing"|"pending"|"skipped", url?}` (`checks` come from the PR's rollup;
  `runs` — the branch's latest five workflow runs — only when there is no PR); `checksState` is
  `passing | failing | pending | none`.

## Scheduled prompts

[ADR 0027](../decisions/0027-scheduled-prompts.md), `security.md` #29. Bearer-gated, 30/min (run-now 6/min).

- `GET /schedules` → `{tz, offsetMin, now, schedules:[{id, projectId, projectName, title, prompt, mode, model, kind, time, days, runAt, enabled, nextRunAt, lastRunAt, lastStatus, lastSessionId}]}`. `tz` / `offsetMin` are the **server's** zone — daily times are its local clock.
- `POST /schedules {projectId, title, prompt, kind, …}` → `201` the schedule. `kind:"daily"` needs `time` (`HH:MM`) and optional `days` (distinct 0-6, Sunday = 0; `null` = every day); `kind:"once"` needs a future ISO `runAt`. `mode` is `ask` (default) | `plan` | `auto`; `model` optional. Limits: 50 schedules, title ≤ 120, prompt ≤ 8000. `400` bad/unknown field, `404` no such project, `403` project outside the allowed roots, `429` too many.
- `PATCH /schedules/:id` — any subset of the fields above plus `enabled`; retiming or re-enabling recomputes `nextRunAt`.
- `DELETE /schedules/:id` → `204` (idempotent). Sessions it already started are kept.
- `POST /schedules/:id/run` → `201 {sessionId}`: start a run now; does not move `nextRunAt`. `429` when the live-session cap is hit, `409` otherwise (e.g. the previous run still going).

A run is an ordinary session titled `⏰ <title>` primed with the prompt; `lastStatus` is `started`,
`missed`, `waiting: …` (retried each tick), `skipped: …` or `failed: …`.

## Branch a conversation

`POST /sessions/:id/fork {messageId, at?}` ([proposal 42](../proposals/42-branch-conversation.md),
[M14 spike](../spikes/M14-spike-fork.md)). `messageId` is a daemon `messages.id` of a *user* message
in this session (from the `history` frame); `at` is `"after"` (default — keep that turn and its
reply) or `"before"` (keep only what precedes it).

`201` → `{id, project_id, kind:"claude", title:"↳ …", status:"stale", created_at, model, copied}`.
The new session resumes independently (open it via `WS /session/:id` as usual); the original is
untouched. Errors: `400` bad body / a worktree or native-engine session · `403` project outside the
allowed roots · `404` unknown session, or the message isn't a user turn with a checkpoint (older
turns) · `409` no SDK conversation yet, a turn is running, or a later message can't be mapped ·
`500` (generic) when the SDK fails — nothing is created. Rate-limited 10/min; audited `session.fork`.
File checkpoints do not follow a fork, so rewind is unavailable for the copied turns.

## Git write (stage / commit / branch — no push)

[ADR 0024](../decisions/0024-git-write-surface.md), `security.md` #26. Two scopes with
identical bodies: `/projects/:id/git/<op>` (the project checkout) and
`/sessions/:id/git/<op>` (the session's checkout — its worktree if it has one,
ADR 0022; Claude sessions only). All bearer-gated, 30/min, one write at a time per
checkout. Failures are generic (`409 git refused …`) — git's own stderr is never echoed.
One exception: a repo whose git config defines a filter, merge or diff driver command
or an `includeIf.onbranch:` include is refused with `409 repo_config_unsafe: <key>` — the
key name only, never its value (ADR 0032 §4). Worktree creation reports the same text.
Stage with no `paths` (`add -u`) returns `409` in a repo with submodules; pass explicit paths.

| Op | Body | Notes |
|----|------|-------|
| `stage` | `{paths?: string[], allowSensitive?: bool}` | Relative or absolute paths **inside the checkout**, ≤500, passed after `--` as *literal* pathspecs (no globs). Refused with `400`: leading `-`, NUL, outside the checkout (incl. symlink escapes), anywhere under `.git`, a directory (name files), and secret-looking names (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`/`id_ed25519`…, `.netrc`) unless `allowSensitive:true`. **No `paths`:** project scope = `git add -u` (tracked changes only, never untracked); session scope = the session's own edit set (secrets and out-of-checkout files skipped). → `{staged: [paths]}` |
| `commit` | `{message}` | 1–500 chars, no NUL, must not start with `-` (`400`); nothing staged ⇒ `409`. Message is the value of `-m`. Author = the paired device (`user.name` = device name, `user.email` = `<deviceId>@vibe.local`). `--no-verify`, no GPG. → `{sha, subject, filesChanged}` |
| `branch` | `{name}` | `^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$`, no `..` `@{` `//`, no trailing `/` or `.lock`, re-checked by `git check-ref-format`. Creates **and switches** (`checkout -b`); `409` if the name exists or tracked files have uncommitted changes (untracked files don't block). No delete, no force. → `{branch}` |

`GET /sessions/:id/git-status` is the read-only status of the session's own checkout
(the project route can't see a worktree). There is **no** push, pull, fetch, reset,
rebase, merge, remote or stash route (`404`). Audited `git.stage` / `git.commit`
(message cut to 80 chars) / `git.branch`.

## Settings (session rules + disk limits)

[ADR 0026](../decisions/0026-session-rules-and-settings.md), `security.md` #27. Bearer-gated.

`GET /settings` → `{settings: [{key, type, value, default, isDefault, min?, max?, maxLen?}]}` for the
six known keys (`rules.enabled`, `rules.text`, `permissions.approve_all`, `disk.alert_percent`,
`disk.min_free_gb`, `disk.daemon_data_alert_gb`).

`permissions.approve_all` (boolean, default `false`; [ADR 0035](../decisions/0035-approve-everything-setting.md),
`security.md` #7): when `true`, a session in Auto mode no longer asks the phone for file tools outside
the project folders or for Bash ask-list shapes. Read per call, so it takes effect on running sessions
without a restart. Ask/Plan mode, `AskUserQuestion` and the ticket-origin plan lock are unaffected.
Each call it lets through is audited `permission.auto_allow` with ` [approve_all: out of scope or
ask-list]` appended to the detail.

`PUT /settings {values: {key: value, …}}` (30/min) → the same view. `null` resets a key to its
default. All-or-nothing: an unknown key, wrong type or out-of-range value is `400
{error:"<key>: <why>"}` and nothing changes. Audited `settings.update` (key names; `rules.text` as
its length only).

`GET /system` also returns `limits.claude`, `limits.terminal` and `limits.worktrees`: the live
session caps (`VIBE_MAX_CLAUDE`, `VIBE_MAX_TERMINAL`) and the worktree cap (`VIBE_MAX_WORKTREES`),
read from the same functions the server enforces with. The desktop Workspace caps open tabs at
`claude + terminal`, or 8 when the fields are missing (older daemons). See
[proposal 86](../proposals/86-workspace-tab-groups.md).

`GET /system` also returns `footprint` (the daemon's own disk use) and `limits` (the thresholds in
force) — see [ADR 0026](../decisions/0026-session-rules-and-settings.md).

Effects: the rules text is appended to the system prompt of every session **started after** the
change; `disk.alert_percent` is read by `GET /system` and the monitor on every tick;
`disk.min_free_gb` makes `POST /sessions` and `POST /projects` answer `507
{error:"Only 3.0 GB free where this lives (minimum 5 GB) — …"}` (and audit `session.disk_guard`).

## Audit log + devices (admin surfaces)

`GET /events?limit=<n>&before=<iso>&kind=<prefix>` →
`[{id, kind, device_id, detail, ts}]`, newest first. `limit` is clamped to **200**
server-side; page backwards with `before=<ts of the last row>`; `kind=` matches by
prefix (`permission` covers `permission.allow|deny|auto_allow|timeout`).

- **Read-only.** No `POST`/`PATCH`/`DELETE` — a mutable audit log isn't one.
- **The read is not itself audited** (it would amplify without informing).
- Disclosure note: `detail` carries session ids, tool names and absolute paths.
  Bearer-gated behind the tailnet, same as `GET /projects` (security.md #14).

`GET /devices` returns `{id, name, paired_at, last_seen, current}`; `current`
marks the calling device so the client can warn that revoking it signs the app
out. Every new device (a successful `POST /pair`, or a first-seen id written straight
into the DB) raises the pushed `device-paired` alert ([inbox.md](inbox.md)). `DELETE /devices/:id` is unchanged (security.md #4) — the app now calls it.

## External sessions (discovery)

`GET /sessions?project_id=` also picks up sessions started **outside** the
daemon — e.g. the `claude` CLI run directly over SSH in a project directory —
so a session can be started either way and continued from the other
(`vibe-daemon/src/discover.ts`).

Before listing, the daemon scans that project's Claude Code transcript dir,
`~/.claude/projects/<path with every "/" replaced by "-">/*.jsonl`, and
inserts a row for any `.jsonl` (session id) it doesn't already have —
`kind:'claude'`, `claude_session_id` = the filename, **`status:'stale'`** (not
`live` — see [Concurrency caps](#concurrency-caps): a project can easily have
more old transcripts than the live cap, so a discovered row only counts once
actually opened). Its first `WS /session/:id` attach backfills `messages` from
that transcript (`vibe-daemon/src/transcript-import.ts`) before resuming, so
the app's history matches the CLI's exactly, and flips the row to `'live'`
(`claude-ws.md`).

**Deleting a discovered row** (`DELETE /sessions/:id`) records its
`claude_session_id` in `dismissed_transcripts`, and discovery skips those ids —
otherwise the untouched `.jsonl` would re-list it on the next `GET /sessions`.
The transcript itself is never touched, so `claude --resume` still works on the
server. The same applies to any daemon-created claude row that got a
`claude_session_id`, since the SDK writes its transcript to the same dir.

**Bulk clear:** `POST /sessions/prune {project_id, older_than_days?}` deletes the
project's `stale` rows (all, or only those with `created_at` older than N days)
exactly like per-row `DELETE` — dismissed so discovery won't re-list, transcript
untouched. Live rows and any session a CLI is running right now are skipped.
Audited as `session.prune`. The app exposes it as "Clear stale" on the project's
session screen.

**Empty and titled on discovery:** a transcript with no user turn is not
registered (the CLI push hook, `hook.ts`, still registers one — its first turn
may not be flushed yet). A discovered row is titled from the CLI's own
`{"type":"ai-title"}` transcript entry when present, else by the first-prompt
heuristic on attach (ADR 0009); the mirror keeps it current as the CLI refines
it. A manual rename pins the title as before.

**Still running on the server:** a listed row whose CLI process is live right
now carries `external: {status: "busy"|"idle"}`. Opening it mirrors the CLI
rather than resuming (one writer per transcript) — see
[claude-ws.md](./claude-ws.md) and [ADR 0012](../decisions/0012-external-session-mirror.md).

## Status field

`sessions.status` (`PLAN.md §3`) reflects the backing process:

| status | meaning | set when |
|--------|---------|----------|
| `live` | backing tmux/SDK process running | on create; on successful WS attach |
| `dead` | shell exited / SDK ended | terminal `onExit`, or SDK session end |
| `stale` | row exists but `tmux has-session` misses (e.g. machine rebooted) | lazily, when an attach `4404`s — see reattach.md follow-up |

`GET /sessions` returns this so the dashboard greys out non-`live` sessions
instead of offering a dead attach.

## Create → attach sequence

```
app ── POST /sessions {kind:terminal} ──► daemon: tmux new-session -d vibe-<id>
    ◄── 201 {id: s_42, status: live} ────  + insert row
app ── WSS /pty/s_42  (Bearer) ─────────► has-session? → attach (reattach.md)
    ◄── raw tmux bytes ─────────────────
   (drop / IP roam → reconnect to the SAME s_42, attach-only)
app ── DELETE /sessions/s_42 ───────────► kill-session + drop row
    ◄── 204 ────────────────────────────
```

## Build dependencies (not yet in repo)

This contract presumes infrastructure that lands first — flagged so the doc
isn't mistaken for buildable-today:

- **M1 auth** — bearer-token middleware on every route (`PLAN.md §2C`). REST
  session endpoints must not ship before it; they create real shells.
- **SQLite layer** — `projects` / `sessions` tables via `better-sqlite3`
  (`PLAN.md §3`). `POST /sessions` needs a valid `project_id`.
- **tmux wiring** — the `-L vibe` lifecycle from ADR 0004.

Until then, `serve-pty.ts` stays the spike (create-on-connect); it is **not** the
M2 shape and should be replaced, not extended.

## Gotchas

- WS close = **detach**; only `DELETE /sessions/:id` kills. Never let the byte
  channel destroy a session (reattach.md).
- Validate `project_id` exists and its `path` is inside the allowed roots before
  spawning a shell there — this is a shell-over-network surface (`docs/security.md`).
- `kind=claude` rows carry a null `claude_session_id` until the first SDK `init`;
  resume is impossible before then — the dashboard should reflect "not started".

## Follow-ups

- Decide id scheme (uuid vs. short slug) — must be URL-safe and stable.
- Reconcile `status` on daemon boot: sweep `sessions`, mark rows `stale` whose
  `tmux has-session` misses, so a reboot doesn't leave phantom `live` rows.
- Audit-log create/delete to the `events` table (`PLAN.md §3`).
