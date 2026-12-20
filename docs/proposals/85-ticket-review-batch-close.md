# 85 — Ticket review and batch close

**Status:** accepted 2026-12-20 (owner request; questions answered the same day, all recommended options).
Builds on [76](76-ticket-trail-and-review.md) (ticket trail; T4 review view stays separate) and the C2/G2 owner
routes and peer tools ([discord-socket.md](../protocols/discord-socket.md) "App REST (owner actions)").

## Why
Sessions call the vibe-peers `resolve_ticket` tool when a ticket's work is built. Today that only sets
`tickets.built_at`, and the app shows "Built, awaiting your review" only in `in_progress`. Most tickets sit in
`approved`, so the flag is invisible. The flag carries no evidence. State changes go one ticket at a time.
The owner reviews and closes every ticket himself (no auto-close by agents), but wants it fast.

## What exists (checked 2026-12-20)
- Daemon: `tickets.ts` (transition table `RULES`, `changeState`, which clears `built_at` on every state change),
  `peer-tools.ts` `resolveTicket` (approved and in_progress only, refused in plan mode and cross-project, refuses
  if already flagged), `ticket-owner-routes.ts` `POST /tickets/:id/state` (one ticket, emits `ticket.state` to the
  bot), `ticket-routes.ts` list rows (no built field) and detail (`builtAt`).
- App: `TicketRow` (no built field), `TicketDetail.built`, the chip at `ticket_detail_screen.dart` (in_progress
  only), `ticket_list_panel.dart` (one rejected filter, no selection), and event labels in `ticket.dart:273`.
- Prior art: bulk select and act on a list is the standard pattern (GitHub notifications, Linear, Gmail).
  Nothing to adopt beyond the pattern. Long-press to select on Android, and checkboxes and shift-click on desktop.

## Decisions (owner, 2026-12-20)
1. **New op `close_built`** (owner only): from `approved`, `in_progress` or `ready_for_review` to
   `done_confirmed`. It is allowed **only when `built_at` is set**. It sends the same Discord event
   (`ticket.state`, state `done_confirmed`) as `confirmed`. Its ticket event label is `close_built`, so the
   record shows the owner closed it as built. Not `force_close`: the record must keep the decision.
2. **Send for review** in batch: the `ready_for_review` rule gains `approved` as a from-state (owner only). The
   reporter is asked to confirm, and the existing 3-day auto-close applies.
3. `resolve_ticket` is also allowed in `ready_for_review`. State changes still clear the flag.
4. **Not done** clears `built_at` and the note only. No state change and no Discord event.
5. A second `resolve_ticket` **replaces** the note and refreshes `built_at`.
6. Batch scope is one project, at most 100 ids per call.
7. One-tap **Close** on the built chip.
8. Discord gets one message per ticket, the same as closing one by one.

## API contract (daemon A and app B build against this)
**Schema:** `tickets.built_note TEXT` (null when unset; cleared wherever `built_at` is cleared: `changeState`,
`mergeTickets`, not-done).

**Peer tool** `resolve_ticket({ number, note? })`:
- `note` is an optional string, trimmed, at most 1,000 chars (longer is refused, not cut).
- Allowed in `approved`, `in_progress` and `ready_for_review`.
- Sets `built_at = now` and `built_note = note ?? null`, replacing any earlier note.
- Writes ticket event `built` (author: the session id; body: the note) and audit `ticket.resolve`.
- Never a state change, never a Discord event. Plan-mode and cross-project refusals are unchanged.

**Read:**
- List rows (`GET /projects/:id/tickets`, search) gain `builtAt: string | null`.
- Detail gains `builtNote: string | null`. `builtAt` already exists.
- `GET /tickets/counts` (if per-project counts exist there) gains `built: n` per project: open tickets with
  `built_at` set.

