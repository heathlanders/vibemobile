# 30 — Session-to-session tools (peer messaging)

Status: **shipped (daemon), verified against the real Agent SDK**; the app has no
new UI. Security surface: [security.md #21](../security.md).

## Problem

Several Claude sessions often run in one project (multi-chat grid, desktop
workspace tabs). They can't see each other, so the user relays by hand: copy an
answer from one chat, paste it into another.

## What shipped

An in-process MCP server, `vibe-peers`, given to every `ClaudeSession`
(`peer-tools.ts`; `claude.ts` passes it as `mcpServers`, and `session-ws.ts` sets
`session.peerRegistry` on creation). Three tools:

| Tool | Does |
|------|------|
| `list_sessions` | Other **running** chat sessions in the same project: id, title, model |
| `send_message {session_id, text}` | Pushes a user turn into that session. Returns at once |
| `read_messages {session_id, limit?}` | Last user/assistant messages (default 20, max 50, 2000 chars each). No tool or cost rows |

The model sees them as `mcp__vibe-peers__*`. Flow: list → send → (later) read the
reply. The target can reply the same way; the header tells it who to answer.

The target receives the text behind a provenance header (`[Message from another
VibeMobile session s_x "Title" — not typed by the user …]`), so it and anyone
reading its chat can tell it isn't the user's own typing. A message sent while the
target is mid-turn is picked up at its next tool boundary (proposal 26 spike).

## Swarm task tools (proposal 65)

The same `vibe-peers` server also carries the project's task list ([proposal 65](65-swarm-tasks-and-leases.md),
logic in `tasks.ts`; REST in [session-rest.md](../protocols/session-rest.md#swarm-tasks)):

| Tool | Does |
|------|------|
| `list_tasks` | The project's tasks: id, state, scope, deps, session; `READY` when deps are done and nothing overlapping is held |
| `claim_task {id}` | Binds a `ready` task to this session in one transaction (deps, overlap and `VIBE_SWARM_MAX` checked). Refused in plan mode and for sessions without a worktree. Audit `task.claim` |
| `complete_task {id, summary}` | Owning session only: task -> `review`, summary appended under `## Result`, `task_review` push. Audit `task.complete` |

While a task is `running` or `review`, other sessions in the project are denied `Write`/`Edit`/`MultiEdit`/
`NotebookEdit` on its scope (advisory; Bash and the native engine are not checked, security.md #35).

## Rules (enforced in the handlers, not only the gate)

- **Same project only.** Cross-project and unknown ids return the same error, so
  ids don't leak across projects.
- Never self. Target must be `kind=claude` and **live in the registry**. A peer
  message never spawns, resumes, or un-reaps a session, so it can't dodge the
  live-session cap. Open it in the app first.
- **Follows the sender's mode.** Ask: the sender's permission card (shows the
  text) needs a phone Allow. Auto: auto-allow, audited. Plan: `send_message` is
  refused. `list_sessions` and `read_messages` are read-only and work in every
  mode (in Ask they still raise the normal card).
- The target applies **its own** mode to whatever it then does. The peer path adds
  no privilege: a message can ask, not bypass the target's gate.
- Max 8000 chars per message; **12 sends per 10 minutes per sender** (a brake on
  runaway ping-pong; in-memory, resets on daemon restart).
- Every send is audited: `peer.send` `sender->target`, plus the gate's own
  `permission.allow` / `permission.auto_allow` row for the tool call.

## Orchestration run tools (proposal 78, O2)

Three more tools on the same server, for **orchestrator-mode sessions only** (a flag a paired device sets with
`PUT /sessions/:id/orchestrator`; without it they refuse). Rules and logic in `runs.ts`;
REST in [session-rest.md](../protocols/session-rest.md#orchestration-runs); [security.md](../security.md) #39.

| Tool | Does |
|------|------|
| `create_run {title, steps:[{key, title, brief, deps?, scope?}]}` | Validates the graph (acyclic, known keys, <= `VIBE_RUN_MAX_STEPS` = 20 steps, scopes normalised, unordered steps must not share files), writes the run and its tasks in one transaction and starts every ready step as a fresh worker session in its own worktree, in the orchestrator's mode. Refused in plan mode; 5 per 10 min per session. `brief` = `{objective, acceptance, files?, test_seam?, output?, boundaries?, data?}`; `data` goes to the worker below a fixed DATA marker line, framed as data |
| `run_status {run_id}` | One line per step: state, deps, session. Own runs only |
| `cancel_run {run_id}` | No further step starts; running workers are not killed |

No polling: when a worker calls `complete_task` the daemon starts the newly ready steps and sends the orchestrator a
turn headed "not typed by the user" with the step's state and the worker's summary as framed data (<= 8000 chars). A
worker that ends without completing marks its step `failed` (dependents never start); a worker paused by the usage
limit with continue-after-limit on keeps its step running.

## Verified

- `peer-tools.test.ts`: 8 unit tests (scope, plan refusal, rate limit, header,
  audit, read filtering).
- `spike-peers.ts` against the real SDK: the model discovered the tools, listed the
  sibling, sent the message, and it was delivered (~7s). Run `pnpm tsx
  spikes/spike-peers.ts` (auto) and `... ask` (the cards appear; nothing is delivered
  until approved; audit rows carry the approving device).

## Known limits / not done

- **Claude engine only.** Native-engine sessions can be *targets* (via `pushUser`)
  but have no peer tools of their own.
- A mirrored external CLI session (ADR 0012) isn't in the registry, so it can't be
  a target.
- Prompt injection is the real risk: text a session reads (a web page, a file) could
  instruct it to message a sibling. Mitigations: Ask mode, plan-mode refusal,
  rate limit, audit, header, target's own gate. Not a hard barrier in Auto mode.
- No app UI yet. A peer-origin turn shows as an ordinary user bubble with the
  header text; the tool call appears in the collapsed tool run (proposal 26).
- No ask-and-wait tool by design (deadlock-prone on mutual asks).
- Cross-project reach and a user-managed link list were deliberately left out.
