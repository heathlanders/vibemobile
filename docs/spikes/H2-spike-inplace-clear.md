# H2 spike — in-place `/clear` over the Agent SDK

**Question ([proposal 81](../proposals/81-handoff-rollover.md) H2):** can the daemon roll a live
session over in place by streaming `/clear` into it? Does a `conversation_reset` arrive, is the
next turn's context empty, and does a resume after the process exits land on the new conversation?

**Script:** kept outside the repo at `/data/cache/spike-81/spike-clear.mjs` (scratch git repo in
`/data/cache/spike-81/repo`, SDK resolved through a symlink to `vibe-daemon/node_modules`).
SDK **0.3.291** (Claude Code 2.1.291), model `claude-haiku-4-5-20251001`, `permissionMode:'default'`,
`settingSources: []`, streaming-input mode like the daemon. Run 2026-12-17, twice, same results;
about $0.02 per run. Phases:

- **A** — one live `query()`: "remember codeword PINEAPPLE-42" → stream `/clear` → "what codeword did I give you?"
- **B1** — new `query()` (new CLI process) with `resume: new_conversation_id`
- **B2** — new `query()` with `resume:` the `session_id` carried by messages after the reset
- **C** — new `query()` with `resume:` the original session id

## Re-run

```sh
mkdir -p /data/cache/spike-81/repo && cd /data/cache/spike-81/repo && git init -q && git commit -q --allow-empty -m init
ln -sfn <repo>/vibe-daemon/node_modules /data/cache/spike-81/node_modules
cd /data/cache/spike-81 && node spike-clear.mjs    # Node 20, CLI logged in
```

## Raw messages around `/clear` (run 2, ids kept: random UUIDs from a scratch dir)

```
SEND "/clear"
HOOK SessionEnd   {session_id:"015d4ed1…", reason:"clear"}
MSG  conversation_reset {session_id:"015d4ed1…", new_conversation_id:"777869d7…", uuid:"777869d7…",
                         trigger:"clear", user_message_uuid:"7ea72ccb…", timestamp:…}
HOOK SessionStart {session_id:"2d0d8e61…", source:"clear"}
MSG  system/init  {session_id:"2d0d8e61…", model:"claude-haiku-4-5-20251001"}
MSG  result       {subtype:"success", session_id:"2d0d8e61…", result:"", num_turns:0, total_cost_usd:0}
```

No `user` echo, no `local_command_output`, and `UserPromptSubmit` does **not** fire for `/clear`.
Turn 1 (before) and turn 3 (after) carried `session_id` `015d4ed1…` and `2d0d8e61…` respectively.

## Results

| # | Question | Result |
|---|----------|--------|
| 1 | Does `conversation_reset` arrive? | **Yes**, within ~0.4 s: `trigger:'clear'`, `new_conversation_id`, `user_message_uuid`. Its own `session_id` is still the **old** id. It is followed by a fresh `system/init` and an empty `result` (`num_turns:0`, cost 0), so the turn-end signal the daemon already waits on still arrives. |
| 2 | Is the next turn's context empty? | **Yes.** After `/clear` the model answered `NONE` to "what codeword did I give you?"; before it, the same process knew it. |
| 3 | Does resume by the new id land on the new conversation? | **Not by `new_conversation_id`.** B1 failed: `error_during_execution`, `"No conversation found with session ID: 777869d7…"` (and `query()` throws). The resumable id is the **`session_id` on the post-reset `system/init`** (`2d0d8e61…`, ≠ `new_conversation_id`; transcript file `2d0d8e61….jsonl`). B2 resumed by it in a new process and repeated the post-clear question verbatim, "NO" codeword — the new conversation. |
| 4 | What do SessionStart(`clear`) hooks see? | `options.hooks` registered at `query()` time survive the reset: `SessionEnd {reason:'clear', session_id:<old>}` then `SessionStart {source:'clear', session_id:<new resumable id>}` (plus `transcript_path`, `hook_event_name`). The SessionStart id matches the next `init`. |
| 5 | Old conversation | Still on disk and resumable (C answered `PINEAPPLE-42`). `/clear` abandons it, it does not delete it. |

## Consequences for H3

- The daemon already stores `claude_session_id` from every `system/init` (`claude.ts` `handle()`),
  so after an in-place `/clear` it would persist the right resumable id **without** change. Do
  **not** store `new_conversation_id` — it resumes nothing in this SDK version, although the
  `.d.ts` suggests mounting the transcript under it. Use `conversation_reset` only as the signal
  to write the "Handed off → path" notice and reset cached context/usage state.
- Send `/clear` only between turns (same rule as `/compact`); the empty `result` ends the
  "turn" — then send the resume prompt.
- The process, `canUseTool`, hooks, MCP servers, mode and worktree cwd stay as they were (same
  `query()`); hooks were observed to survive, the others were not exercised by tool calls here.
- Not tested: `rewind()`/file checkpoints across a reset, and a reset while a client is attached
  (history rows of the old conversation remain in the daemon DB; the app must show a boundary).

## Verdict

**Go for H3.** In-place `/clear` works over the streamed-input SDK: one `conversation_reset`
(`trigger:'clear'`), an empty context on the next turn, hooks intact, and a resume in a new
process lands on the new conversation — *provided the id is taken from the post-reset
`system/init`* (which the daemon already does), not from `new_conversation_id`, which fails with
"No conversation found". H3 must pin that in a test so an SDK upgrade that changes either id is
caught.
