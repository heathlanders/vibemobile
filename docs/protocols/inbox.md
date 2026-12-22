# Protocol — Inbox, push payloads and the events socket

The Inbox is the daemon's list of things that need the owner's attention. Every
notification goes through one function, `notify()`, which writes an inbox row and then
may send a push. Clients read the list over REST and stay current over a global
WebSocket, `/events`.

Decided in [ADR 0033](../decisions/0033-inbox-and-push-targets.md). Builds on
[ADR 0013 push notifications](../decisions/0013-push-notifications.md) and
[session-rest.md](./session-rest.md) (answer routes). Product background:
[proposal 75](../proposals/75-project-management-and-notifications.md).

All routes and the socket need the device bearer token, like the rest of the API.

## Inbox row

| Field | Type | Notes |
|-------|------|-------|
| `id` | string | Stable id; used in push and REST |
| `kind` | string | See [kinds](#kinds) |
| `section` | `needs_you`\|`review`\|`fyi` | Computed from `kind`, see [sections](#sections). Also on `/events` frames |
| `projectId` | string\|null | Groups the "Needs you" section |
| `targetKind` | `session`\|`ticket`\|`task`\|`merge`\|`system` | What the row points at |
| `targetId` | string | Id within that kind |
| `count` | int | Stacking: how many times this kind fired for this target |
| `createdAt`, `updatedAt` | ISO | `updatedAt` bumps on every stack |
| `readAt`, `doneAt`, `snoozedUntil` | ISO\|null | State; see [lifecycle](#lifecycle) |

Rows hold no message text: the stored row, the `/events` frames and the push carry none.
`GET /inbox` and `GET /inbox/:id` add two fields joined at read time from the target
(proposal 79 U1b), so the list is readable without opening each target:

| Field | Type | Notes |
|-------|------|-------|
| `title` | string | The target's title (ticket, task, run or session title; for a merge the Task title, else the branch). `""` when the target is gone |
| `context` | string | One line, kind-specific, parts joined with ` · `. `""` when the target is gone or there is nothing to add |

`context` per target:

| Target / kind | `context` |
|---------------|-----------|
| `ticket` (every `ticket_*`) | `#N · type · author · first 100 chars of summary · priority` (priority left out when `none`; `author` is the stored author: a Discord user id, since the daemon keeps no display names, or `owner` for a ticket filed in the app). Ticket text is hostile: display as plain text |
| `merge` (`merge_*`) | `branch → target · N files +X −Y · tests passed\|tests failed\|untested`, plus the bounce reason for a bounced item |
| `task` `budget_paused` | `$spent / $cap` (the task's spend over all its sessions; cap = the task's raised cap or `VIBE_BUDGET_TASK_USD`) |
| `task` `verify_failed` | `step key · reviewer reason` (latest verification result of the step) |
| `task` other (`task_review`) | the task state |
| `run` (`run_stalled`) | `run state · step key · deferral reason` |
| `session` `permission`/`cli_permission` | the tool name of the session's latest tool call |
| `session` `question`/`cli_question` | the first question text (else the tool name) |
| `session` other | `""` |
| `system` | `""`; `title` is fixed per `targetId` (`system`, `ticket_files`, `usage`, `governor`) |

Example rows (`GET /inbox`, other fields as in the table above):

```json
{ "id": "ib_1", "kind": "ticket_awaiting_approval", "section": "needs_you", "targetKind": "ticket", "targetId": "41", "count": 1,
  "title": "Login fails on iOS", "context": "#23 · bug · 200000000000000002 · After the 2.1 update the button does nothing · urgent" }
{ "id": "ib_2", "kind": "merge_ready", "section": "needs_you", "targetKind": "merge", "targetId": "mq_1", "count": 1,
  "title": "Fix pager", "context": "vibe/s_1 → main · 2 files +84 −3 · tests passed" }
{ "id": "ib_3", "kind": "verify_failed", "section": "needs_you", "targetKind": "task", "targetId": "k_1", "count": 1,
  "title": "Fix pager", "context": "T1 · tests still red" }
{ "id": "ib_4", "kind": "budget_paused", "section": "needs_you", "targetKind": "task", "targetId": "k_1", "count": 1,
  "title": "Fix pager", "context": "$4.80 / $5.00" }
{ "id": "ib_5", "kind": "run_stalled", "section": "needs_you", "targetKind": "run", "targetId": "r_1", "count": 1,
  "title": "Nightly", "context": "running · T1 · waiting for capacity" }
{ "id": "ib_6", "kind": "permission", "section": "needs_you", "targetKind": "session", "targetId": "s_1", "count": 2,
  "title": "Release prep", "context": "Bash" }
{ "id": "ib_7", "kind": "question", "section": "needs_you", "targetKind": "session", "targetId": "s_2", "count": 1,
  "title": "Asker", "context": "Which branch?" }
{ "id": "ib_8", "kind": "done", "section": "review", "targetKind": "session", "targetId": "s_3", "count": 4,
  "title": "Fix pager", "context": "" }
```

### Sections

Computed server-side from `kind` (`sectionOf` in `inbox.ts`):

- **`review`**: `task_review`, `done`.
- **`fyi`**: `ticket_reply`, `ticket_confirmed`, `ticket_auto_closed`, `usage_reset`, `headroom_wait`, `orphan_process`.
- **`needs_you`**: every other kind (all push kinds, `limit_*`, `cli_*`, `run_stalled`).

"Working" (running sessions and runs) is not an inbox row; the client builds it from the
session and run lists.

## Kinds

| Kind | Push | Notes |
|------|------|-------|
| `permission` | yes | Session needs an approval (TTL 120 s) |
| `question` | yes | Session asked a question |
| `ticket_awaiting_approval` | yes | A ticket was filed (state `proposed`) |
| `ticket_still_broken` | yes | A ticket in `ready_for_review` was marked still broken |
| `ticket_urgent` | yes | A collaborator asked for priority `urgent` through the bot's `ticket.urgent` socket op (discord-socket.md; `requestUrgent` in `tickets.ts`; stacks per ticket; only the first request while the row is open pushes). Done when the owner sets any priority (`POST /tickets/:id/priority`) or the ticket closes. Not raised when the ticket is already urgent |
| `merge_ready` | yes | Merge queue item waits for the owner |
| `merge_bounced` | yes | Rebase or tests failed |
| `limit_paused` | yes | Usage limit hit |
| `limit_gave_up` | yes | Continue-after-limit ran out of attempts |
| `budget_paused` | yes | A task (`targetKind` `task`) hit its spend cap: work is paused, never killed; raise it with `POST /governor/budget`. (The old day-budget item, `system`/`budget-day`, no longer exists; the daemon resolves any left open at startup) ([proposal 78](../proposals/78-orchestration-graph-and-loop.md) O1) |
| `headroom_wait` | no | A queued start has waited over 5 minutes for box headroom (`system`, `governor`) |
| `orphan_process` | no | A process in the daemon cgroup whose parent left it, at least 1 h old, averaging at least 50% of one core over 10 min (`system`, `orphan:<pid>:<start ticks>`; `projectId` when its `CLAUDE_CODE_SESSION_ID` maps to a session). One row per process, never raised again once it exists (open or done); done when the process exits. Details (comm, CPU, RSS) are in `GET /governor` `orphans[]`, matched by `inboxTargetId`. Nothing is killed ([proposal 80](../proposals/80-governor-memory-signal-and-usage.md) G2, session-rest.md) |
| `run_stalled` | no | A run step has been deferred for over 10 minutes (`run`, the run id); resolved when the run finishes or is cancelled ([proposal 78](../proposals/78-orchestration-graph-and-loop.md) O2) |
| `verify_failed` | yes | A run step's verification gate gave up: still failing after the maximum cycles, or it could not run (`task`, the step's task id; `VIBE_VERIFY_MAX_CYCLES`, default 3). Budget exhaustion mid-verification raises `budget_paused` instead ([proposal 78](../proposals/78-orchestration-graph-and-loop.md) O3) |
| `cli_permission` | yes | A `claude` CLI session outside the daemon waits for an approval (answered in its terminal) |
| `cli_question` | yes | Same, for a question or dialog |
| `system_alert` | yes | Box problem (`targetId` `system`), the ticket files size warning (`targetId` `ticket_files`), or a daemon SDK query stopped for using a model API key instead of the Claude subscription (`targetId` `api-key-billing`; stacks per block; details in the audit log as `session.blocked_api_key`, [ADR 0037](../decisions/0037-subscription-only-no-model-api-keys.md)), or a new device (`targetId` `device-paired`; stacks; title "A new device was paired", no device name; pushed even while focused; [security.md](../security.md) #48) |
| `done` | no | Turn finished |
| `task_review` | no | |
| `cli_waiting` | no | A CLI session has been idle waiting for a reply |
| `limit_continued` | no | The daemon resumed a paused session after the limit reset |
| `usage_reset` | no | |
| `ticket_reply` | no | A collaborator wrote on a ticket (stacks per ticket) |
| `ticket_confirmed`, `ticket_auto_closed` | no | A non-owner confirmed a ticket / the 3-day auto-close closed it |

Pushes use TTL 1 h except `permission` and `cli_permission` (120 s). **No push for the
owner's own actions**, such as an action taken in the app or from the owner's Discord
ID. The row may still be written. `notify()` takes `push: false` for this: the row is
written and broadcast, no push is sent (default `true`). The ticket kinds apply the rule
as follows: for a push kind, the row is still written with `push: false`; a feed kind is
not written at all.

Targets today: session kinds (`permission`, `question`, `done`, `limit_*`, `cli_*`) point
at the `session`; `merge_*` at the `merge` queue item; `task_review` at the `task`;
`system_alert` (`targetId` `system`, `ticket_files` for the ticket files size warning,
see [discord-socket.md](./discord-socket.md), `api-key-billing` for a blocked model API key, or `device-paired` for a new device) and `usage_reset` (`targetId` `usage`) at
`system` with no project; `orphan_process` at `system` (`orphan:<pid>:<start ticks>`), with the
project when attributed. The `ticket_*` kinds point at the `ticket`: `targetId` is the
ticket's integer id as a string, `projectId` its project. They are raised by the ticket
code itself (`tickets.ts`), so Discord socket ops and the app's routes both produce them:
`ticket_awaiting_approval` when a ticket is created in state `proposed`, and done when the
ticket leaves `proposed` and `in_review`; `ticket_still_broken` on the `still_broken`
transition, done when the ticket leaves `in_progress`; `ticket_reply` for a `message` event
whose author has the `collaborator` role (not a duplicate mirror, `note` or edit);
`ticket_confirmed` when a non-owner confirms; `ticket_auto_closed` on the 3-day auto-close.
When a ticket reaches any terminal state (including `merged` and `force_close`) every other
open row of that ticket goes done, and the `ticket_confirmed` or `ticket_auto_closed` row
raised by that very change stays. Owner's own action: if the actor (or the message author)
is the owner (`owner` role in the Discord server, or the app), a push kind is still written
but sends no push, and a feed kind is not written. Several permission or question prompts waiting at once stack on one
row (`count`); it goes done when the last one is settled.

## `notify()` rules

Called as `notify(db, {kind, projectId, target})`.

1. Find an unresolved row (`doneAt` null) with the same `targetKind`, `targetId` and
   `kind`. If found, add 1 to `count`, set `updatedAt`, clear `readAt` and `snoozedUntil`.
   Otherwise insert.
2. Broadcast `inbox.upsert` on `/events`.
3. If the kind is in the push set and no client currently reports focus, send the push.
   See [focus](#focus-and-suppression). One exception: the new-device alert
   (`system_alert`, `device-paired`) is pushed even while a client is focused, since that
   client may not be the owner's.

## Push payload

FCM `data`, content-free:

```json
{ "type": "permission", "inboxId": "ib_123", "target": "session", "targetId": "s_456" }
```

`type` is the kind. The daemon also keeps sending `sessionId` for one release, for old
app builds, whenever the caller has a session id: session targets (`sessionId` =
`targetId`), and merge, task and limit targets whose old payload carried the author or
paused session. System rows have none. No titles or text ever go in the payload. The
phone then calls `GET /inbox/:id` for display
text. If the daemon is unreachable it shows generic text per kind ("VibeMobile needs
you").

## REST

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/inbox?state=&project=&before=&limit=` | List with `title` and `context` joined per row, newest `updatedAt` first (default 100, max 200). `before` is an ISO `updatedAt` cursor. No `state` = every row. `400` for an unknown `state` or a bad `before` |
| `GET` | `/inbox/:id` | One row, with `title` and `context` like the list. `404` if purged |
| `POST` | `/inbox/:id/read` | Set `readAt`. `204` |
| `POST` | `/inbox/:id/done` | Set `doneAt`. `204` |
| `POST` | `/inbox/:id/snooze` | `{until}` (ISO with a four-digit year, in the future, else `400`). Hides the row until then. `204` |

`state` values: **open** = `doneAt` null and not currently snoozed (`snoozedUntil` null or
past). **snoozed** = `doneAt` null and `snoozedUntil` in the future. **unread** = open and
`readAt` null. **done** = `doneAt` set. The `404` also covers `read`, `done` and `snooze`
for an unknown id; `read` and `snooze` on a row that is already done return `409` and
broadcast nothing (`done` on a done row is a no-op `204`). `read`, `done` and `snooze` broadcast on `/events`: `read` and
`snooze` as `inbox.upsert` (the row carries `readAt` / `snoozedUntil`; a client hides a
snoozed row itself), `done` as `inbox.remove`.

Answers still use the existing routes (`POST /sessions/:id/permission`,
`/sessions/:id/dialog`). The inbox does not add a second answer path.

## Lifecycle

- **Auto-done.** When the target resolves, the daemon sets `doneAt` and sends
  `inbox.remove`: permission or question answered, merge approved or rejected, ticket
  moved on.
- **Snooze.** At `snoozedUntil` the row returns as unread (`snoozedUntil` and `readAt`
  cleared, `updatedAt` bumped to the wake time) and an `inbox.upsert` is sent. No push.
  The daemon checks once a minute.
- **Auto-done points today.** Ticket kinds: see Targets today. `permission`: the last waiting request is answered,
  denied, times out, is flushed by switching to auto mode, or the session stops.
  `question`: the last waiting AskUserQuestion / plan dialog is answered or cancelled.
  `merge_ready`: rejected (and every row of that merge when approved). `ticket_reply`: none;
  a collaborator reply on a ticket that is already closed or merged still opens the row, and
  the owner clears it. The ticket files size warning (`system_alert`, `ticket_files`) is not
  raised again while any row for it exists, open or done; after a `done` it returns only
  once the purge has removed the row (30 days). `orphan_process`: the process exits (checked every
  30 s, and after a daemon restart; a sample whose `cgroup.procs` read fails or is empty resolves nothing); a row is never raised twice for the same process. Other kinds have no auto-done yet; the owner
  clears them with `done`.
- **Owner's own reject.** Rejecting a merge from the app resolves its `merge_ready` row
  and writes no `merge_bounced` row, so no push. A bounce the owner did not cause (rebase
  conflict, failed tests, internal error) resolves `merge_ready` and writes `merge_bounced`.
  A target-moved requeue at approve time also resolves `merge_ready`; the retest raises a
  fresh one.
- **Startup.** On daemon start, open `session` rows of kind `permission` and `question`
  are marked done: no gate or dialog survives a restart. `cli_*` rows stay, since a CLI
  session outside the daemon can outlive the daemon.
- **CLI mirror.** A `cli_*` row is written even while the phone mirrors that CLI session;
  the focus check decides the push. Only a session the daemon itself runs is skipped
  (it notifies for itself).
- **Purge.** Rows done for more than 30 days are deleted.
- **Read** on one device clears it everywhere (via `inbox.upsert` with `readAt` set).

## Events WebSocket

`GET /events` (upgrade), authenticated like `/session/:id`: the bearer hook runs on the
upgrade request, so a missing or bad token is refused with `401` before any socket
exists (the same rejection every WebSocket route gives). It carries **ids, kinds and
counts only**. A plain `GET /events` (no upgrade) is still the audit-log read; both
are one route. A client frame over 256 bytes closes the socket (`1009`); malformed JSON
and unknown frames are ignored. Revoking a device closes its socket `4401`, like the
other sockets. The server pings every 15 s and drops a socket that stops answering.

| Direction | Frame | Meaning |
|-----------|-------|---------|
| server → client | `{"t":"inbox.upsert","item":{<row>}}` | Row created, stacked, read, or un-snoozed |
| server → client | `{"t":"inbox.remove","id":"ib_123"}` | Row done or purged |
| client → server | `{"t":"focus","focused":true}` | App or window gained or lost focus |

On connect the server sends no backlog; the client calls `GET /inbox?state=open` first,
then applies frames. On reconnect it refetches.

### Focus and suppression

A push is skipped only while at least one connected client's last `focus` frame said
`focused: true` (never for the `device-paired` alert). A socket that closes counts as unfocused. No sockets, or no `focus`
frame yet, means **send** (fail open). This replaces the old "any socket attached"
check.

## Client behavior

- **Android channels** (step A3): `vibe_approvals` Approvals & questions (`permission`,
  `question`, `cli_permission`, `cli_question`), `vibe_tickets` Tickets
  (`ticket_awaiting_approval`, `ticket_still_broken`, `ticket_urgent`), `vibe_merges`
  Merges (`merge_ready`, `merge_bounced`), `vibe_system` System (`system_alert`,
  `limit_paused`, `limit_gave_up`). A feed-only or unknown kind that arrives as a push goes
  to System. The channels are created at startup and the old `vibe_prompts` and
  `vibe_done` are deleted. Muting is in OS settings only; there is no in-app mute screen.
- **Push text.** On a push with `inboxId` the phone calls `GET /inbox/:id` (4 s timeout).
  A `404`, or a row with `doneAt` set, shows nothing and cancels a notification already
  shown. A session row's `GET /sessions/:id/pending` then supplies the detail: the
  command or the choices, with Approve / Deny or the choices as buttons (a single,
  single-select question only, at most three choices), or the session's title for
  other kinds. A `permission` row only takes a permission request and a `question` row
  only a question, so a request of the other kind never stands in for it; none of the
  right kind (answered or timed out) shows nothing.
  A `ticket` row's title is the ticket's own, from `GET /tickets/:id` (same 4 s timeout; the
  id must match the id rule below and is percent-encoded).
  If the daemon is unreachable or slow, the text is generic: title "VibeMobile needs
  you", body the kind's phrase (the Inbox row text). A push without `inboxId` (an old
  daemon) behaves as before A3.
- **Notification id.** One notification per inbox row: id = FNV-1a of `inbox:<inboxId>`
  (31 bit, the same in every isolate). A stacked or repeated push updates it in place; a
  row stacked more than once shows `(×N)` in the body. When several requests wait on one
  row, the note shows one and its buttons act on it: the first request not yet shown
  for that row, else the first. So a re-toast after a stack shows the newest unseen
  request. After a button answers a request, the app refetches `/pending` and re-renders
  the row's note with the next request; it cancels only when none is left (or the row
  is done).
- **New-device alert.** `device-paired` is the exception to the two rules above: any paired
  device, the new one included, can mark the row done. The phone shows it from the push alone
  (no fetch) under an id of its own per alert, so no row change cancels it and a second new
  device raises a second notification. A tap opens Paired devices.
- **Foreground prompt notes.** A phone in the foreground with a prompt in an off-screen
  session raises a local note itself. If the session's open inbox row is already held,
  the note is the row's (`inboxNoteId`, so a later push replaces it in place).
  Otherwise it is row-less, under FNV-1a of the request id. A row note that carries
  that request cancels the row-less one, and removing or reading the row, or answering
  the request, cancels it too.
- **Ids.** Ids from a push or a notification payload (`inboxId`, `targetId`,
  `sessionId`, request ids, project id) must match `^[A-Za-z0-9_-]{1,128}$`. A push
  with an id that does not is handled as if the id were absent (the old or generic
  path); a notification payload with one is ignored. `target` must be one of the five
  target kinds. Every id in a REST path is percent-encoded.
- **Cancel.** A live `inbox.remove`, or a live `inbox.upsert` that shows the row read,
  done or snoozed, cancels its notification on the phone and the desktop, so reading a
  row anywhere clears it everywhere (while the app has its `/events` socket open).
- **Tap.** A tap fetches the row (3 s timeout; the payload's own copy is used if that
  fails), opens the target with the Inbox's own helper (`openInboxTarget`: session opens
  chat or terminal; `ticket` the ticket detail (fetched by id); `merge` and `task` the
  project's Tasks; `system` Usage or Server health; anything else the project) and calls `POST /inbox/:id/read`. A cold-start tap
  is held until the app has started and its shell is up (up to 3 s). Buttons answer
  through `POST /sessions/:id/permission` and `/dialog` without opening the app; the
  daemon marks the row done.
- **Desktop:** no FCM. A toast is raised only from a **live** `inbox.upsert` frame (never
  from the initial fetch or a reconnect refetch) when all hold: the kind is a push kind
  (the push set in the kinds table), the row is unread and open, it is new or stacked (no
  copy held before, or `count` went up, or `updatedAt` is newer), the previous copy was
  not snoozed (a snooze waking up sends no push, so it makes no toast; the client keeps
  the snoozed copy it saw to recognise the wake), and the window is not focused (the focus the Inbox client reports; see below). Text, buttons, id and cancel
  are the phone's. A body tap first raises and focuses the window (restored if
  minimised, shown, focused; Approve / Deny and the choices never raise it, they answer in
  place), then opens the workspace tab for the session (the Inbox screen's
  session rows do the same), not a pushed `ChatScreen`; a project target shows the
  Projects page. Toasts have Approve / Deny or the choices (Windows and Linux plugin
  actions; the Windows button carries the whole payload with its action id, since that
  platform returns only the button's arguments). The old chat-driven desktop toasts are
  gone; the chat's in-memory attention flag still outlines a workspace tab. On the
  phone, see foreground prompt notes above; a backgrounded phone gets the push alone.
- **Inbox screen:** replaces Live. Sections by state (proposal 79 U1b): **Needs you**,
  **In review**, **FYI**, **Working**, then the snoozed rows behind a count; or the same
  rows by project. Desktop badge counts unread Inbox rows.

### Inbox screen details (app, steps A2 and 79 U1b)

- **Connection.** Started once the app is paired (the app root), stopped on sign-out.
  The client opens `/events`, buffers frames, fetches `GET /inbox?state=open`, applies
  the buffered frames on top, then applies live ones. It also fetches
  `GET /inbox?state=snoozed` for the Snoozed count (a failure there leaves the count empty,
  not offline) and keeps that list current from the same frames. A socket that closes goes
  **offline** (the last list stays, with an "Offline" hint) and the client reconnects
  with the same backoff as the session sockets, refetching each time. A refused token
  (close code 4401) stops the retries.
- **Frames.** `inbox.upsert` replaces by `id` or inserts an unknown id; a row that is
  done or snoozed in the future is dropped from the open list instead. `inbox.remove`
  drops by `id`. A copy with an older `updatedAt` than the one held is ignored, and a
  duplicate frame changes nothing.
- **Focus frame.** Sent on every connect with the current state, then whenever the app
  lifecycle changes: `resumed` is `focused: true`; `inactive`, `hidden` and `paused` are
  `false`. Only changes are sent. On Windows and Linux the app lifecycle does not track
  window focus reliably, so the focus comes from the `window_manager` plugin instead: the
  initial value is `isFocused()` (unknown means focused), then focus is `true` and blur and
  minimise are `false` (a restore alone is not focus: the OS may refuse the foreground).
  A focus event that arrives while the initial `isFocused()` is pending wins over its
  result. If the plugin fails to start, the lifecycle path is used. The phone keeps the
  lifecycle path.
- **Sections.** From the row's `section` (computed from `kind` when absent, like
  `sectionOf`). Labels reuse the Runs lanes (`Lane` in the app): **Needs you** (permissions
  first, then the oldest `createdAt` first; empty shows "Nothing needs you"), **In review**
  (newest first, folds), **FYI** (newest first, collapsed; **Clear all** sends `done` for
  each FYI row shown, there is no bulk route), **Working** (one line, "N sessions, M runs",
  from the app's live sessions and `GET /runs` with state `running`; expands to the list),
  **Snoozed · N** (expands to the snoozed rows, which only open their target).
- **Filters.** By state / By project toggle; a project filter (multi-select, "General" =
  no project) and a section filter. Nothing is saved.
- **Row text.** Line 1: kind icon and `title` (a live chat title wins for a session; empty
  `title` falls back to the session's title, else the kind's phrase). Line 2: project chip,
  a short kind label, then `context` (a ticket author that is a Discord id shows as
  "Discord user …1234", `owner` as "You"), then `×N` when `count` is above 1. Age as `now`,
  `5m`, `3h`, `2d`. Unread rows are bold with a red icon. `title` and `context` are
  untrusted: invisible and bidi characters and newlines are stripped, and they render as
  plain text only.
- **Primary action** (Needs-you rows, inline and in the peek), each through the target's
  own route: `permission` Allow / Deny (the session's first waiting request, from
  `/pending`); `question` Answer (opens the session); `ticket_awaiting_approval` Approve
  (`POST /tickets/:id/state` `approved`); `merge_ready` Merge (fetches the project's merge
  queue, confirms the tested commit, then approves that sha); `budget_paused` Raise (asks
  for a cap above the current one, `POST /governor/budget`, then marks the row done, since
  the daemon does not resolve it on a raise).
- **Phone.** One column. Swipe right = Done, left = Snooze 1 hour (the row leaves at once
  and returns if the call fails). Tap = `read` and a bottom-sheet peek with the full
  context and every action (primary, Open, Done, Snooze 1 hour, Until tomorrow).
- **Desktop** (840 px and wider). List left, the selected row's peek right. J / K move
  the selection, E done, H snooze 1 hour (both select the next row), Enter opens, Space
  peeks in a sheet. A click selects and marks read. No swipe.
- **Open** = `read`, then open the target: session opens the chat or terminal
  (the daemon is asked if the app's session list lacks it); `merge` and `task` open the
  project's Tasks panel; `system` opens Usage for `usage_reset`, else Server health;
  `ticket` opens the ticket detail; anything else selects the project. The row menu
  has Open, Done, Snooze 1 hour and Snooze until tomorrow 9:00 (local time, sent as UTC
  ISO). Done and snooze update the list at once and roll back, with a snackbar, if the
  call fails. A `404` means the row was purged: it stays gone and no error shows. A row
  already read is not marked again.
- **Badge.** Counts open rows with `readAt` null, on the phone's Inbox slot and the
  desktop rail's Inbox item. The workspace tab outline for a finished or blocked chat
  still comes from the in-memory attention flag and is not an inbox feature.
- **By project.** Rows with no project form "General"; a project missing from the project
  list forms "Unknown project". Groups are ordered by their newest row, rows newest first.
