# 80 — Governor: real memory signal and per-session usage

**Status:** accepted 2026-12-17 (owner: "do recommended"; open questions below take the
recommended answers). Follows [78](78-orchestration-graph-and-loop.md) O1 (resource governor, shipped).
Does not reopen [30](30-session-peer-tools.md)'s decision: sessions still get no cross-project reach.

## Why

On 2026-12-17 a one-step run (76 T1) sat at "waiting for capacity" while the box had room:
- **Cgroup gate counted page cache.** The daemon cgroup read 11.5 of 11.8 GiB `memory.high` (98%,
  gate 90%), but `memory.stat` was anon 4.2 GiB, file 4.6 GiB, kernel 0.8 GiB. Page cache fills to
  `memory.high` by design (`memory.events high` = 290003), so the gate is close to always on.
- **Swap gate never clears.** Box swap 51% used (gate 50%) with memory PSI 0 and MemAvailable
  15.9 GB. Pages stay in swap until touched; 93% of that swap belonged to other cgroups.
- **Leftover processes are invisible.** An orphaned vitest worker from another project (runner
  died, reparented to `systemd --user`) spun at 124% CPU and 1.8 GB for ~4 h inside the daemon
  cgroup. No session, view or Inbox item showed it; the owner found it by asking.

## What exists (prior art, checked 2026-12-17)

