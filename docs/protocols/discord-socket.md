# Protocol — vibe-discord ↔ daemon socket

Decision: [ADR 0034](../decisions/0034-vibe-discord-daemon-socket.md). Design:
[proposal 74](../proposals/74-discord-ticket-front-door.md), app side
[75](../proposals/75-project-management-and-notifications.md). Status: proposed, no code.

## Transport

- Unix stream socket `~/.config/vibe-daemon/discord.sock`, mode 600, same Unix user as the
  daemon. Auth is filesystem access (as `hook.sock`). No token.
- **Framing: newline-delimited JSON (NDJSON)**, one object per line, UTF-8. Chosen over
  length-prefix because it matches the existing `hook.ts` style, is debuggable with `socat`,
  and all payloads are small. Attachment bytes do **not** go inline (see `attachment.put`).
- Max line 256 KB; longer closes the connection. Ticket text fields are capped (post 8000
  chars, title 120, summary 1000).
- Request: `{"id":"<client string>","op":"<name>", ...args}`. Response:
  `{"id":"<same>","ok":true, ...}` or `{"id":"...","ok":false,"error":"<code>"}`.
  Many requests may be in flight; match by `id`.
- Any `op` not in the table below returns `unknown_op`. Malformed JSON returns `bad_request`.
- IDs: Discord IDs are strings (snowflakes exceed JS safe integers). Ticket number is an
  integer, per project.

## Roles

`owner`, `collaborator`, or `none`, stored in the daemon per server, keyed by Discord user
ID. Ops that take an `actor` are checked by the daemon against that table. A failure returns
`forbidden`; the bot should also hide buttons, but the daemon is the authority.

| Action | owner | collaborator |
|---|---|---|
| triage, ticket.create, event.append, search | yes | yes |
| ticket.state to `approved`/`rejected`/`needs_info`/`ready_for_review`/force-close | yes | no |
| ticket.state `confirmed` / `still_broken` | yes | yes |
| merge | yes | no |

## Ops

