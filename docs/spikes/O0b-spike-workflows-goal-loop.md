# O0b spike — Claude workflows, `/goal` and `/loop` in daemon-style SDK sessions

**Question (proposal 78, O0b):** in an Agent SDK session started the way `claude.ts` `start()` does
it, do Claude Code's dynamic workflows (`Workflow` tool), `/goal` and `/loop` work? What do they
look like in the stream, and can O5 reuse them instead of building our own runs (O2)?

**Script:** `vibe-daemon/spikes/spike-o0b.mjs` (runs one prompt, logs every stream message as
JSONL) and `spike-o0b-view.mjs` (drops the noisy rows). SDK 0.3.291, real Claude, Haiku, effort
low, empty scratch git repo as cwd. Run 2026-12-16. All runs together cost about **$0.45**.

The query uses the daemon's options: streaming-input prompt (async iterable of user messages),
`includePartialMessages`, `permissionMode: default`, `enableFileCheckpointing`, an auto-allow
`canUseTool` that logs every request, environment inherited. It omits what is irrelevant here
(rules `append`, MCP peers, hooks, `resume`).

## Re-run

```
source ~/.nvm/nvm.sh && nvm use 20
mkdir -p /tmp/o0b-scratch && git -C /tmp/o0b-scratch init -q && git -C /tmp/o0b-scratch commit -q --allow-empty -m init
cd vibe-daemon

# workflow (agents may use tools; add --hold to keep the input open after the first result)
node spikes/spike-o0b.mjs --model haiku --effort low --timeout 120 --out /tmp/o0b-wf.jsonl \
  --prompt "Use a workflow (the Workflow tool) with two parallel agents. Agent A must write a.txt containing 'alpha' with the Write tool. Agent B must run 'echo beta > b.txt'. No review steps."

# /goal (the evaluator rejects after turn 1, so the loop is visible)
node spikes/spike-o0b.mjs --model haiku --effort low --timeout 60 --out /tmp/o0b-goal.jsonl \
  --prompt "/goal the files 1.txt and 2.txt both exist in the current directory. Create exactly ONE file per turn, then end your turn with a short text reply."

# /loop with an interval: needs --hold, or the session ends after the first result
node spikes/spike-o0b.mjs --model haiku --effort low --timeout 170 --hold --out /tmp/o0b-loop.jsonl \
  --prompt "/loop 1m reply with the single word hi"

# /loop self-paced (model picks the delay; first wakeup came ~2 minutes in)
node spikes/spike-o0b.mjs --model haiku --effort low --timeout 170 --hold --out /tmp/o0b-loop-self.jsonl \
  --prompt "/loop check whether the file loopdone.txt exists in the current directory; if it does not, say waiting"

# read a log; --interrupt SECONDS and --abort SECONDS test stopping
node spikes/spike-o0b-view.mjs /tmp/o0b-wf.jsonl
```

## Findings

### Session surface

The `system/init` message lists `Workflow`, `CronCreate`/`CronDelete`/`CronList`, `ScheduleWakeup`,
`Monitor`, `Task`, `SendMessage`, `RemoteTrigger`, `ToolSearch` among `tools`, and `goal`, `loop`,
`schedule`, `workflow-authoring`, `workflow-launch-exec` among `slash_commands` (also from
`supportedCommands()` at ~0.8 s, before the first message). The session also loads the user's
own plugins, skills and SessionStart hooks (setting sources are inherited), so the list differs
per box.

### 1. Dynamic workflows (`Workflow` tool): yes

- **Available and runs.** No special setting. Asking "use a workflow (the Workflow tool) with two
  parallel agents ..." made the model write a small JS script (`export const meta = {...}`,
  `await parallel([() => agent('...', {label})])`) and call `Workflow({script})`. Without the
  opt-in wording the model did not pick it (not tested in depth; the docs say it asks first).
- **It is a background task.** The tool returns at once ("Workflow launched in background. Task ID
  ...") and the model's turn ends with a `result` while the workflow is still running (t=7.2 s,
  `cost 0.023`). When the workflow finishes, the harness starts **a second turn by itself**
  (second `system/init`, a new assistant message summarising the answers, a second `result`)
  without any user message from us. That worked even though the script had already closed its
  input iterable, so a background task keeps the query alive until it ends.
- **`canUseTool`:** asked once for `Workflow` (input = the script) and then **for each tool an
  inner agent uses** (`Bash`, `Write`), with `agentID` set in the options. Inner agents are not
  silent, so Ask-mode approvals work and can be attributed to an agent.
- **Stream shape** (the run with two tool-using agents, 118 messages, 0 with `parent_tool_use_id`):