- **Memory accounting that excludes reclaimable cache is standard.** Kubernetes eviction:
  working set = usage − `inactive_file`
  ([node-pressure eviction](https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/));
  Docker stats on cgroup v2: usage − `inactive_file`
  ([docker stats](https://docs.docker.com/reference/cli/docker/container/stats/)); critique that
  `active_file` is also easily reclaimed
  ([ardentperf](https://ardentperf.com/2026/08/18/why-postgres-breaks-kubernetes-container_memory_working_set_bytes-metric/)).
  Kernel: over `memory.high` the cgroup is reclaimed and throttled, never OOM-killed; `file`
  includes shmem/tmpfs, which is not reclaimable without swap
  ([cgroup-v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)).
- **Nobody gates on swap at 50%.** systemd-oomd SwapUsedLimit 90%
  ([oomd.conf](https://www.freedesktop.org/software/systemd/man/latest/oomd.conf.html)); Facebook
  oomd desktop rule: swap free < 10%, memory pressure > 60 for 30 s
  ([desktop.json](https://github.com/facebookincubator/oomd/blob/main/src/oomd/etc/desktop.json));
  earlyoom: memory and swap both < 10% ([README](https://github.com/rfjakob/earlyoom)). PSI over raw
  swap stats ([Chris Down](https://chrisdown.name/2018/01/02/in-defence-of-swap.html)).
- **Orphans are found by an env tag, not the process tree.** GitHub Actions runner kills processes
  carrying `RUNNER_TRACKING_ID` (secondary source:
  [meziantou](https://www.meziantou.net/how-to-keep-processes-running-after-a-github-action-job-ends.htm));
  Jenkins ProcessTreeKiller uses `BUILD_ID`/`JENKINS_NODE_COOKIE`
  ([jenkins.io](https://www.jenkins.io/doc/book/managing/spawning-processes/)).
  Claude Code already sets `CLAUDE_CODE_SESSION_ID` and `CLAUDE_PID` on every child (verified on a
  live vitest process); the daemon stores the id as `sessions.claude_session_id`.
- **No library to adopt.** `pidusage`, `systeminformation`, `pidtree`, `ps-list` don't read
  `cgroup.procs` or environ; `systemd-cgtop` only splits per cgroup and all sessions share one.
  `external.ts` already parses `/proc/<pid>/stat`.

Verdict: both changes follow established practice; build, no new dependency.

## Design

### G1 — Memory signal (`governor.ts`, ~30 lines + tests)
- **Cgroup gate:** read `memory.stat`; `pinned = anon + shmem + kernel`; block when pinned ≥ 80% of
  `memory.high`. Keep `memory.current` in `GET /governor` for display only. (Incident: 45% → admit.)
- **PSI:** also read the daemon cgroup's own `memory.pressure`; block when system or cgroup
  "some avg10" ≥ the existing threshold. PSI reacts late, so it sits next to the pinned check, not
  instead of it.
- **Swap:** replace "≥ 50% used" with earlyoom's both-conditions backstop: block only when swap
  used ≥ `VIBE_GOV_MAX_SWAP_PCT` (default 90) **and** MemAvailable < `VIBE_GOV_SWAP_MIN_AVAIL_GB`
  (default 8). Swap used alone never blocks. Show the swap-in rate (`pswpin` delta from `/proc/vmstat`) in the view; don't gate on it.
- MemAvailable < 4 GB unchanged (already excludes reclaimable memory).
- Acceptance: tests with recorded `memory.stat` / `memory.pressure` / meminfo for the incident
  (admits) and a real-pressure case (blocks); `npm test && npm run typecheck`. Deploy = daemon restart.

### G2 — Usage and orphans (new module, ~100 lines, on the governor tick every 30 s)
- For each pid in the daemon's `cgroup.procs`: `/proc/<pid>/stat` (ppid, CPU ticks, start time,
  RSS) and from `/proc/<pid>/environ` **only** `CLAUDE_CODE_SESSION_ID` and `CLAUDE_PID` (never log
  or return anything else; show `comm`, not the cmdline). Map to session and project; unmatched =
  "daemon / unattributed".
- `GET /governor` gains `usage[]`: CPU% and RSS per session and per project, labelled approximate
  (shared pages double-count; page cache is not per process).
- **Orphan flag**, all of: parent not in `cgroup.procs`, not the daemon's main pid, age ≥ 1 h,
  average CPU over the last 10 min ≥ 50% of one core. The CPU rule filters deliberate daemons (adb,
  Gradle, Kotlin daemons were idle at the time). One Inbox item per pid (`orphan_process`: comm,
  project, session, CPU, RSS), resolved when it exits. **No auto-kill.**
- App: show `usage[]` and orphans where the governor view already is (79 decides placement).
- Acceptance: tests with a fake `/proc` (attributed, unattributed, idle daemon not flagged, spinning
  orphan flagged once and resolved on exit); security.md entry for the new read surface.

### Later, only if wanted
- "Kill leftovers when a session stops", keyed on `CLAUDE_CODE_SESSION_ID` (GitHub/Jenkins model).
- One cgroup per session for exact numbers and `cgroup.kill`: larger, must nest under a delegated
  slice so children keep the daemon's `MemoryHigh`/`MemoryMax`.

## Risks
- Looser gates admit more work: the pinned check and PSI must still stop a real squeeze; the
  incident and a recorded pressure case are both tested.
- environ holds secrets: read two keys only, never log, never return. New read surface over every
  project's processes → security.md entry and reviewer pass (risky-change rule).
- A process started with `env -i` loses the tag and shows as unattributed, not as an orphan of a
  session.

## Owner decisions (2026-12-17, recommended taken)
- Thresholds: pinned ≥ 80% of `memory.high`. Swap blocks only with both conditions (above); the
  box runs `VIBE_GOV_MAX_SWAP_PCT=85`, which keeps meaning the swap-used half of that rule.
  **Why (live data, 2026-12-17):** swap sat at 95% for hours with MemAvailable 17 GB and memory
  PSI ~0.4 (cold pages of idle services: mi-*, an emulator, flipstack, whisper); a swap-% gate
  alone blocked all work with the box idle. Owner: "go with recommended", "keep going".
- Orphans: Inbox item only, no push, no auto-kill.
- Spend caps: owner is on the subscription plan; the box runs `VIBE_BUDGET_DAY_USD=4000`,
  `VIBE_BUDGET_TASK_USD=500`. Those env vars leak into sessions and fail 3 daemon budget tests
  unless unset: G1 makes the governor tests ignore ambient `VIBE_BUDGET_*`/`VIBE_GOV_*`.
- Still open: `memory.swap.events` on the daemon cgroup shows `fail 7369089`; G1 reads
  `memory.swap.max` to settle it.
