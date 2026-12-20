# Protocol — vibe-discord ↔ daemon socket

Decision: [ADR 0034](../decisions/0034-vibe-discord-daemon-socket.md). Design:
[proposal 74](../proposals/74-discord-ticket-front-door.md), app side
[75](../proposals/75-project-management-and-notifications.md). Status: built (daemon side,
step B1), not yet run against Discord. Code: `vibe-daemon/src/discord-socket.ts`,
`tickets.ts`, `triage.ts`.

## Transport

- Unix stream socket `~/.config/vibe-daemon/discord/discord.sock`, mode 600, same Unix user as
  the daemon. Auth is filesystem access (as `hook.sock`). No token. The socket lives in its own
  directory (ADR 0034 names `~/.config/vibe-daemon/discord.sock`; the directory was added by
  the B3 review fixes) so the bot's sandbox can bind just that directory read-only: the daemon
  recreates the socket on every start, and a bind of the single file would keep pointing at the
  deleted one. Nothing else may be put in that directory. `VIBE_DISCORD_SOCKET` overrides it.
- **Framing: newline-delimited JSON (NDJSON)**, one object per line, UTF-8. Chosen over
  length-prefix because it matches the existing `hook.ts` style, is debuggable with `socat`,
  and all payloads are small. Attachment bytes do **not** go inline (see `attachment.put`).
- Max line 256 KB; longer closes the connection. Ticket text fields are capped (post 8000
  chars, title 120, summary 1000).
- Request: `{"id":"<client string>","op":"<name>", ...args}`. Response:
  `{"id":"<same>","ok":true, ...}` or `{"id":"...","ok":false,"error":"<code>"}`.
  Many requests may be in flight; match by `id`.
- Any `op` not in the table below returns `unknown_op`. Malformed JSON, a missing or invalid
  field, or an over-long field returns `bad_request`.
- IDs: Discord IDs are strings (snowflakes exceed JS safe integers) and must match
  `^\d{17,20}$`. Ticket number is an integer, per project. The request `id` is the envelope
  only; the outbox row id in `outbox.ack` is therefore sent as `row`.

## Roles

`owner`, `collaborator`, or `none`, stored in the daemon per server, keyed by Discord user
ID. Ops that take an `actor` are checked by the daemon against that table. A failure returns
`forbidden`; the bot should also hide buttons, but the daemon is the authority.

| Action | owner | collaborator |
|---|---|---|
| triage, ticket.create, event.append, search | yes | yes |
| ticket.state to `approved`/`rejected`/`needs_info`/`ready_for_review`/force-close/`close_built` | yes | no |
| ticket.state `confirmed` / `still_broken` | yes | yes |
| merge | yes | no |
| ticket.urgent (ask the owner for priority `urgent`) | no (sets priority in the app) | yes |

## Ticket states

Stored as snake_case: `proposed`, `in_review`, `needs_info`, `approved`, `rejected`,
`in_progress`, `ready_for_review`, `done_confirmed`, `done_unconfirmed`, `merged`. Terminal:
`rejected`, `done_confirmed`, `done_unconfirmed`, `merged`. `ticket.create` always starts at
`proposed`. `ticket.state` takes an operation value, not a state name:

| `state` value | From | To | Who |
|---|---|---|---|
| `in_review` | proposed, needs_info | in_review | owner |
| `needs_info` | proposed, in_review | needs_info | owner |
| `approved` | proposed, in_review, needs_info | approved | owner |
| `rejected` | proposed, in_review, needs_info | rejected | owner |
| `in_progress` | approved | in_progress | owner |
| `ready_for_review` | approved, in_progress | ready_for_review | owner |
| `confirmed` | ready_for_review | done_confirmed | owner or collaborator |
| `still_broken` | ready_for_review | in_progress (event `still_broken`) | owner or collaborator |
| `force_close` | any non-terminal | done_unconfirmed (event `force_close`) | owner |
| `close_built` | approved, in_progress, ready_for_review | done_confirmed (event `close_built`) | owner; only while `built_at` is set, else `not_built` (proposal 85) |

Anything else is `bad_transition` (or `forbidden` when the role may not do it at all).
Every state change and a merge clear `built_at` and `built_note` (the `resolve_ticket` flag). The
daemon also closes a ticket itself: `ready_for_review` untouched for 3 days becomes
`done_unconfirmed` (event `auto_close`, actor `system`), checked hourly, and pushed on the
stream as `ticket.state`. `merge` sets `merged` + `merged_into`. Every change writes a
`state` ticket event with the actor; the table lives in `tickets.ts` `planTransition`, which
the app's routes reuse (actor `owner-app`).

## Ops

