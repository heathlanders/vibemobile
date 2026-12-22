# 82 — Drain: bring every session to a safe point before a daemon restart

**Status:** building (2026-12-22): the daemon part (`/drain`, refused automatic starts, safe-point turn) and the
app card on the System screen ("Restart safely") are built; the restart button is open pending an ADR. Idea 2026-12-17 (owner: "do recommended"). Pairs with [78](78-orchestration-graph-and-loop.md) O9
(durable resume) and security.md #38 (cross-session messaging off). Build step: PLAN.md "Next phase", O9a.

## Why

A daemon restart ends every live SDK chat session mid-turn. On 2026-12-16 a restart waited over an hour
behind two orchestrator sessions that never went quiet (thousands of messages an hour, subagents back to
back, one mid-rebase). The only way to ask them to stop was Claude Code's built-in cross-session messaging,
which O0a turns off for daemon sessions because it ignores the peer tools' rules (same project, rate limit,
audit, plan-mode block) and lets a prompt-injected session reach every other project. After the restart that
path is gone, so the owner needs the capability back as an owner-only daemon feature.

## Prior art (checked 2026-12-17)

Drain is a standard pattern: stop accepting new work, let in-flight work finish within a timeout, then stop
([Kubernetes node drain](https://kubernetes.io/docs/tasks/administer-cluster/safely-drain-node/), NVIDIA Dynamo
[graceful shutdown](https://docs.nvidia.com/dynamo/kubernetes/fault-tolerance/graceful-shutdown)). Agent tools ship it:
[AgentsRoom project pause](https://agentsroom.dev/features/pause-agents) (stop all agents after their current turn,
sticky across restarts), hyperhive (graceful agent drains with a shutdown + checkpoint prompt), Claude Code
[agent view](https://code.claude.com/docs/en/agent-view) (`claude stop`, `claude respawn --all`), Managed Agents
[pause an agent](https://platform.claude.com/docs/en/managed-agents/self-hosted/pause-an-agent). Nothing novel; we
build it because our daemon owns the sessions and the restart.

## Approach

- **`POST /drain`** (paired device only, audited) puts the daemon in drain mode: the governor admits no
  automatic starts (runs, schedules, continue-after-limit, dispatch, merge-queue tests); owner starts still go through, with a warning.
- Every **busy** SDK session gets one framed turn "not typed by the user": finish the current step, start no new
  subagents or steps, commit or stash, finish or abort a rebase, write a handoff if needed, then end the turn.
  Idle sessions get nothing. Terminal sessions are listed, not touched.
- **`GET /drain`**: per-session state (busy / safe / timed out) for the app; a drain banner with "Restart now" once
  every session is safe or the owner's timeout passes; **`DELETE /drain`** cancels and re-admits.
- Restart stays an explicit owner action (button calls a narrowly scoped restart; design that in an ADR, since the
  daemon restarting itself touches the service unit). Drain mode does not survive the restart.

## Risks / open

- The injected turn is the same channel as a prompt; it must be framed like O3's verifier feedback and never carry
  text from other sessions.
- Long tool calls (a test suite) can't be interrupted gracefully; the timeout decides.
- Self-restart from the API is new attack surface (owner token → restart): ADR + `reviewer` pass.