```
assistant   tool_use Workflow {script}                       t=5.4
canUseTool  Workflow                                         t=5.4
system/background_tasks_changed  tasks:[{task_id, task_type:"local_workflow", description}]
system/task_started   {task_id, tool_use_id, task_type:"local_workflow", workflow_name, prompt:<script>}
user        tool_result "Workflow launched in background. Task ID ... Transcript dir ... Script file ..."
system/task_progress  {task_id, tool_use_id, description:<agent label>, usage:{total_tokens, tool_uses, duration_ms},
                       last_tool_name, summary:<workflow description>,
                       workflow_progress:[{type:"workflow_agent", index, label, agentId, model,
                         state:"start"|"done", startedAt, queuedAt, attempt, promptPreview, tokens, toolCalls...}]}
canUseTool  Bash {..} agentID=a8bc...     (inner agent)
result      success   "Workflow running in parallel..."      (turn 1 ends, workflow still running)
system/task_progress ...                  (about 10 in total, usage grows)
system/background_tasks_changed tasks:[]
system/task_updated   {task_id, patch:{status:"completed", end_time}}
system/task_notification {task_id, tool_use_id, status:"completed", output_file, summary, usage}
system/init ... assistant text ... result success            (turn 2, started by the harness)
```

- **Task progress per agent.** Each `task_progress` carries the full `workflow_progress` array
  (one entry per agent: label, state, model, tokens, tool calls). That is a ready-made data
  source for a run tree row per workflow with a child per agent. Sub-agent text and tool calls
  were **not** streamed to us as assistant/user messages (no `parent_tool_use_id` rows); only the
  `canUseTool` request and the progress rows show what an agent does. A transcript directory is
  named in the tool result for anyone who needs the detail.
- **Cost.** Two trivial agents: about $0.05 total for the session (Haiku), about 11.5 k tokens per
  agent (most of it the Claude Code system prompt). A real workflow multiplies this per agent.
- **Stopping.** `query.interrupt()` while a workflow runs **killed the workflow and the Bash
  background task its agent had started** (`task_updated` status `killed`, `task_notification`
  status `stopped`). So the daemon's existing `interrupt()` would cancel a running workflow.

### 2. `/goal <condition>`: yes

- In `slash_commands`; sent as a plain user message it runs (no special API, same as M13).
  The assistant echoes "Goal set: ..." at once and works toward it.
- **The evaluator shows up as a synthetic user message** when a turn ends without the condition
  being met: `type:"user"`, `synthetic: true`, `parent_tool_use_id: null`, text
  `Stop hook feedback:\n[<condition>]: <evaluator's reason ...>`. The model then continues
  (another turn with no input from us). No dedicated system subtype exists.
- **Ending.** When the condition holds the model says so and the stream ends with the normal
  `result`. There is no "goal achieved" event: the only signal is that no more `Stop hook
  feedback` arrives. The evaluator call adds about 1 to 1.5 s between the last text and
  `result`. A three-file goal took 6 turns and $0.044 on Haiku. All turns of one goal sit under
  **one `result`** (one `num_turns` count), not one per iteration.
- `canUseTool` is asked for the tools the model uses as usual; nothing for the goal itself.

### 3. `/loop` (and `/schedule`)

- **`/loop` works**, and it is built on tools: it parses the interval, loads `CronCreate` via
  `ToolSearch`, creates `Scheduled recurring job <id> (Every minute). Session-only (not written
  to disk, dies when Claude exits). Auto-expires after 7 days.` Neither `ToolSearch` nor
  `CronCreate` called `canUseTool`. The first iteration runs right away in that same turn.
- **Per iteration** (interval form, three fires seen at 30 s, 91 s, 151 s, about 60 s apart):

```
system/command_lifecycle {command_uuid, state:"started"}
assistant  text "hi"                       (no user message is shown for the fired prompt)
result     success  turns:1  cost:+0.003
system/command_lifecycle {command_uuid, state:"completed"}
```

  The `command_lifecycle` pair brackets each fire, which is also the best marker for "this turn
  was started by the scheduler, not by the user". A fire costs about $0.003 on Haiku with a
  small prompt.
- **What keeps it firing:** the session being alive. With `--hold` (input iterable open after the
  first `result`) it fired on schedule for as long as we watched. Without it (the script closed
  the input after the first result) the **query ended immediately and no iteration ever ran**.
  Unlike a background workflow, a cron job does not keep the query alive. In the daemon the input
  queue stays open for the life of the session, so that is the normal case.
- **`interrupt()` while idle does not cancel the loop**: the next fire still came 60 s later.
  Stopping a loop needs the model to call `CronDelete` (ask it, or `/loop` stop wording), or
  ending the query (`abort`).