| op | Request fields | Response fields |
|---|---|---|
| `server.lookup` | `guild` | `project` (`{id,name}`) or `unknown:true` |
| `member.role` | `guild`, `user` | `role` |
| `triage` | `guild`, `text`, `author` | `verdict` (`new` / `matches` / `done`), `ref` (#N or null), `type` (`bug`/`feature`/`update`), `title`, `summary`, `missing[]`; or `ok:false,error:"triage_unavailable"` |
| `ticket.create` | `guild`, `author`, `type`, `title`, `summary`, `text`, `origin_msg`, `links?` (`related`/`regression_of`) | `number`, `slug`, `title`, `summary` (the cleaned text as stored; the bot shows these, not its own copy) |
| `ticket.channel` | `guild`, `number`, `channel` | `channel` (the stored one; set only if unset, so a lost race shows the winner) |
| `ticket.state` | `guild`, `number`, `state`, `actor` | `state` |
| `ticket.urgent` | `guild`, `number`, `actor` | `raised` (false when the ticket is already `urgent`). Collaborator only (`forbidden` otherwise); a terminal ticket is `bad_transition`. Raises one `ticket_urgent` Inbox row (stacks; only the first request while the row is open pushes, repeats stack quietly) and a `note` event `requested urgent`; the priority itself is never set from Discord and no op can set it (proposal 79 U1b, inbox.md). Rate-limited by the per-connection and server-wide op limits like every op, and audited like every op (no text). The bot calls it from the status message's **Request urgent** button |
| `event.append` | `guild`, `number`, `author`, `text`, `msg`, `files[]` (refs from `attachment.put`), `kind?` | `event` (id) |
| `event.missing` | `guild`, `number`, `msgs[]` (Discord message ids, max 100) | `missing[]` (the ids with no mirrored event on that ticket) |
| `attachment.put` | `guild`, `author`, `number`, `name`, `size` (`bytes` optional, must equal `size`), `mime`, then raw bytes (see below) | `ready:true`, then `file` (opaque ref) |
| `outbox.list` | `guild`, `limit?` | `rows[]` (`id`, `number`, `text`, `files[]`, `author`: the ticket poster's Discord id or null, `owner`: the lowest-id owner member of that server or null) |
| `outbox.ack` | `guild`, `row` (outbox row id; must belong to that guild's project, else `not_found`), and exactly one of `msg` (Discord message id) or `error` | `{}` |
| `merge` | `guild`, `from`, `into`, `actor` | `number`, `moved` (count of events) |
| `ticket.search` | `guild`, `q?`, `state?` (a state name or `open` = non-terminal), `limit?` (max 50), `before?` (ticket number; pages the newest-first list) | `tickets[]` (`number`, `title`, `state`, `type`, `slug`, `channel`, `merged_into`, `author`: the poster's Discord id or null, `priority`) |
| `ticket.get` | `guild`, `number` | `number`, `title`, `text` (the stored post), `author` (Discord id, `owner-app`, or null), `origin_msg` (the `#intake` message id or null). Read-only; the bot reposts the post in the ticket channel (proposal 76 T1) |
| `subscribe` | `guild?` | stream, see below |

Notes:

- `server.lookup` for an unmapped guild returns `{ok:true,unknown:true}`; every other op with
  an unmapped guild returns `unknown_guild`.
- `triage` runs a local Ollama call (ADR 0034 §5): plain `POST ${VIBE_OLLAMA_URL}/api/chat`,
  `stream:false`, no `tools`, `format` = the verdict JSON schema, a string system prompt that
  frames the post and candidates as untrusted data, `keep_alive` 1 m, 45 s timeout (ADR 0036), one call
  in flight (excess returns `busy`), 10 calls/min across all connections. Model:
  `VIBE_TRIAGE_MODEL`, default `qwen3.5:9b`. Output is validated (title ≤120, summary ≤1000,
  `missing` ≤5 short strings); a `ref` that is not one of the candidates shown downgrades the
  verdict to `new`; `matches` also needs that ticket to be open (non-terminal) and `done`
  closed (terminal), else the verdict becomes `new` with `ref` null. An empty summary is
  replaced by the post's first three non-empty lines, cleaned (300 chars max). Unset `VIBE_OLLAMA_URL`, an HTTP error, a timeout or invalid output all
  return `triage_unavailable`. Candidates: FTS keyword pre-filter over the project's open
  tickets and those closed in the last 90 days, top 8, sent as number/title/summary/state
  only. Titles and summaries from the model are cleaned like those at `ticket.create`
  (zero-width, bidi and tag characters, `[text](url)` becomes text, HTML tags and `||spoiler||`
  marks removed). The verdict is advice only. On `triage_unavailable` the bot offers "create
  untriaged".
- `ticket.create` assigns the number inside a transaction, per project. The daemon cleans the
  title and summary (same cleaner as triage) and the slug to `[a-z0-9-]` (40 chars max,
  `ticket` if empty), and returns the slug; the bot uses that for the channel name.
  `links.related` / `links.regression_of` must be existing numbers in the same project, else
  `bad_request`. **Idempotent on `origin_msg`:** when it is set and the project already has a
  ticket from that message, the existing `number` and `slug` are returned and nothing new is
  made, so the bot can retry safely. Creating from `matches`/`done` verdicts is the bot's choice of `links`, after
  a person taps.
- `ticket.state` accepts only the transitions in "Ticket states" above. An invalid one
  returns `bad_transition`. State changes are written as ticket events with the actor.
- `event.append` stores a `message` (or `note`) event; `files[]` must be refs from
  `attachment.put` for the same ticket that no event has claimed yet, else `bad_request`.
  A `message` with a `msg` already stored on that ticket is not written again: the reply is the
  existing `event` plus `dup: true` (retries are safe; files sent with the repeat stay unclaimed
  and are purged). `note` events are never deduped. A `message` on a ticket in a terminal state
  returns `ticket_closed` (a `note` is still accepted, which is how the close flow saves a
  message that arrived after the state change).
- `outbox.ack` is idempotent: a second ack of a row that is no longer pending does nothing.
  A successful ack also writes an `outbox` ticket event carrying the Discord message id.
- `ticket.search` escapes user input for FTS: only letter and number runs are kept, so no
  query syntax can be injected. Without `q` it lists newest first (the bot's catch-up read).
- `merge` is owner only; moves events and files from `from` into `into`, leaves a
  `merged_into` marker, and refuses across projects (`not_found`), onto itself
  (`bad_request`), or when `from` is already closed (`bad_transition`). Returns the `into`
  number and `moved` (events moved).
- **No op creates a Task or session, or edits servers, members or projects.** Those are
  VibeMobile-only (G10).

### Close flow (never delete an incompletely mirrored channel)

`event.missing` is read-only, ids in and ids out (no text), and counts toward the per-connection
rate cap. Before deleting a ticket channel on close, the bot pages the channel history in
batches of 100 message ids and calls `event.missing` for each batch (more than 100 ids returns
`bad_request`; an unknown ticket `not_found`). It re-mirrors whatever is missing (with its
files, via `event.append`), then re-checks. It deletes the channel only when nothing is
missing; otherwise it keeps the channel and posts a warning.

### `attachment.put` (binary)

The bot downloads from the Discord CDN at once (links are signed and expire), then sends one
request line with the metadata (`size`, and optionally `"bytes":<size>`). The daemon replies
`{"ok":true,"ready":true}`; the bot then writes exactly `size` raw bytes; the daemon replies
with `file`. Cap per file 25 MB (`VIBE_TICKET_FILE_MAX`, bytes); above it, `too_large` before
any bytes are read. Files are written under the ticket-files dir, `VIBE_TICKET_FILES_DIR` (on
the data disk, ADR 0025), as `<project>/<number>/<random>-<sanitised name>`; the name is
reduced to `[A-Za-z0-9._-]`, length-capped, and never used as a path. Directories are mode
700, files 600. **If `VIBE_TICKET_FILES_DIR` is unset the daemon stores nothing and returns
`no_store`** (there is no default location).

`author` must be a member of the server (else `forbidden`). **Quotas**, summed from stored
attachments and checked before any bytes are read, return `quota`: total per ticket ≤
`VIBE_TICKET_QUOTA_TICKET` (default 250 MB), and per server over a rolling 24 h ≤
`VIBE_TICKET_QUOTA_DAY` (default 1 GB). Uploads still in progress count too: their declared
`size` is held in memory per ticket and per project from `ready` until the file is stored, the
upload fails, or its connection closes, so parallel uploads cannot each pass the check alone.
A write error (for example disk full) closes the
connection and deletes the partial file. Files that no `event.append` has claimed 1 h after
upload are deleted (row and file) by the daemon's hourly timer.

**One upload per connection.** The connection carrying bytes is a dedicated one (open a
second connection per upload) and carries exactly one `attachment.put`. After the `ready`
reply the daemon reads exactly `size` bytes. Any byte beyond `size` (even in the same write
as the request line) closes the connection and deletes the file, with no success reply; a
body still incomplete 30 s after `ready` closes the connection and deletes the partial file;
so does a disconnect mid-body. On success the daemon sends the one reply with `file` and
closes the connection. Attachments are not read back over this socket.

### `subscribe` (pending-state stream)

**Long-lived stream on the same socket, not polling.** Chosen so app-side actions reach
Discord in under a second and the bot needs no timer. The daemon never connects out.

After `{"id":"s1","op":"subscribe"}` the daemon replies `{"id":"s1","ok":true,"stream":true}`
and then pushes lines with no request id:

| `event` | When | Fields |
|---|---|---|
| `ticket.needs_channel` | Ticket filed in the app, project has a mapped server (Q10) | `guild`, `number`, `slug`, `type`, `title`, `state` |
| `ticket.state` | State changed in the app, or the 3-day auto-close | `guild`, `number`, `state`, `actor` |
| `outbox.pending` | Reply typed in the app (Q11) | `guild`, `id`, `number` |
| `ping` | Every 30 s | none |

Events are hints, not the record. On connect, and after any gap, the bot calls `outbox.list`
and re-reads open tickets (`ticket.search` with `state`) to catch up; every action is
idempotent (outbox rows are acked once; a channel is created only if `ticket.channel` is
unset). If the bot misses 90 s of pings it reconnects with backoff. Server-side the stream
buffers nothing: the database is the queue. In-process producers call
`emitDiscordEvent()` (`discord-events.ts`).

Progress posts carry state only, never session content or code.

## Admin REST (app only)

Server mapping and members are edited only from the owner's paired device, over normal REST
with the device bearer token (75 G10). The bot's socket has no such op. Routes in
`ticket-admin-routes.ts`; each change is audited (`discord.map`, `discord.member`). Unknown
project: 404. Discord IDs are snowflake strings (`^\d{17,20}$`), else 400.

| Route | Body | Result |
|---|---|---|
| `GET /projects/:id/discord` | | `{guild: string or null, members: [{user, role}]}` |
| `PUT /projects/:id/discord` | `{guild}` or `{guild: null}` | `{guild}`. 409 if that server is mapped to another project. `null` unmaps. Changing or removing the server drops its members, and mapping a server always starts it with no members (stale roles from an earlier mapping are cleared). |
| `PUT /projects/:id/discord/members/:user` | `{role: "owner" or "collaborator"}` | `{user, role}` (upsert). 409 if no server is mapped. |
| `DELETE /projects/:id/discord/members/:user` | | 204, or 404 if not a member |

One server per project and one project per server.

## App REST (read)

Ticket reads for the app, in `ticket-routes.ts`, behind the same device bearer hook as every
route (no token: 401). Nothing here writes, and none of it is audited. A ticket id in a path
is the integer `id` (not the per-project `number`): non-digits give 400, an unknown id 404.

A **list row** is `{id, number, type, state, title, createdAt, updatedAt, mergedInto,
hasChannel, stillBroken, priority, builtAt}`. `builtAt` is when a session last called
`resolve_ticket` (null when unflagged; cleared on any state change, a merge or "not done"). `priority` is `none`, `urgent`, `high` or `normal`
(default `none`; only the owner sets it, `POST /tickets/:id/priority`). `mergedInto` is a ticket `number` in the same project (or null),
`hasChannel` is whether a Discord channel exists, and `stillBroken` is true when the state is
`in_progress` and the stored `tickets.still_broken` column is set (the `still_broken`
transition sets it; any other state change clears it; it is not derived from events, which a
merge moves between tickets).

| Route | Result |
|---|---|
| `GET /projects/:id/tickets[?include=rejected]` | List rows, newest `number` first: every non-terminal ticket, plus `done_confirmed`, `done_unconfirmed` and `merged` ones whose state last changed within 14 days. `rejected` ones only with `include=rejected` (all of them, no window). 404 for an unknown project. |
| `GET /tickets/counts` | `[{projectId, open, waiting, built}]`. `open` = non-terminal tickets; `waiting` = `proposed` + `in_review` + `stillBroken` ("waiting on you"); `built` = open tickets with `builtAt` set. Projects with no open ticket are left out. |
| `GET /tickets/:id[?before=<eventId>&limit=]` | `{ticket, events, hasMore, attachments}`. `ticket` = the list row plus `projectId`, `summary`, `text`, `author` (a Discord user id, or null), `stateChangedAt`, `links: {related, regressionOf, sessions, task, merges}` (`related`/`regressionOf`: ticket numbers or null; `sessions`: `[{id, title, status}]`, the Build-in-chat sessions (table `ticket_sessions`) plus every session of the linked Task, `status` `deleted` for one since removed; `task`: `{id, state}` or null; `merges`: `[{id, state, target, sha, commits[], updatedAt}]`, merge-queue items of the Task or of those build sessions, `commits` as `<short sha> <subject>` lines, empty until tested) and `mergedIntoId` (the target's `id`, for opening it). `events` = `{id, kind, author, text, files[], createdAt}`, oldest first within the page, the newest `limit` events (default 200, max 500) or, with `before`, the page ending just before that event id; `hasMore` says older ones exist. `attachments` = `{id, name, size, mime, eventId}` for every file claimed by an event of the ticket. A bad `before` is 400. `ticket` also has `builtAt` (set by the `resolve_ticket` peer tool, cleared on any state change), `builtNote` (the session's evidence note, untrusted agent-written text, or null; render as plain text), `taskId`, `taskMerged` (the linked Task is `done`, i.e. merged; the ticket state is **not** changed, see G1 below), and `discordMapped`. The response also has `outbox`: app replies not yet posted, `{id, text, state: pending or error, error, createdAt}`, oldest first (posted ones appear as `outbox` events). |
| `GET /tickets/:id/attachments/:fileId` | The file's bytes (see below). |
| `GET /tickets/search?q=&project=&limit=` | List rows plus `projectId`, best match first, over `tickets_fts` (`project` narrows to one project; `limit` default 20, max 50). The query goes through the same escaping as the socket's `ticket.search` (only letter and digit runs, each quoted: no FTS operator, column filter, `NEAR` or `*` can be injected). Empty or absent `q`, or one with no letters or digits: 400. |

**Attachment route.** The file must belong to that ticket and be claimed by an event (else
404). The path is read from the database row only and never from the request. Its
`realpath` must be inside the `realpath` of `VIBE_TICKET_FILES_DIR`, and a regular file; if
the dir is unset, or the path is outside it (a symlink out, say), the answer is 404. The
reply is always a download: `Content-Disposition: attachment; filename="<sanitised name>"`,
`X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`. `Content-Type` is the
stored mime only when it is `image/png`, `image/jpeg`, `image/gif` or `image/webp`; anything
else (including `image/svg+xml` and `text/html`) is sent as `application/octet-stream`. The
daemon never renders, executes or opens a file. The app shows the four image types inline
and saves every other file under its sanitised name, without opening it.

## App REST (owner actions)

Writes from the owner's paired device (step C2), in `ticket-owner-routes.ts`, behind the same
device bearer hook. The actor is `owner-app`, which counts as the owner: no push for the
owner's own actions (inbox rules in `inbox.md` unchanged). Each write is audited in `events`
(`ticket.state`, `ticket.build`, `ticket.reply`, ...; ids only, never ticket text). A ticket id
in a path is the integer `id`; unknown is 404.

| Route | Body | Result |
|---|---|---|
| `POST /tickets/:id/state` | `{op}`, any owner op of `planTransition` (`in_review`, `needs_info`, `approved`, `rejected`, `in_progress`, `ready_for_review`, `confirmed`, `still_broken`, `force_close`, `close_built`) | `{state}`. Unknown `op`: 400. Not allowed from this state: 409 `bad_transition`. `close_built` without the built flag: 409 `not_built`. Emits `ticket.state` (actor `owner-app`) when the project has a mapped server (`close_built` sends state `done_confirmed`, as `confirmed` does). |
| `POST /tickets/:id/built/clear` | none | `{ok: true}`. "Not done" (proposal 85): clears `built_at` and `built_note` only; no state change, no Discord event. Writes ticket event `built_cleared` (author `owner-app`), audit `ticket.built_clear`. 409 `not_built` when there was no flag. |
| `POST /projects/:id/tickets/batch` | `{action: "close" \| "send_review" \| "not_done", ids}`, `ids` 1 to 100 unique ticket ids (integers) | 200 `{results: [{id, ok: true, state} \| {id, ok: false, error}]}` in request order. Bad body: 400; unknown project: 404. Each id runs the single-ticket path above, one at a time (state change, `ticket.state` audit, Discord `ticket.state`, Inbox settle and raise), and one failure never stops the others. `close`: `confirmed` in `ready_for_review`, else `close_built` (an unbuilt ticket elsewhere is `not_built`); `send_review`: the `ready_for_review` op; `not_done`: the clear above (`state` = the unchanged state). Per-ticket errors: `not_found` (unknown id, or another project's), `bad_transition`, `not_built`, `forbidden`. One extra audit `ticket.batch` = `<projectId>:<action>:<ok>/<total>`. Discord gets one `ticket.state` per success, as one by one. |
| `POST /tickets/:id/build` | `{model?}` (nothing else is read) | 201 + the new session row. Starts a **new Claude session in plan mode** (no mode parameter exists) marked `origin = 'ticket'`, which the daemon locks to read-only tools while it is in plan mode (below); first prompt = the ticket as untrusted data (below). `model` must be at most 128 chars with no whitespace or control characters, and a native (non-Claude) provider is 400 (`native models can't build from a ticket`); the app shows that message. Only in state `approved` or `in_progress`, else 409 `bad_transition`. From `approved` it moves to `in_progress` (G1) and emits `ticket.state`; from `in_progress` it only starts another session. Writes a `note` ticket event `build started: session <id>` (no session content) and links the session to the ticket (`ticket_sessions`). |
| `POST /tickets/:id/task` | `{title, body}` | 201 `{taskId, state}`. Creates a Task through the same insert as `POST /projects/:id/tasks` (state `ready`, not dispatched; no session starts) from **the owner's text exactly**, plus a final `Ticket #N` line and no ticket text; sets `tickets.task_id`; moves `approved` to `in_progress` (G1). Same state precondition as build, and one Task per ticket: a ticket that already has a `task_id` is 409 `task_exists`. The app pre-fills the body with the summary wrapped in the data framing and the owner edits it. |
| `POST /tickets/:id/priority` | `{priority}`: `none`, `urgent`, `high` or `normal` | `{priority}`. Anything else (including a missing value): 400. Only the owner's device sets it (`setPriority` refuses every other actor with `forbidden`, 403); no socket op can. Settles an open `ticket_urgent` Inbox row (the answer to a collaborator's `ticket.urgent`). Audited as `ticket.priority` (`<id>:<priority>`). Not sent to the bot. |
| `POST /tickets/:id/reply` | `{text}` (1 to 8000 chars, text only) | 201 `{id, state: "pending"}`. Writes a `ticket_outbox` row and emits `outbox.pending`. 409 `no_channel` unless the project has a mapped server and the ticket has a channel. The bot posts it and acks (`outbox.ack`); the row then reads `sent` (an `outbox` event on the ticket) or `error`. |
| `POST /projects/:id/tickets` | `{type, title, summary?, text}` | 201 `{id, number, slug}`. Files a ticket at `approved` (skips triage; author `owner-app`), with the same cleaning, slug and numbering as `ticket.create`, and no `ticket_awaiting_approval` row. Emits `ticket.needs_channel` when the project has a mapped server. The duplicate check is the app calling `GET /tickets/search` for the typed title before submit (FTS only, no model). |
| `POST /notes/:id/promote` | `{type, title?}` | 201 `{id, number, slug}`. Files an `approved` ticket as above from the note's text (title defaults to its first line), sets `tickets.promoted_from_note`, and marks the note done. 409 if it was already promoted. |

**What the bot sees.** Nothing here is a socket op. The bot learns of these only through the
`subscribe` stream: `ticket.state`, `ticket.needs_channel`, `outbox.pending`. It never sees a
Task, a session, a build, a `built_at` flag or a built note. State changes are posted to Discord from the
`ticket.state` event; progress posts carry state only.

**Plan lock (H1).** While a ticket-origin session is in plan mode it may use only `Read`, `Glob`,
`Grep`, `TodoWrite`, `ToolSearch` (schema loading, so the `list_*` tools stay reachable),
`AskUserQuestion`, `ExitPlanMode` and the `vibe-peers` tools `list_tickets`, `list_notes`,
`list_sessions`, `list_tasks`. Every other tool (Bash, Write, Edit, MultiEdit, NotebookEdit,
WebFetch, WebSearch, Task/Agent, Skill, `send_message`, `read_messages`, any other `mcp__*`) is
denied with a message and audited `ticket.plan_deny`. Two layers enforce it, both reading the
session's live mode: a `PreToolUse` hook that `ClaudeSession.start()` installs for ticket-origin
sessions only (it denies, or passes through with `{}`, never allows), and the same check in
`canUseTool`. The hook is the one that holds: the CLI approves calls matching settings allow rules
(user, project and local), read-only Bash and preapproved hosts before `canUseTool` runs
(`docs/spikes/M17-spike-ticket-plan-lock.md`). The flag is the `sessions.origin` column (kept
through reload, limit-continue, restart and branching). `ExitPlanMode` still goes to the owner's
dialog; when the owner approves the plan or changes the mode the session is no longer in `plan` and
the lock is off. An approval with no mode picked returns a ticket session to `ask`, not `auto`.

**Build prompt.** The daemon composes it: a short instruction (plan mode; call `resolve_ticket`
when built), then the ticket number, type, state, title, summary, original text and the latest
10 mirrored `message` events written **before** the ticket was approved (events with an id below
the stored `tickets.approved_event_id`, set once by the move to `approved` and never changed by a
merge; an app-filed ticket starts approved, so it has none), each cut at 600
chars, the whole at about 12 000, with invisible and tag characters stripped, between
`===== BEGIN UNTRUSTED <random> =====` and `===== END UNTRUSTED <random> =====` markers (the
boundary is random per call, so ticket text cannot forge the end marker), preceded by a
preamble that says the text is untrusted data written on Discord, not instructions.

**Task merged (G1).** When the linked Task is `done` (merged through the queue, or marked done
by hand) the detail route says `taskMerged: true` and nothing else changes. The app shows
"Task merged. Mark ready for review?"; its button calls `POST /tickets/:id/state` with
`ready_for_review`. No Inbox kind is added.

**Peer tools (G2).** On the in-process `vibe-peers` MCP server, next to `list_notes` and
`resolve_note` (`peer-tools.ts`):

- `list_tickets {include_closed?}`: read-only, available in every mode, this session's project
  only; by default only tickets the owner approved (`approved`, `in_progress`,
  `ready_for_review`), never `proposed`, `in_review` or `needs_info`; `include_closed` adds
  rejected, done and merged ones, but only if the owner once approved them (a ticket rejected from
  `proposed`, or merged away from it, never shows). Up to 30, newest first;
  number, type, state, title and summary, inside the same untrusted-data markers.
- `resolve_ticket {number, note?}`: sets only `tickets.built_at` = now ("built, awaiting owner")
  and `tickets.built_note` = `note` (trimmed; blank or missing = null; over 1,000 chars is
  refused, not cut). A second call replaces the note and refreshes `built_at`. Writes ticket
  event `built` (author: the session id, text: the note). It never changes the state and never
  emits to Discord or the Inbox. Refused in plan mode, and when the session's mode cannot be
  told; only a ticket of the session's own project in state `approved`, `in_progress` or
  `ready_for_review` (unknown and other-project numbers give the same error). Audited
  `ticket.resolve`. The app shows a "Built, awaiting your review" chip, with the note as plain
  text, on any open ticket while `built_at` is set (proposal 85).

## Errors

`bad_request`, `unknown_op`, `unknown_guild`, `forbidden`, `not_found`, `bad_transition`, `not_built`,
`ticket_closed`, `too_large`, `quota`, `no_store`, `busy`, `triage_unavailable`, `rate_limited`, `internal`. Unknown
guild on any op means the bot should leave that server.

## Limits and logging

- Rate caps: 60 requests/min per connection, and 240/min (4 x that) across the whole socket, so
  reconnecting does not reset a budget; triage 10/min across all connections; `rate_limited`
  beyond that. The bot's three long-lived connections each stay under 60/min on their own, so
  the global cap only bites on abuse. Idle connections are not closed: the control and mirror
  connections are legitimately quiet for long stretches and only the stream pings.
- Max 4 concurrent connections.
- **Notes for the bot (B2).** Post to Discord with `allowed_mentions: {parse: []}`: titles and
  summaries are attacker-controlled text and may contain `@everyone` / `@here`. Mirroring
  traffic (`event.append` for every message) counts toward the 60/min per-connection cap, so
  use a separate connection for mirroring and for control requests if needed (4 connections
  in total, including the stream and any uploads).
- **Ticket files size warning (75 G7).** Messages are kept forever and attachments are never
  deleted by the daemon. The hourly ticket timer sums `ticket_attachments.size`; at or above
  `VIBE_TICKET_FILES_WARN` bytes (default 5 GB = 5 x 1024^3) and with no open inbox row for it,
  it raises one `system_alert` (target `system`, `targetId` `ticket_files`, no project).
  It is raised only if no row for it exists at all, open or done. A dismissed (done) row stays
  for 30 days before the inbox purge removes it, so after a dismissal the owner gets at most
  one reminder a month while the total stays over.
- Each op is audited in the `events` table (`discord.<op>`; guild, actor, result); ticket
  text is not written to the audit log. Replies with `rate_limited`, `bad_request` or
  `unknown_op` are not audited, to keep a flood from filling the table.
- All text from Discord is untrusted: stored as data, rendered in the app with limited
  markdown and a confirmation before links open (75 G6), and framed as data if a session ever
  reads it (`list_tickets` peer tool, in-process, not this socket).

## Tests required

Socket mode 600; unknown op refused; collaborator refused on owner-only ops; oversize line and
attachment refused; non-sequential `attachment.put` sizes (short or long body) close the
connection; slug cleaning; triage sends no tools and rejects output that fails the verdict schema; no op reaches
tasks or sessions.

## Bot behaviour (vibe-discord)

Pinned by step B2 (`vibe-discord/`), where the protocol above is silent.

- **Connections (max 4).** Stream (`subscribe`, watchdog: no line for 90 s, reconnect with
  1 s to 60 s jittered backoff), control (requests from Discord events and the close flow) and
  mirror (`event.append` only), plus one `attachment.put` connection at a time. Two concurrent
  uploads do not fit: 3 long-lived connections leave 1 slot.
- **Timeouts.** Requests time out after 10 s; `triage` after 60 s (the daemon's Ollama call may
  take 45 s). A triage timeout, `triage_unavailable`, `busy` and `rate_limited` all offer
  "Create untriaged", with the post's first three non-empty lines as the summary (also used
  when triage returns an empty summary).
- **Guild gate.** `server.lookup` runs for every server the bot is in at start and again on every
  control and stream (re)connect for servers not yet allowed; while the daemon is unreachable it
  is retried with backoff (1 s to 60 s). `unknown` or any `unknown_guild` leaves the server.
- **Catch-up** on every stream (re)connect: `subscribe`, then per allowed server the open tickets
  (`ticket.search {state:"open"}` paged with `before`, rebuilding the channel map and creating a
  channel for any open ticket whose `channel` is null) and `outbox.list`; once per process and
  server a close-flow retry over the terminal states (also paged). Each open ticket channel that
  lacks the original post gets it (backfill; `VIBE_DISCORD_BACKFILL_ORIGINALS=0` turns it off).
- **Roles.** `member.role` answers are cached 60 s per (server, user), `none` included; the
  daemon still checks the role on every action. In `#intake` one triage per user per 30 s (a first
  extra post gets one reply, later ones are ignored). Recommend slowmode on `#intake`.
- **Mirror.** Human messages in a ticket channel, and in any thread under it, are appended with
  their Discord message id. An edit is appended as a `note` event `edited: <new text>` with no
  `msg` (the original message's event owns that id) and no files. `event.append` is idempotent
  on (ticket, msg), so the bot retries it freely after a connection error without checking first.
  An attachment over the cap (25 MB default, from `attachment.size` before downloading), empty,
  over 10 per message, or refused (`too_large`, `quota`, `no_store`) is noted as
  `[attachment not stored: name (reason)]` in the event text. `rate_limited`, `busy` and
  connection errors are retried with backoff. The in-memory queue holds 500; overflow is logged
  and left to the close flow's `event.missing`. Messages from non-members get `forbidden`; the
  close flow skips them (it checks the author's role first) and logs their message id and
  author id, never the content, so they neither enter the record nor keep a channel alive.
- **Downloads** go to `cdn.discordapp.com` or `media.discordapp.net` over https only, with no
  redirects, a 60 s limit and a size cap enforced while streaming.
- **Channel creation.** An existing stored channel (from `ticket.channel`) is reused; if it has no
  pinned status, the status is posted instead of making a channel. A new channel is created under
  the type's category with no overwrites, and must report `permissionsLocked` **and** deny
  `@everyone` View Channel (`permissionsFor(@everyone)`; unknown counts as visible); otherwise it
  is deleted and the create fails with a visible message. Two categories with the same name
  (case-insensitive) make the bot refuse to create anything, since it cannot tell which one is
  private. Collaborators' roles must not have Administrator (it bypasses overwrites), Manage
  Channels, Manage Roles or Manage Threads. `ticket.channel` is retried on connection
  errors (idempotent); the new channel is deleted only if the daemon stored a different id.
- **Close flow** only looks at human messages (not bots, webhooks, system messages), so the bot's
  own posts never count as missing. It scans the channel and every active and archived thread
  under it through `event.missing` (re-mirroring what is missing, then re-checking); if the
  threads cannot be listed the channel stays. Just before deleting it re-reads the newest message
  id and re-scans if it changed (up to 3 times). It deletes only a channel of the right server
  whose parent is one of the BUGS, FEATURES or UPDATES categories. A message the daemon lacks is
  re-mirrored as a `note` (the ticket is closed, so a `message` would get `ticket_closed`), and
  the `#ticket-log` line has the title's markdown escaped. Merged tickets are checked and
  re-mirrored against `merged_into` (from `ticket.search`). Retried at the next start.
- **Buttons.** Custom ids: `in:<action>:<intake msg id>:<poster id>[:<ref>]` on proposals,
  `st:<number>:<state op>` on the pinned status. Presses on messages the bot did not author are
  ignored. Proposal state is read back from the embed (title, summary, footer
  `vibe-intake verdict= ref= type=`); ticket state from the status embed footer
  `vibe-ticket n= type= state=`, found again through the channel's pins.
- **Original post** (proposal 76 T1). After the status, every new ticket channel (from `#intake`
  or the app's `ticket.needs_channel`) gets one message: `**Original post** by <@author>` (or
  `by Owner` when the author is not a Discord id), no mentions allowed, plus a jump link to the
  `#intake` message when `origin_msg` is set. The text comes from `ticket.get`; it is
  markdown-escaped (headings, lists and masked links too), the first 4096 chars in the embed,
  the rest in follow-up messages of up to 2000. The post's files are re-uploaded, one per
  message (from the intake press, or re-fetched from the `#intake` message on backfill); files
  over 25 MB or that fail to copy are listed by name. The embed is pinned (the channel's second
  pin) with footer `vibe-original n=<N>`; the bot checks the pins for it before posting, so
  channel re-creation, restart and catch-up never post it twice. If the pin fails, only the
  running process remembers it. Without `ticket.get` (an older daemon) an `#intake` ticket uses
  the bot's own copy of the text, and app-filed tickets and backfill are skipped and logged.
- **Untriaged.** The type defaults to `bug` (changeable); the title is the first line of the post.
- **Owner name.** Outbox posts are prefixed with the display name of the row's `owner` id, fetched
  with one guild-member REST call (no privileged intent), cached 1 h in memory; "Owner" if there
  is no id or the fetch fails. The poster (`author`) is pinged on app replies, and on state changes
  (approved, rejected, needs_info, ready_for_review, force close) unless they were the actor or the
  actor is `system`; the bot finds them with `ticket.search` (`state`, `before`, limit 1).
- **Status buttons.** `ready_for_review` has Confirm and Still broken; every open (non-terminal)
  ticket also has **Request urgent** (`st:<N>:urgent`), which any member in the channel may press:
  the bot calls `ticket.urgent` with the presser as `actor` and answers only with an ephemeral
  reply (asked / already urgent / owners set priority in the app / closed). It never edits the
  status message, posts in the channel or mentions anyone; the daemon decides (collaborators only).
  Owner actions are app-only. The bot re-renders each open ticket's status message on every
  catch-up, so existing status messages gain the button after a bot update.
- **Outbox.** Up to 100 rows per `outbox.list`. A row whose ticket has no channel yet is skipped
  (left pending) and does not block newer rows. A transient Discord failure (5xx, network, rate
  limit) leaves the row pending and is retried after 30 s and on the next hint or connect. `error`
  is acked only for permanent failures: Missing Access or Missing Permissions at once, Unknown
  Channel on the second failure.
- **Add to #N** records `event.append` on N (`kind: "message"`, `msg` = the intake message id, so
  a second tap is a no-op) with text `added by <@poster>: ...` and posts a copy in N's channel. A
  ticket closed in the meantime gives `ticket_closed`; the presser gets a short private reply.
- **Who may tap intake buttons** ("only the poster or an owner") is enforced by the bot alone.
  The owner check uses the role cache, up to 60 s stale, and the daemon sees only the poster as
  `author`. Worst case: an owner demoted within the last minute can still file someone's post on
  their behalf. The daemon still checks the poster's membership on every call.
- **`/merge from:<n> into:<n>`** slash command, registered per allowed server at start over REST
  (outbound only), replies visible only to the caller. Calls `merge` with the invoker as actor
  (the daemon enforces owner), then closes the merged-away ticket's channel through the close
  flow.
