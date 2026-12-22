# 78 — Orchestration: graphs and loops in VibeMobile

**Status:** idea 2026-12-16 (owner: plan now, build after the in-flight work; review before any
step starts). Updates [64](64-swarm-and-prior-art-survey.md) and builds on
[65](65-swarm-tasks-and-leases.md), [ADR 0032](../decisions/0032-merge-queue.md). Build steps:
PLAN.md "Next phase", track O.

## Why

The owner wants "graph/loop engineering": an orchestrator session that splits work, runs worker
sessions, checks their results and loops until done, steered from the phone. Anthropic's name for
this: **workflows** (predefined graphs of LLM steps: chaining, routing, parallel branches,
orchestrator→workers, evaluator→optimizer) versus **agents** (the model directs its own loop).
No official Anthropic doc is called "graph engineering"; the product closest to a graph is Claude
Code's [dynamic workflows](https://code.claude.com/docs/en/workflows.md) ("the script holds the
plan": `agent()`, `parallel()`, `pipeline()`, `phase()`). **"Loop engineering" is official**:
[Getting started with loops](https://claude.com/resources/articles/getting-started-with-loops)
(Jun 2026) names four loops: turn-based, goal-based (`/goal`), time-based (`/loop`, `/schedule`)
and proactive (event-driven, no human watching).

## What Anthropic recommends (research 2026-12-16; sources verified unless marked)

- Start simple; add steps only when one prompt falls short ([Building effective agents](https://www.anthropic.com/engineering/building-effective-agents), Dec 2024, still the baseline).
- Multi-agent only for context protection, parallel work or specialization; split by needed
  context, not by role; expect 3–15× tokens; coding is a named poor fit for heavy fan-out
  ([multi-agent research](https://www.anthropic.com/engineering/multi-agent-research-system), [when to use multi-agent](https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them)).
- Long-running work: feature list + progress notes, one feature per session, test end to end,
  clean state; a separate **skeptical evaluator** beats self-critique; remove scaffolding as
  models improve ([effective harnesses](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents), [harness design](https://www.anthropic.com/engineering/harness-design-long-running-apps)).
- Context: compaction, note files, subagents return ~1–2k-token summaries ([context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)).
- Durable event log so a harness crash resumes a session ([Managed Agents](https://www.anthropic.com/engineering/managed-agents)).
- Human review is the bottleneck at scale ([scaling agents](https://www.anthropic.com/institute/scaling-agents), 2026-12-15).
- Shipped in Claude Code: **dynamic workflows** (scripted fan-out, cross-check, "keep fixing
  until the check passes"), **`/goal`** (work until a condition holds; Stop-hook evaluator),
  **`/loop`**, agent view, cross-session messaging, Projects (cloud, beta). **Agent teams do not
  run in Agent SDK sessions.** Whether dynamic workflows run in SDK sessions: one source says yes
  (docs), one says untested → spike O0.

## What exists (prior art, 2026-12-16)

Crowded category. First-party: Claude Projects (coordinator + parallel threads, phone apps).
Open source with Android apps: Orchestrator.inc (orchestrator, worker per worktree, reviewer
agent, CI/review feedback routed to the owning worker, lanes Working / Needs you / In review /
Ready to merge), Orca, Paseo. Paid: Devin managed Devins, Factory (validator agents checking a
written contract; autonomy levels L1–L4). Details and links: the 2026-12-16 research in the
owner's handoff; update proposal 64's survey with them in step O9.

VibeMobile already has (scoper 2026-12-16): Tasks + worktree dispatch (phone only), leases
(advisory), merge queue with phone approval and failure-to-author, peer tools (list/send/read,
claim/complete), schedules (once/daily), continue-after-limit, per-session model/effort, Inbox.
**Missing:** spawn from a session, completion callback/wait, verify-and-retry loop, budgets,
run-tree view, durable resume.

Where VibeMobile is ahead: local merge queue gated on the phone (cloud auto-fix can't react to
merge conflicts); transcripts stay on the box; leases at tool-call time.

## Case against (keep in view)

- Claude Projects, Orchestrator.inc and Orca already cover most of this; reuse beats rebuild.
- Multi-agent costs 3–15× tokens; a single well-prompted session often matches it.
- Harness parts go stale with each model release.
- More workers produce more PRs than one owner can review; the phone becomes the bottleneck.
- Box limits are real: swap at 100% and the daemon at 8 of 11 GB on 2026-12-16.
Design consequence: thin layer over Claude Code's own workflows/`/goal` where they run; build only
what they lack (phone checkpoints, budgets, merge gate, run tree), and cap concurrency by memory.

## Steps (track O; one PR each; owner review before O1)

**Owner, 2026-12-16: this is the primary goal.** Build the loop machinery first, then use it to
do everything else (76, 79, editor fixes, cleanup). So the first phase is a *walking skeleton*:
the smallest loop that can take a planned step, run it in a worker, check it and bring it to the
phone, then prove itself on a real step (dogfood).

### Efficiency is the main goal (owner, 2026-12-16)

Maximize throughput: as many parallel sessions as the box can carry, each fully isolated, with
the box's real limits driving the schedule (not fixed caps).
- **Box facts (2026-12-16):** a small home server: few CPU cores, ~32 GB RAM (swap full that
  day), plenty of disk, a shared Postgres alongside other services. Claude sessions are API-bound
  (low CPU, ~0.3–0.5 GB each); **builds and tests are CPU-bound** (≈2 heavy jobs at once on 4
  cores). So: many sessions, few concurrent heavy jobs.
- **Parallel by default:** the run is a dependency graph; every step whose inputs are ready
  starts at once (up to governor headroom). Split work by files/area of ownership so workers
  don't collide (leases), as Anthropic advises (split by context, not by role).
- **Isolation per worker:** own worktree and branch; own database cloned from a template
  (`CREATE DATABASE … TEMPLATE` on the shared Postgres, dropped at the end); own port range;
  shared read-only caches (pnpm store, pub cache, Gradle) so setup is near-free.
- **Heavy-job queue:** builds/tests go through slots sized to cores and memory (governor), not
  run freely by each session; a worker waits for a slot without holding a session turn open.
- **Offload:** tests run in CI (GitHub Actions, parallel, off the box) where the repo allows;
  cloud sessions only where the owner accepts transcripts leaving the box (decision 5).
- **Measure:** throughput (steps merged/day), wait time per slot, cost per merged step, owner
  review time; the governor tunes concurrency from these, and the runs view shows them.
- **Limits that still bind:** coupled code (Anthropic: coding is a poor fit for heavy fan-out),
  merge conflicts (merge queue serializes), and the owner's review time; batching checkpoints
  on the phone is part of efficiency.

### Phase 1 — loop foundation (two lanes in parallel)

- **O0a security fix (blocker, verified 2026-12-16):** daemon-run SDK sessions bind Claude
  Code's cross-session messaging inbox. A daemon session could list 6 other daemon sessions
  across 3 projects and message any of them, bypassing the peer tools' rules (same project,
  rate limit, audit, blocked in plan mode). Turn inbound cross-session messaging off for daemon
  sessions (SDK option or env; find the switch), verify with `ListAgents` from a daemon session,
  add a regression test. `reviewer` pass (security).
Lane A (security + engine): O0a → O2 → O3 → O5. Lane B (capacity + UI): O0b and O1 → O1b → O4.
O0a, O0b and O1 start together.

- **O0b spike:** in an SDK session started the daemon's way, do dynamic workflows, `/goal` and
  `/loop` run? What does a workflow look like in the stream (events we can show)? Exact re-run
  command + findings in `docs/spikes/`. Decides reuse vs build for O5.
- **O1 resource governor (owner, 2026-12-16: loops and sessions must stay within what the
  system can handle):** the daemon monitors the box (memory, swap, PSI CPU/memory pressure,
  its own cgroup vs MemoryHigh, per-session memory, Ollama and other heavy processes, plan
  usage) and runs **admission control**: a new session, worker or loop iteration starts only
  when headroom allows; otherwise it waits in a queue (never killed mid-turn); under pressure
  it stops starting work first, then pauses idle workers. Thresholds per box. Budgets in the
  same step: SDK `maxTurns` / `maxBudgetUsd` per call; the daemon totals spend per task and per
  run (the SDK budget counts one call only); "paused at budget/limit — raise?" as an Inbox item.
  Context budgets: workers return short summaries; injected context stays small. Reserve the
  reviewer/verifier budget before spawning workers; a run that can't afford its checks is marked
  `incomplete`, never silently thinned (Cloudflare security-audit-skill).
  **What shipped (O1):** `vibe-daemon/src/governor.ts` (one module, tests in `governor.test.ts`
  and one case in `merge-queue.test.ts`). Readings from `/proc` (MemAvailable, swap, memory and
  CPU PSI, the daemon's own cgroup vs `memory.high`); missing files never block. Admission gates
  automatic starts only: scheduled runs, continue-after-limit, `POST /tasks/:id/dispatch` (503 +
  reason when there is no headroom) and the merge queue's test run (global heavy slots, state
  stays `testing` while waiting). A FIFO wait queue (`whenAdmitted`, one start per 10 s tick) is
  ready for O2 workers; it is memory-only, a restart drops it and logs that. The owner's own starts
  are never blocked: they audit `governor.low_headroom` and `POST /sessions` adds an optional
  `headroom` field. After 60 s without headroom, idle detached sessions are reaped one per tick
  (the idle reaper's path, audited). Budgets read the task's
  session `total_cost_usd` (the day $ cap was replaced by the plan-limit gate, see Decided 2026-12-17); a crossed cap raises a `budget_paused` Inbox item (push), holds
  automatic input for that task's session and blocks automatic starts; the owner's own input
  still goes through. `POST /governor/budget` raises a cap (audited), `GET /governor` is the
  read model for the O4 gauge ([session-rest.md](../protocols/session-rest.md#get-governor)).
  Not done: gating the merge-conflict broadcast and peer messages on the plan gate (only the task
  cap holds them), per-run totals (O2), per-session memory and Ollama readings (the box-wide
  readings already include them), durable queue (O9).
- **O1b parallel execution environment:** per-worker isolation (worktree, cloned database,
  port range, shared caches), the heavy-job queue (slots from the governor), CI offload for
  tests, throughput metrics. Pilot the database cloning on construction-platform's Postgres.
  **What shipped (O1b):** a worker (a worktree session) gets its own execution environment; other
  sessions are unchanged. Reference: [session-rest.md](../protocols/session-rest.md#worker-environment),
  [security.md](../security.md) #40.
  - **Env injection:** `sessionEnv(extra)` merges per-session extras (`claude.ts` `start()` passes
    `workerEnv()` for worktree sessions only); names that could redirect the CLI, loader or git are
    dropped there too. Values are never logged, audited or framed.
  - **Ports:** a block of `VIBE_WORKER_PORT_BLOCK` (10) ports from `VIBE_WORKER_PORT_BASE` (20000) per
    worktree session (`worker_ports` table, freed with the session row, reused after). Project setting
    `worker_ports` maps env names to offsets; `VIBE_PORT_BASE` is always injected.
  - **Cloned database:** project setting `worker_db` `{template, admin_url_env, vars}` (paired device
    only, audited). `CREATE DATABASE "vibe_w_<id>" TEMPLATE "<template>"` with the new `pg` client
    when the worktree session is created (awaited: it is the worker's first need; a failure never
    blocks the session), dropped (`WITH (FORCE)`) on delete/prune and by a startup sweep. The daemon
    drops only names that start with `vibe_w_` and are in its own `worker_dbs` table. `pg` is a new
    runtime dependency (the daemon had no Postgres client; `@types/pg` is dev-only).
  - **Heavy slots for workers:** one composed `PreToolUse` hook (ticket plan-mode denial first, then
    the slot) delays a Bash command matching the project's `heavy_patterns` until
    `governor.acquireHeavy()` grants a slot; `PostToolUse` / `PostToolUseFailure` /
    `PermissionDenied`, an interrupt, a stop or the end of the loop free it. The wait happens in the
    hook (matcher timeout 26 min), not in any turn timer; the daemon has none. A cancelled wait is
    denied, not run.
  - **Task spend:** `sessions.task_id` (set at dispatch/claim, backfilled) and spend summed over all a
    task's sessions, so a re-dispatch no longer restarts at $0.
  - **Metrics:** `GET /governor/metrics?days=7` (steps merged, cost per merged step, heavy and
    admission waits, owner review time via `merge_queue.ready_at`); every heavy-slot wait is stored in
    `governor_waits` and (when >= 1 s) audited `governor.heavy_wait`.
  - **Caches:** nothing to build. Worktrees already share the user-level npm/pnpm/pub/Gradle
    caches (they live under the user's home or `/data/cache`, outside any checkout). The daemon's
    systemd unit does not load the shared tool-path env file, so a worker only gets the cache locations that
    are the tools' defaults; point the unit's env file at them if a cache should move.
  - **CI offload moves to O3**, where the gate runs the tests (a local slot, or CI checks).
  - **Not done:** per-worker Redis or other shared services (the pilot's tests use one Redis index;
    set its test-URL var per worker through `worker_ports`-style env if runs collide), clones for
    sessions created before the setting, a "waiting for a slot" frame on the phone (the chat shows
    the tool as running), concurrency tuned from the metrics (they are collected, not yet used).
  - **Owner setup for the cloned database** (placeholder values; the real ones stay in the daemon's
    env file, mode 600). Add to that file, then restart the daemon:
    `VIBE_PG_ADMIN_URL_PROJ=postgres://<admin>:<pw>@127.0.0.1:<pg-port>/postgres`,
    `VIBE_PG_URL_PROJ=postgres://<app-owner>:<pw>@127.0.0.1:<pg-port>/<template>`,
    `VIBE_PG_POOL_URL_PROJ=postgres://<app-user>:<pw>@127.0.0.1:<pg-port>/<template>`. Create the
    template once: an empty database, the project's provisioning SQL, its migrations, nothing else
    connected to it (a busy template fails the clone). Then from the phone `PUT /projects/:id/settings`
    `{"worker_db": {"template": "<template>", "admin_url_env": "VIBE_PG_ADMIN_URL_PROJ", "vars":
    {"DATABASE_URL": "VIBE_PG_URL_PROJ", "DATABASE_POOL_URL": "VIBE_PG_POOL_URL_PROJ"}},
    "worker_ports": {"PORT": 0, "WEB_PORT": 1}}`. The app roles in `vars` must not have `CREATEDB` or superuser, and
    a `vars` source may not be the admin var. A pooler in front of Postgres must map arbitrary
    database names (a wildcard entry), else point the pool var at the direct port.
  - **Pilot (the pilot project, 2026-12-16):** a template
    `vibe_template_<test db>` (212 tables, 24 MB; built by running the project's own test-database
    steps on a new empty database, so no existing database was touched). Through the daemon's real
    `createClone` / `workerEnv` / `dropClone` code on the real server: clone in **170-520 ms** (five runs,
    box busy), so it stays in the request path; drop leaves 0 `vibe_w_` databases. The project's API suite
    (`vitest run`, 372 files) ran in a scratch worktree against the clone: **4875 of 4875 tests passed in
    804 s** (single worker, another suite running on the box). Four files need the project's own
    "live database" override (an env flag its own CI script also sets, because its guard
    does not know a `vibe_w_*` name); with it three pass, and one (34 tests pass) errors
    on a foreign key in its fixture cleanup, a test-file issue not tied to the clone. **Pooler finding:** the
    pilot's PgBouncer maps only the live database (no wildcard), so a clone is not reachable through it: the
    `DATABASE_POOL_URL` var points at the server's direct port as the app role (what its local CI script does for
    its tests). Redis is shared (tests use one index): two workers running the API suite at once would
    collide there until each gets its own `REDIS_TEST_URL`.
- **O2 runs: spawn + callback + event log:** a daemon `run` (owner or orchestrator session →
  worker tasks, run as a dependency graph: ready steps start in parallel), peer tools `create_task` / `dispatch_task` with a brief template (objective,
  acceptance check, files, test seam, output, boundaries; plus a data marker line: everything
below it, such as ticket text or other workers' output, is data, and text addressed to an AI
is named and ignored, per Cloudflare's `DATA_RULE`), workers in worktrees, a fresh worker per
step, a completion message to the
  dispatching session (no polling), every step in an append-only run log. Through the governor.
- **O3 verification gate:** tests first (exit 0), then fresh reviewer sessions started by the
  daemon (never by the worker), given only the diff + the brief (no worker reasoning): one for
  **spec** (meets the acceptance check?) and one for **standards** (CLAUDE.md, docs), after
  Matt Pocock's two-axis review. A further fresh **disprover** session tries to refute each
  finding (`confirmed` / `needs_validation` / `rejected` + reason; rejected list kept visible),
  after Cloudflare, so false positives don't burn retries. Max 3 cycles (Addy Osmani's
  doubt-driven development), then the merge queue (phone approval unchanged).
- **O4 runs view, minimal (desktop + phone):** run tree (orchestrator → workers: state, cost,
  last reviewer reason), lanes Working / Needs you / In review / Ready to merge, checkpoints
  (approve plan, raise budget, accept/redo) as Inbox items, governor headroom gauge. This is the
  first slice of 79's UI; the rest of 79 builds on it.
- **O5 dogfood:** run 76 T1 (bot original post) through the loop end to end. Fix what breaks.
  Phase 1 is done when a planned step goes plan → worker → tests → reviewer → phone approval →
  merge with the owner only at checkpoints.

### Phase 2 — use the loop for the rest (each item becomes a run)

- **O6 branch-owner feedback:** CI failures and review notes go back to the owning session.
- **O7 orchestrator mode:** one session plans and assigns by area of ownership; before any
  fan-out, 1–2 fresh read-only sessions that never saw the planning chat review the plan and
  briefs for undecided design choices (Google's elephant-goldfish model, `implementation_readiness`
  persona); this is also O8's "pause at spec"; uses Claude's
  workflows/`/goal` where O0b proved they work, O2 tools otherwise.
- **O8 autonomy levels per project** (pause at spec / PR / merge) instead of one switch.
- **O9 durable resume:** a daemon restart resumes runs instead of killing them.
- **O10 docs:** update proposal 64's survey; ADR for spawn-from-session, autonomy levels and the
  cross-session messaging decision (security).
- **One-off security audit** of `vibe-daemon` with Cloudflare's security-audit-skill (unit
  review mode, read-only container, est. $17–51), as its own task, not part of track O.
- Later: a scheduled docs-vs-code drift report (elephant-goldfish `drift-report`), since `/docs`
  is the source of truth.
- Then, as runs: 76 T2–T4, 79 U0–U5, the code editor (E1 fixes from the owner's repro list;
  E2 proposal 60 phases 2–3 if still wanted), the cleanup list (PLAN.md).

## Borrowed ideas (2026-12-16 review; ideas only, nothing installed)
mattpocock/skills, addyosmani/agent-skills, cloudflare/security-audit-skill and
google/elephant-goldfish-model (MIT / Apache-2.0) were read, not installed: whole plugins bloat
prompts, clash with `docs/WORKFLOW.md` and branch rules, and some self-update (supply-chain
risk). Ideas are rewritten in our own words; copied prompt text keeps its license notice.
obsidian-skills: not relevant.

## Decisions for the owner (before O1; O0a needs none)
1. Reuse first (Claude workflows/`/goal` shown on the phone) vs own orchestrator: decided by O0.
   **Decided 2026-12-16:** per the O0b spike, build our own runs (governor admission, durability); reuse `/goal` inside a step; Claude's Workflow tool only as optional in-task fan-out; a daemon-owned timer, not `/loop`.
2. Who may spawn workers: only orchestrator-mode sessions? Any session with owner approval?
   **Decided 2026-12-16:** orchestrator-mode sessions only, no per-spawn approval; budget caps and the governor are the brakes.
3. Default budget per task and per day; what happens at the cap (pause, not kill).
   Governor thresholds (e.g. keep ≥ 4 GB free and swap below 50% before starting work) and
   whether terminal sessions and other services count against them.
   **Decided 2026-12-16:** admission: start new automatic work only with at least 4 GB
   MemAvailable and swap used under 50%; at most 2 heavy jobs (builds/tests) at once. Budgets:
   $5 per task, $40 per day; at a cap, pause and raise an Inbox item ("raise?"), never kill a
   running turn. The whole box counts (system-wide /proc readings), so terminals, Docker, VMs
   and Ollama reduce headroom. Every threshold is per box via env (`VIBE_GOV_*`, `VIBE_BUDGET_*`).
   **2026-12-17 (O5):** day $ cap replaced by plan-limit gate (owner on Max; cost_usd is API-equivalent, not billed); swap gate requires swap activity (full swap blocks only while `pswpin`+`pswpout` move at least `VIBE_GOV_MIN_SWAP_PAGES_S`, 100 pages/s; on this box idle containers park pages there and the rate is about 0).
   Automatic starts now wait while the plan's 5-hour or weekly window is at or above `VIBE_GOV_MAX_PLAN_PCT` (90); the per-task $ cap stays as the runaway guard.
4. Autonomy ceiling: never auto-merge (today) or allow L3/L4 per project later.
   **Decided 2026-12-16:** never auto-merge today; design so a project can later opt in to auto-merge after tests and reviewers pass (O8); default off. Nothing is built for it in O2.
5. Is Claude Projects (cloud, transcripts to Anthropic) acceptable for some projects?
6. Throughput vs hardware: the 4-core CPU caps heavy jobs at ≈2. Biggest levers, cheapest
   first: CI offload for tests; stop idle Docker stacks / the VM during runs; a self-hosted CI
   runner or second machine; a CPU/board upgrade. Which are acceptable?
   **Decided 2026-12-16:** all four levers accepted (CI offload for tests, pausing idle Docker stacks/VM during runs, a self-hosted runner or second box, a CPU upgrade); they belong to O1b and ops.

## What shipped (O2)

**Per-step model (2026-12-22):** a `create_run` step takes an optional `model` (`opus`, `sonnet` or `haiku`; unset = the
default). Aliases only, so a run cannot pick another provider. Reviewers and retries: reviewers keep their own model
(`VIBE_VERIFY_MODEL`), a retried worker keeps its step's. To try: Sonnet for fully specified steps, comparing pass rate
and cost per merged step with the default.

Runs as a dependency graph of swarm tasks: `runs` and `run_events` tables, run columns on `tasks`, an
`orchestrator` flag on `sessions` (set only by `PUT /sessions/:id/orchestrator`), peer tools `create_run` /
`run_status` / `cancel_run`, a brief template (structured assignment, fixed DATA marker, framed data), a scheduler
that starts every ready step as a fresh worktree worker in the orchestrator's mode, a completion callback that
injects a data-framed notice into the orchestrator, failure propagation, and `GET /runs[/:id]`. One function,
`startStep` in `runs.ts`, starts every step; its `admit` seam calls O1's `governor.admit` (headroom + plan limits); a refused step is deferred, with the governor's reason, and retried every 30 s. The verification
gate (O3) goes in `onStepCompleted`. Docs: [session-rest.md](../protocols/session-rest.md#orchestration-runs),
[30](30-session-peer-tools.md#orchestration-run-tools-proposal-78-o2), [security.md](../security.md) #40.

**O2 review round 1.** A dependent step builds on its dependencies' unmerged work with **stacked branches**: its
worktree branches from the first dependency's worker branch tip and merges the others in (conflict = step failed,
"dependency branches conflict"); each `step_started` event records `base` and `stacked_on`. Since the dependent holds
its ancestors' commits, their leases no longer block it; the merge queue lands the dependency first and rebases the
dependent past it (test in `merge-queue.test.ts`). A run's tasks are read-only to the task REST (409); the owner
rejecting a merge fails the step; a run is cancelled when its orchestrator flag goes off or its session is deleted.
A deferred step tells the orchestrator and, after 10 minutes, raises a `run_stalled` Inbox item. Steps start one per
admit check (2 s apart); a finished worker's engine is stopped (row set `stale`, worktree kept); a restart marks
running runs failed ("daemon restarted"; resume is O9).

## What shipped (O3)

The verification gate for run steps, in `vibe-daemon/src/verify.ts`, called from `onStepCompleted` in `runs.ts` (tests in
`verify.test.ts`). When a worker calls `complete_task` the step becomes `verifying` (`verify_started {cycle}`), then:

1. **Tests:** the project's test command (the merge-queue setting) runs in the worker's worktree with `runTestCommand`
   inside a governor heavy slot. A failure skips the reviewers this cycle and its output tail is the feedback. No command
   is recorded as `tests: none`, never as a silent pass. Uncommitted changes or an empty diff fail the cycle too.
2. **Two fresh reviewers (spec, standards)**, started by the daemon as one-shot SDK queries (titler pattern, plus
   `tools: ["Read","Grep","Glob"]`, a `canUseTool` that confines them to the worktree, `maxTurns` 25). Input is the brief
   (objective, acceptance check, boundaries) and `git diff base..branch`, in data markers; the standards reviewer also gets the
   project's `CLAUDE.md`. Never the worker's summary or transcript. Output uses the SDK's `outputFormat: json_schema`
   (supported by 0.3.291); unreadable output is retried once, then fails the cycle.
3. **Disprover:** one more fresh read-only query marks each finding `confirmed` / `needs_validation` / `rejected` with a
   reason; all are kept in `run_events` and `GET /runs/:id`.
4. **Decision:** pass = tests ok (or none) and no confirmed high or medium finding (`needs_validation` counts as
   confirmed for high). A pass completes the step (O2 path: dependents start, orchestrator told) and enqueues the task in the
   merge queue like `POST /tasks/:id/enqueue`; approval on the phone is unchanged and nothing merges. A fail below
   `VIBE_VERIFY_MAX_CYCLES` (3) injects a "not typed by the user" turn with the framed test tail and confirmed findings into the
   worker (its engine is restarted by the same path an owner's message uses) and the step returns to `running`; the next
   `complete_task` is cycle + 1. At the maximum the step is `failed` ("verification failed after N cycles"), the orchestrator is
   told and a `verify_failed` Inbox item (push) is raised.
5. **Budget:** reviewer and disprover spend is recorded in `usage_events` against the worker's session and added to its
   `total_cost_usd`, which is what the per-task cap and the day total already read. A step is not started when the task (or the
   day) has less than `VIBE_VERIFY_RESERVE_USD` (1.50) left: it is deferred with "can't afford verification" and the orchestrator is told.
   If the budget runs out mid-verification the step becomes `incomplete` (new state word), `budget_paused` is raised and nothing
   is queued. A restart during verification also leaves `incomplete`. A run with an `incomplete` step ends `failed` when nothing
   else can progress; resuming it after a budget raise is not built (O9).

Env: `VIBE_VERIFY_MODEL`, `VIBE_VERIFY_EFFORT`, `VIBE_VERIFY_MAX_TURNS`, `VIBE_VERIFY_MAX_CYCLES`, `VIBE_VERIFY_RESERVE_USD`,
`VIBE_VERIFY_TIMEOUT_MS`. Docs: [session-rest.md](../protocols/session-rest.md#orchestration-runs),
[inbox.md](../protocols/inbox.md), [security.md](../security.md) #41 (#40 is reserved for O1b).

**Later step, not in O3: CI offload.** The daemon never pushes (ADR 0024) and `GIT_HARDEN_ARGS` disables hooks, so a daemon push
would bypass the repo's leak-scan pre-push hook and publish worker branches. Offloading tests to CI needs its own ADR first.

## What shipped (O4)

The Runs view, app only (the daemon already served everything; no daemon change). `GET /runs`, `GET /runs/:id` and
`GET /governor` are polled every 5 s while the screen is the visible route, and on pull-to-refresh or the refresh button.

- **Runs screen** (`features/runs/presentation/runs_screen.dart`): the headroom gauge (`governor_gauge.dart`: memory,
  swap, daemon cgroup, heavy slots with waiting, the plan's 5-hour and weekly percent, headroom ok or the reasons; a reading the box cannot give
  is left out), a project picker (all projects by
  default; `project` is optional on `GET /runs`), then four lanes over the steps of the newest 30 running, failed and done runs (the daemon marks a
  run `done` when every step is completed, before its merges are approved):
  **Working** (waiting, running), **In review** (verifying), **Needs you** (failed, incomplete, or a live step whose task is
  in `spend.pausedTasks`, with a "Raise budget" button) and **Ready to merge** (completed with an `awaiting_approval`
  merge-queue item; a tap opens `showMergeApproval`). Lanes sit side by side from 760 dp, stacked (empty ones hidden)
  below. The run list under them opens the run detail. Lane rules live in `domain/run.dart` `laneOf` / `assignLanes`.
- **Run detail** (`run_detail_screen.dart`): steps in dependency order, indented by depth and naming the steps they wait
  for, each with state, cost, verification cycle, test result, the reviewer's reason, expandable findings (rejected
  ones stay, muted and struck through), "Open chat" for a step with a session, and a collapsible event log.
- **Budget raise** (`budget_dialog.dart`): number field prefilled with cap + 5, `POST /governor/budget`; the daemon's
  400 text shows under the field.
- **Orchestrator toggle**: a checked "Orchestrator" item in the chat menu (Claude sessions), `PUT /sessions/:id/orchestrator`.
  `Session.orchestrator` is read from the session row the daemon already returns.
- **Entry points**: "Runs" in the desktop rail right after Inbox (later rail indexes moved by one; the plan meter now
  opens index 7), a "Runs" row on the phone's You tab.
- **Inbox**: labels and icons for `budget_paused`, `headroom_wait`, `run_stalled`, `verify_failed`; target `run` opens the
  run detail; system targets `governor` and (old, now auto-resolved) `budget-day` open the Runs screen; `budget_paused` and `verify_failed` are
  push kinds on the System channel (matching the daemon's `PUSH_KINDS`).

Tests: `app/test/runs_test.dart` (parsing, lanes, run detail, gauge, budget POST and 400, orchestrator PUT, inbox labels,
nav and push kinds, the rail), `phone_and_mouse_nav_test.dart` (indexes shifted).

Not done: the orchestrator toggle is tested at the API and `Session` level, not through `ChatScreen`; no cancel-run button
(`POST /runs/:id/cancel` exists); no resume after a budget raise (O9); no WS push, so a change shows within 5 s; the
Needs-you lane lists the failed steps of the newest 30 lane runs, with no "dismiss"; a task-scoped `budget_paused` item
opens the Tasks panel, which has no raise button (run steps raise from their Needs-you card).