- **Self-paced** (`/loop <prompt>` with no interval): the model does the work, then calls
  `ScheduleWakeup {delaySeconds, reason, prompt}`; the result says "Next wakeup scheduled for
  HH:MM:SS (in 106s)" for a requested 60 s (the harness adds its own delay). The wakeup fired
  at about 124 s, with the same `command_lifecycle` + `result` pattern, and the model re-armed.
  The `ScheduleWakeup` `tool_use` input carries the reason and next delay, which the phone could
  show as "next check in ...".
- **`/schedule`:** listed (a skill for remote/cloud routines through `RemoteTrigger`). **Not run**:
  it creates cloud routines on the account, a side effect outside this spike's sandbox. The loop
  output itself says "For durable cloud-based loops, use /schedule".

### 4. Blockers and surprises

- **No TTY, no flag needed.** All three worked headless with default settings.
- **Cost floor.** A trivial "reply ok" turn costs about $0.04 on Haiku (a large cached system
  prompt plus all the loaded plugin and skill descriptions). Per-agent and per-iteration costs
  are dominated by that, so loops and workflows need the O1 budget guard, not a hope that small
  prompts are cheap.
- **Background work is tied to the query process.** Workflows and cron jobs die with it
  (`abort`, daemon restart; the cron job is explicitly "session-only"). A daemon restart loses
  them, which matters for O9 (durable resume).
- **The turn that "finishes" is not the work.** For a workflow the first `result` arrives while
  agents still run; a status such as `running -> idle` derived from `result` alone would be wrong
  until `task_notification` (or `background_tasks_changed` with an empty list).
- **Scheduler-started turns have no user message.** A chat view that anchors turns on user
  messages will show assistant output with no prompt; `command_lifecycle` and `synthetic: true`
  are the discriminators.
- **Inherited user settings.** Plugin skills and SessionStart hooks of whoever runs the daemon
  appear in `init` and in the stream (`hook_started`/`hook_response`); a workflow's inner
  agents also load them (about 11.5 k tokens each).

## Verdict for O5

- **Reuse Claude's `/goal` for "work until this check passes"**: it needs no code, the
  evaluator feedback is a recognisable `synthetic` user message, and ending is just `result`.
  Weak points: no explicit success event, no budget or turn cap in our control other than
  `maxTurns`/`maxBudgetUsd` on the call, evaluator reasoning is unstructured text. Use it for
  single-session "keep going until X" steps, not as the run's source of truth.
- **Reuse `Workflow` only as an optional fan-out inside one task**, not as the run engine. It works
  and its progress is rich, but: the orchestrating script is written by the model each time,
  inner agents are invisible apart from progress rows, `interrupt()` kills the whole thing, the
  work dies with the process, and our resource governor (O1) cannot admit or queue individual
  agents (all start at once inside the CLI).
- **Build our own runs in O2 for the orchestration graph**: durable state (O9), admission control
  per worker (O1), per-agent spend totals, review gates and a stable record to draw. These cannot
  be had from session-only, process-bound features.
- **`/loop` is not a substitute for run scheduling**: session-only, dies with the process, expires
  after 7 days, and only fires while the session is idle and alive. Re-use the idea (a timer that
  starts a turn) with a daemon-owned timer that calls `pushUser`, so it survives restarts and goes
  through admission control. `ScheduleWakeup`'s "model picks the next delay" pattern is worth
  copying as a tool in O2.
- **Events O4's run tree can use** (all arrive on the existing query stream, so `claude.ts`
  `handle` can forward them as frames):
  - `system/task_started` (`task_type`, `workflow_name`, `description`, `tool_use_id`) opens a node.
  - `system/task_progress.workflow_progress[]` gives the children: label, state, model, tokens,
    tool calls per agent.
  - `system/task_updated` (`patch.status`) and `system/task_notification` (`status`, `summary`,
    `usage`) close it; `background_tasks_changed` is the live list of running tasks.
  - `system/command_lifecycle` marks scheduler-started turns (loop fires).
  - `user` with `synthetic: true` and `Stop hook feedback:` marks a goal-evaluator rejection.
  - `canUseTool` options `agentID` attributes approvals to an inner agent.

## Gotchas

- Pass `--hold` for anything that must wake itself (`/loop`); a one-shot script that closes the
  input after `result` ends the cron session.
- Workflow wording: ask explicitly for "a workflow (the Workflow tool)"; the model then writes the
  script itself, which can vary between runs.
- Stream logs hold plugin hook output and local paths; keep `/tmp/o0b-*.jsonl` out of the repo.
- Cleanup: `interrupt()` killed the workflow and its inner Bash task (shown by `task_updated`
  `killed`). `abort` ending the process was assumed, not checked for leftover processes, and not
  verified under a real daemon restart.
- Not covered: `/schedule` (side effects), a workflow started without the opt-in wording, long
  workflows (retry, pause/resume), `/goal` with `maxTurns` reached, loops across `resume`.