**Owner routes** (device bearer, same as `POST /tickets/:id/state`):
- `POST /tickets/:id/state` accepts `op: "close_built"`. It returns 409 `not_built` when `built_at` is null, and
  409 `bad_transition` from a wrong state.
- `POST /tickets/:id/built/clear` clears the flag and note. It writes ticket event `built_cleared` (author
  `owner-app`) and audit `ticket.built_clear`. It returns `{ ok: true }`, or 409 `not_built` when there was no
  flag.
- `POST /projects/:id/tickets/batch` with body `{ action: "close" | "send_review" | "not_done", ids: number[] }`
  (1–100 unique ticket ids). Responses:
  - 400 for a bad body.
  - 404 when the project is unknown.
  - Otherwise 200 `{ results: [{ id, ok: true, state } | { id, ok: false, error }] }`, in request order.
- What each batch action does:
  - `close`: `ready_for_review` uses `confirmed`; other states use `close_built`. An unbuilt ticket not in
    `ready_for_review` gives `error: "not_built"`.
  - `send_review`: the `ready_for_review` op.
  - `not_done`: the clear above (state unchanged).
- How the batch runs:
  - Each id runs the same code path as the single route, one ticket at a time: `changeState`, `logEvent`,
    `emitState`, the same Inbox settle and raise.
  - One ticket failing never stops the others.
  - Errors per ticket: `not_found` (unknown id, or another project's), `bad_transition`, `not_built`,
    `forbidden`.
  - One extra audit `ticket.batch` records `<projectId>:<action>:<ok>/<total>`.

## App (B)
- **Chip:** "Built — awaiting your review" shows on any open state with a flag, not only in_progress. Under it:
  - the evidence note, as plain text (untrusted, never markdown links that auto-open);
  - a **Close** button, which calls `close_built`, or `confirmed` in ready_for_review;
  - **Not done**, which clears the flag.
- **List:**
  - a small built badge on the row;
  - a "Built — awaiting review (n)" filter chip that shows only flagged open tickets.
- **Multi-select:**
  - Starting it: long-press a row on the phone; a checkbox on hover or click, with shift-click ranges, on
    desktop.
  - While selecting: a top bar with the count, "Select all in this filter", **Close as done**, **Send for
    review** and **Not done**.
  - After an action: a results sheet lists any per-ticket failures with their reasons. Successes drop out of
    the selection. The list refreshes.
- **Event labels:** `close_built` → "closed it as built", `built` → "marked it built", `built_cleared` →
  "marked it not done".
- **Confirm dialog** before **Close as done** on more than 1 ticket (it messages each reporter).

## Steps
- **A daemon** (branch `feat/85-tickets-daemon`): schema and migration, `close_built` rule and `not_built`
  check, `ready_for_review` from `approved`, `resolve_ticket` note and states, read fields, the clear route, the
  batch route.
  - Tests: every contract line above, including a partial failure (mixed project ids and states), the Discord
    events count equal to successes, a note over 1,000 chars refused, plan mode and cross-project still refused,
    and the note cleared on state change and on merge.
  - Docs: `discord-socket.md` (states table, owner routes, peer tools) and `security.md` (ticket rows).
  - `reviewer` pass (owner auth, batch state change).
- **B app** (branch `feat/85-tickets-app`): everything in "App" above, against the contract.
  - Widget tests: chip on approved, filter count, selection and batch bar, results sheet with a failure, and
    event labels.
  - B can use a fake API until A merges, then is checked against a running daemon.
- **Deploy:** merge A, then B, then restart the daemon last. App release after.

## Case against / risks
- `close_built` adds a second road to `done_confirmed`. That is acceptable because it needs the built flag,
  and the label keeps the record distinct.
- A 100-ticket batch is 100 Discord messages. The bot already queues sends (outbox). Watch for rate limits on
  the first big batch.
- The evidence note is agent-written text shown to the owner. It is rendered as plain text and treated as
  data, never as instructions or links that run anything.