| op | Request fields | Response fields |
|---|---|---|
| `server.lookup` | `guild` | `project` (`{id,name}`) or `unknown:true` |
| `member.role` | `guild`, `user` | `role` |
| `triage` | `guild`, `text`, `author` | `verdict` (`new` / `matches` / `done`), `ref` (#N or null), `type` (`bug`/`feature`/`update`), `title`, `summary`, `missing[]`; or `ok:false,error:"triage_unavailable"` |
| `ticket.create` | `guild`, `author`, `type`, `title`, `summary`, `text`, `origin_msg`, `links?` (`related`/`regression_of`) | `number`, `slug` |
| `ticket.channel` | `guild`, `number`, `channel` | `{}` (bot reports the channel it made) |
| `ticket.state` | `guild`, `number`, `state`, `actor` | `state` |
| `event.append` | `guild`, `number`, `author`, `text`, `msg`, `files[]` (refs from `attachment.put`), `kind?` | `event` (id) |
| `attachment.put` | `guild`, `number`, `name`, `size`, `mime`, then raw bytes (see below) | `file` (opaque ref) |
| `outbox.list` | `guild`, `limit?` | `rows[]` (`id`, `number`, `text`, `files[]`) |
| `outbox.ack` | `id`, `msg` (Discord message id) or `error` | `{}` |
| `merge` | `guild`, `from`, `into`, `actor` | `number`, `moved` (count of events) |
| `ticket.search` | `guild`, `q`, `state?`, `limit?` | `tickets[]` (`number`, `title`, `state`, `type`) |
| `subscribe` | `guild?` | stream, see below |

Notes:

- `triage` runs a local Ollama call (ADR 0034 §5: no tools, JSON format, 20 s timeout,
  in-flight cap; excess returns `busy`; invalid output → untriaged). A keyword pre-filter feeds candidates; the verdict is advice
  only. On `triage_unavailable` the bot offers "create untriaged".
- `ticket.create` assigns the number inside a transaction, per project. The daemon cleans the
  slug to `[a-z0-9-]`, length-capped, and returns it; the bot uses that for the channel name.
  Creating from `matches`/`done` verdicts is the bot's choice of `links`, after a person taps.
- `ticket.state` accepts only valid transitions from the state list in 74. An invalid one
  returns `bad_transition`. State changes are written as ticket events with the actor.
- `merge` is owner only; moves events and files from `from` into `into`, leaves a
  `merged_into` marker, and refuses across projects.
- **No op creates a Task or session, or edits servers, members or projects.** Those are
  VibeMobile-only (G10).

### `attachment.put` (binary)

The bot downloads from the Discord CDN at once (links are signed and expire), then sends one
request line with the metadata plus `"bytes":<size>`. The daemon replies `{"ok":true,
"ready":true}`; the bot then writes exactly `size` raw bytes; the daemon replies with `file`.
Cap per file 25 MB (configurable); above it, `too_large` before any bytes are read. Files are
written under the ticket-files dir on the data disk (ADR 0025) as
`<project>/<number>/<random>-<sanitised name>`; the name is never used as a path. The
connection carrying bytes should be a dedicated one (open a second connection per upload) so
control requests are not blocked.

### `subscribe` (pending-state stream)

**Long-lived stream on the same socket, not polling.** Chosen so app-side actions reach
Discord in under a second and the bot needs no timer. The daemon never connects out.

After `{"id":"s1","op":"subscribe"}` the daemon replies `{"id":"s1","ok":true,"stream":true}`
and then pushes lines with no request id:

| `event` | When | Fields |
|---|---|---|
| `ticket.needs_channel` | Ticket filed in the app, project has a mapped server (Q10) | `guild`, `number`, `slug`, `type`, `title`, `state` |
| `ticket.state` | State changed in the app | `guild`, `number`, `state`, `actor` |
| `outbox.pending` | Reply typed in the app (Q11) | `guild`, `id`, `number` |
| `ping` | Every 30 s | none |

Events are hints, not the record. On connect, and after any gap, the bot calls `outbox.list`
and re-reads open tickets (`ticket.search` with `state`) to catch up; every action is
idempotent (outbox rows are acked once; a channel is created only if `ticket.channel` is
unset). If the bot misses 90 s of pings it reconnects with backoff. Server-side the stream
buffers nothing: the database is the queue.

Progress posts carry state only, never session content or code.

## Errors

`bad_request`, `unknown_op`, `unknown_guild`, `forbidden`, `not_found`, `bad_transition`,
`too_large`, `busy`, `triage_unavailable`, `rate_limited`, `internal`. Unknown guild on any
op means the bot should leave that server.

## Limits and logging

- Per-op rate caps (default 60 requests/min per connection, triage 10/min); `rate_limited`
  beyond that.
- Max 4 concurrent connections.
- Each op is audited with op name, guild, actor and result; ticket text is not written to
  the audit log.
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
  mirror (`event.append` only), plus one `attachment.put` connection at a time. The earlier
  idea of 2 concurrent uploads does not fit: 3 long-lived connections leave 1 slot.
- **Catch-up** on every stream (re)connect: `subscribe`, then per allowed server
  `ticket.search {state:"open", limit:50}` (rebuilds the channel to ticket map and creates a
  channel for any open ticket whose `channel` is null), `outbox.list`, and once per process a
  close-flow retry over the terminal states. `ticket.search` is capped at 50 rows with no
  paging, so more than 50 open tickets in one server are not all mirrored; the bot logs it.
- **Mirror failures are recorded, not dropped.** An attachment over the cap (25 MB default,
  checked from `attachment.size` before downloading), empty, over 10 per message, or refused
  (`too_large`, `quota`, `no_store`) is noted as `[attachment not stored: name (reason)]` in
  the event text. `rate_limited`/`busy`/connection errors are retried with backoff. The
  in-memory queue holds 500; overflow is logged and left for the close flow's `event.missing`.
  Messages from non-members get `forbidden` and so keep the channel from being deleted.
- **Close flow** only looks at human messages (not bots, webhooks, system messages), so the bot's
  own status and state posts never count as missing.
- **Merged tickets need `merged_into`.** Events move to the `into` ticket on merge, so the check
  and any re-mirroring must target `into`. The socket does not return `merged_into` today
  (`ticket.search` hits and the `ticket.state` event lack it), so the bot reads an optional
  `merged_into` field on `ticket.search` hits and **keeps the channel with a warning when it is
  absent**. Expose `merged_into` on `ticket.search` to make merged channels delete.
- **Buttons.** Custom ids: `in:<action>:<intake msg id>:<poster id>[:<ref>]` on proposals,
  `st:<number>:<state op>` on the pinned status. Proposal state is read back from the embed
  (title, summary, footer `vibe-intake verdict= ref= type=`); ticket state from the status
  embed footer `vibe-ticket n= type= state=`. The status message is found again through the
  channel's pins (the bot's own message with that footer).
- **Untriaged.** `triage_unavailable`, `busy` and `rate_limited` all offer "Create untriaged"
  (type defaults to `bug`, changeable; title is the first line of the post).
- **Owner name.** No owner id is exposed, so outbox posts are prefixed with the display name
  of the first member to press an owner-only status button successfully (memory only; "Owner"
  until then and after a restart). An outbox row for a ticket with no channel yet stays pending.
- **Add to #N** records `event.append` on N with text `added by <@poster>: ...` and posts a copy
  in N's channel (channel found from the map, else one `ticket.search`).
- No `/merge` command yet; `merge` is not called by the bot.
