# ADR 0033 — Inbox and push targets: one notify path, one global events socket

**Status:** Proposed (2026-12-10). Extends [ADR 0013](0013-push-notifications.md)
(content-free push). Implements decisions Q3–Q8 and gaps G3/G4 of
[proposal 75](../proposals/75-project-management-and-notifications.md). Wire format:
[protocol inbox](../protocols/inbox.md).

## Context

Push today is `notifyDevices(db, type, sessionId)` (`push.ts`). The FCM data is
`{type, sessionId}`, content-free, with a TTL of 120 s for permission requests and 1 h
for everything else. Four problems:

1. **No history.** A push that is missed or swiped away is gone. There is no list of
   "things that need me", no snooze, and no "turn done" record.
2. **Suppression is too coarse.** Session pushes are skipped whenever
   `this.sockets.size === 0` is false, meaning any client socket is attached to that
   session, even if the app is in the background or the window is unfocused.
3. **Session-only targets.** The payload carries only a `sessionId`. Tickets, tasks and
   merges (all coming from proposal 75) have no way to be a push target.
4. **No global channel.** The only sockets are `/session/:id`, `/session/:id/tty` and
   `/pty/:id`. Attention state lives in client memory (desktop only), so a read on one
   device never clears another. Android has two channels (`vibe_prompts`, `vibe_done`).
   Desktop has no FCM; its toasts come from local code, have no actions, and a tap
   opens a pushed `ChatScreen` route instead of a workspace tab.

Callers of `notifyDevices` are spread over `claude.ts`, `native.ts`, `limit.ts`,
`usage.ts`, `merge-queue.ts`, `tasks.ts`, `hook.ts` and `system.ts`.

## Decision

1. **`inbox` table.** Columns: `id`, `kind`, `project_id`, `target_kind`
   (`session|ticket|task|merge|system`), `target_id`, `count`, `created_at`,
   `updated_at`, `read_at`, `done_at`, `snoozed_until`. Added to the `SCHEMA` string
   with `CREATE TABLE IF NOT EXISTS`, as other tables are.
2. **One function, `notify(db, {kind, projectId, target})`** in a new `inbox.ts`. It
   writes or stacks the row (same target and kind, not yet done: bump `count` and
   `updated_at`, mark unread) and then sends the push if the kind is in the push set.
   It replaces every direct `notifyDevices` call.
3. **Push set** (these also appear in the feed): `permission`, `question`,
   `cli_permission`, `cli_question`, `ticket_awaiting_approval`, `ticket_still_broken`,
   `ticket_urgent`, `merge_ready`, `merge_bounced`, `limit_paused`, `limit_gave_up`,
   `system_alert`. **Feed-only** (row, no push): `done`, `task_review`, `cli_waiting`,
   `limit_continued`, `usage_reset`, `ticket_reply`, `ticket_confirmed`,
   `ticket_auto_closed`. (The `cli_*`, `limit_continued` and `limit_gave_up` split is the
   owner's decision of 2026-12-10: the CLI prompts and a given-up continuation need
   the owner; a successful continuation and an idle CLI do not.) Actions the owner took themselves (from the app, or from the owner's
   Discord ID) never push.
4. **Suppression by focus, not by socket.** A push is skipped only while some client
   reports `focused: true` on the events socket. Unknown or no report means send (fail
   open). This replaces the `sockets.size` check.
5. **Payload.** FCM data becomes `{type, inboxId, target, targetId}`. Still no content.
   The phone calls `GET /inbox/:id` for the text and shows generic fallback text if the
   daemon is unreachable.
6. **Routes.** `GET /inbox` (filters `state`, `project`, `before`), `GET /inbox/:id`,
   `POST /inbox/:id/read`, `/done`, `/snooze {until}`. A row goes **auto-done** when its
   target resolves (permission answered, merge approved or rejected, ticket moved on).
   Done rows are purged after 30 days. A snoozed row returns as unread with no push.
7. **Global events WebSocket `/events`**, authenticated like the other routes. Server to
   client: `inbox.upsert`, `inbox.remove`. Client to server: `focus`. Read or done on one
   device clears the row on all.
8. **Channels and desktop.** Android channels are per group: Approvals & questions,
   Tickets, Merges, System. Muting is done in OS settings; there is no in-app mute screen.
   On desktop, a push-kind item arriving over `/events` while the window is unfocused
   raises a Windows toast. Tapping it opens the workspace tab for the target, not a
   pushed `ChatScreen`. Permission and question toasts carry Approve, Deny or answer
   actions that call the existing REST answer routes.
9. **Client.** The Live entry becomes **Inbox**: a phone bottom-bar slot and a desktop
   rail item. The desktop badge moves from Workspace to Inbox. Sections: **Needs you**
   (grouped by project), then **Running sessions**.

## Consequences

- Cross-cutting: every `notifyDevices` caller changes to `notify`. Do it in one pass so
  no path keeps the old suppression rule. `notifyDevices` stays an internal helper of
  `inbox.ts`.
- New WebSocket endpoint and a new table. `migrate()` needs no guard, since the table is
  new and `IF NOT EXISTS` is idempotent.
- Old app builds that expect `{type, sessionId}` get `target=session` and
  `targetId=sessionId`; keep sending `sessionId` for session targets for one release.
- Android channel IDs change from two to four. Existing users' channel settings for
  `vibe_prompts` and `vibe_done` do not carry over.
- **Security.** `/events` carries only ids, kinds and counts, never message text,
  prompts, file paths or ticket bodies. Content stays behind the REST routes, which
  need the device bearer token. `/events` uses the same auth as the other sockets, with
  no new trust path and no new ingress (`tailscale serve` stays the only one, ADR 0005).
  The focus ping can only suppress a push; a lying client can hide its own pushes but
  nothing else.
- Fail-open suppression means occasional duplicate alerts (push plus in-app) rather
  than a missed approval.

## Alternatives rejected

- **Derived feed, no table.** Compute the feed from session, ticket and merge state.
  Gives no history, no snooze, and no "turn done" item, since that state is not stored.
- **Title in the push payload.** Puts content on FCM and the lock screen, breaking
  ADR 0013.
- **In-app mute settings.** Per-kind toggles duplicate Android channels and need a
  settings screen and sync. OS channels cover it.
- **Separate Inbox nav entry beside Live.** Two lists of overlapping things; folding
  Live into Inbox keeps one place to look.
