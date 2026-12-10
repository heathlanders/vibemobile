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
| `projectId` | string\|null | Groups the "Needs you" section |
| `targetKind` | `session`\|`ticket`\|`task`\|`merge`\|`system` | What the row points at |
| `targetId` | string | Id within that kind |
| `count` | int | Stacking: how many times this kind fired for this target |
| `createdAt`, `updatedAt` | ISO | `updatedAt` bumps on every stack |
| `readAt`, `doneAt`, `snoozedUntil` | ISO\|null | State; see [lifecycle](#lifecycle) |

Rows hold no message text. The client builds display text from `kind`, `targetKind`
and the target's own REST data (session title, ticket title, and so on).

## Kinds

| Kind | Push | Notes |
|------|------|-------|
| `permission` | yes | Session needs an approval (TTL 120 s) |
| `question` | yes | Session asked a question |
| `ticket_awaiting_approval` | yes | |
| `ticket_still_broken` | yes | |
| `ticket_urgent` | yes | |
| `merge_ready` | yes | Merge queue item waits for the owner |
| `merge_bounced` | yes | Rebase or tests failed |
| `limit_paused` | yes | Usage limit hit |
| `system_alert` | yes | |
| `done` | no | Turn finished |
| `task_review` | no | |
| `ticket_reply` | no | |
| `ticket_confirmed`, `ticket_auto_closed` | no | |
| `usage_reset` | no | |

Pushes use TTL 1 h except `permission`. **No push for the owner's own actions**, such
as an action taken in the app or from the owner's Discord ID. The row may still be
written.

## `notify()` rules

Called as `notify(db, {kind, projectId, target})`.

1. Find an unresolved row (`doneAt` null) with the same `targetKind`, `targetId` and
   `kind`. If found, add 1 to `count`, set `updatedAt`, clear `readAt` and `snoozedUntil`.
   Otherwise insert.
2. Broadcast `inbox.upsert` on `/events`.
3. If the kind is in the push set and no client currently reports focus, send the push.
   See [focus](#focus-and-suppression).

## Push payload

FCM `data`, content-free:

```json
{ "type": "permission", "inboxId": "ib_123", "target": "session", "targetId": "s_456" }
```

`type` is the kind. For session targets the daemon also keeps sending `sessionId` for
one release, for old app builds. The phone then calls `GET /inbox/:id` for display
text. If the daemon is unreachable it shows generic text per kind ("VibeMobile needs
you").

## REST

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/inbox?state=&project=&before=` | List, newest `updatedAt` first. `state`: `unread`, `open` (not done), `done`, `snoozed`. `before` is an ISO cursor |
| `GET` | `/inbox/:id` | One row. `404` if purged |
| `POST` | `/inbox/:id/read` | Set `readAt`. `204` |
| `POST` | `/inbox/:id/done` | Set `doneAt`. `204` |
| `POST` | `/inbox/:id/snooze` | `{until}` (ISO). Hides the row until then. `204` |

Answers still use the existing routes (`POST /sessions/:id/permission`,
`/sessions/:id/dialog`). The inbox does not add a second answer path.

## Lifecycle

- **Auto-done.** When the target resolves, the daemon sets `doneAt` and sends
  `inbox.remove`: permission or question answered, merge approved or rejected, ticket
  moved on.
- **Snooze.** At `snoozedUntil` the row returns as unread and an `inbox.upsert` is
  sent. No push.
- **Purge.** Rows done for more than 30 days are deleted.
- **Read** on one device clears it everywhere (via `inbox.upsert` with `readAt` set).

## Events WebSocket

`GET /events` (upgrade), authenticated like `/session/:id`. Same close codes as the
other sockets for bad or missing auth. It carries **ids, kinds and counts only**.

| Direction | Frame | Meaning |
|-----------|-------|---------|
| server → client | `{"t":"inbox.upsert","item":{<row>}}` | Row created, stacked, read, or un-snoozed |
| server → client | `{"t":"inbox.remove","id":"ib_123"}` | Row done or purged |
| client → server | `{"t":"focus","focused":true}` | App or window gained or lost focus |

On connect the server sends no backlog; the client calls `GET /inbox?state=open` first,
then applies frames. On reconnect it refetches.

### Focus and suppression

A push is skipped only while at least one connected client's last `focus` frame said
`focused: true`. A socket that closes counts as unfocused. No sockets, or no `focus`
frame yet, means **send** (fail open). This replaces the old "any socket attached"
check.

## Client behavior

- **Android channels:** Approvals & questions, Tickets, Merges, System. Muting is in OS
  settings only.
- **Desktop:** no FCM. When a push-kind item arrives over `/events` and the window is
  unfocused, show a Windows toast. Tap opens the workspace tab for `target`/`targetId`,
  not a pushed `ChatScreen`. `permission` and `question` toasts carry Approve, Deny or
  answer actions that call the REST answer routes above.
- **Inbox screen:** replaces Live. Sections: **Needs you** (grouped by project), then
  **Running sessions**. Desktop badge counts unread Inbox rows.
