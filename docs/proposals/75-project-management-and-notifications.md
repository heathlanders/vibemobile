# 75 — Project management and a notification centre in VibeMobile

**Status:** accepted 2026-12-10 (owner: build now, G12). Q1–Q12, G1–G11 and T2 decided by the
owner 2026-12-10. Amends 74 Q6 (Q2) and closes 74's channel question (Q10). Split out of
[74](74-discord-ticket-front-door.md). Decisions: [ADR 0033](../decisions/0033-inbox-and-push-targets.md)
(proposed). Build steps: PLAN.md Milestone "Tickets and Inbox".

## Why

Proposal 74 makes tickets arrive from Discord across several projects. The owner builds from
VibeMobile, so tickets have to be first-class there: one place that shows what is new, what
waits on the owner, and what is being built, across all projects. Tickets should work the same
whether they came from Discord or were filed in the app.

## What exists to build on

- **Notes** (31, 56, 57): per-project Inbox, `resolve_note`, "Build in chat".
- **Tasks** (65) + merge queue (ADR 0032): `ready → claimed → done`, worktree dispatch, phone
  approval of merges.
- **Live** entry on the phone rail (54): sessions that need the owner. Already a narrow
  notification centre.
- **FCM push**, **plan usage sidebar** (ADR 0020), **scheduled prompts** (ADR 0027).
- Proposal [64](64-swarm-and-prior-art-survey.md) O3 (needs-action vs FYI, presence mute) and
  O4 (reply from the notification): unbuilt, the core of the notification half of this
  proposal. O1 (lock-screen approvals) already exists in some form: notifications carry action
  buttons answered over REST (`push_service.dart` `_show` / `_onResponse`).
- Android notification channels: two today, "Approvals & questions" and "Finished turns"
  (`push_service.dart` `_show`). Desktop shows local notifications too (Windows init) but has
  no FCM.

Missing: tickets as an entity, and one feed across projects.

## What the client does today (scoped 2026-12-10)

- **Attention is client-side, in memory, desktop-only.** `chat_screen.dart` raises `done` /
  `needsInput` only when `!isMobile` and the chat is not visible. So the phone Live badge and
  its attention filter (`phone_panel.dart`) never fire. The phone learns everything from push.
  Nothing persists; phone and desktop don't share it.
- **Live:** phone lists `isLive && canOpen` sessions + attention. Desktop "Live" is the session
  switcher (live sessions only); its attention badge sits on Workspace. Data: `GET /sessions`
  on open / resume, no polling.
- **Push:** payload is content-free `{type, sessionId}` (`push.ts:68`); the phone builds the
  text (`push_note.dart`). Session kinds fire only when no client socket is attached. Also
  `task_review`, `merge_ready`, `merge_bounced`, `limit_paused`, `usage_reset`,
  `system_alert`. Tap opens a session only. No per-kind mute, no history.
- **Merge approval** reaches the phone only by push; no in-app badge. Tasks panel loads once.
- **Notes:** `notes(id, project_id, text, done, …)`; done is the only state.
- **Shells:** phone bottom bar is full (Home, Live, Search, Usage, You). Desktop rail has 9
  destinations incl. Live and Projects (dashboard with live counts per project).
- **`events` table** is an audit log (`kind, device_id, detail, ts`), not user-facing, no read
  state.

## Prior art (checked 2026-12-10, researcher)

| Product | What it does | Take |
|---|---|---|
| [Linear Inbox](https://linear.app/docs/inbox) / [Triage](https://linear.app/docs/triage) | Unread, snooze, delete; Priority tab splits needs-attention from rest; no notifications for your own actions. Triage: intake is an issue in a Triage state; Accept / Decline / Duplicate / Snooze | Inbox actions, Snooze, no self-notify |
| [GitHub notifications](https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications) | Mobile push only for mentions, assignments, review requests, deploy approvals; inbox grouped by repo, Done | Push whitelist, group by project |
| [Plane Intake](https://docs.plane.so/intake/overview) | Intake is a Triage state outside the workflow; Accept into a state. Mobile: stacked notifications, unread first (snippet only) | Stack rapid changes |
| [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control) | Two toggles: "actions required" and "Claude decides"; presence mutes pushes at the machine | Needs-action vs FYI |
| [Paseo](https://github.com/getpaseo/paseo) | Push defaults: permission, error, needs-input ON; finished OFF | Default push set |
| [Happy](https://github.com/slopus/happy) | Session events only; dropped per-message pushes (too noisy); suppress while app active, fail open; logs delivered / suppressed / no-device | Suppression + push health |
| [CC Pocket / Sozoro](https://github.com/K9i-0/sozoro) (Flutter) | Approval, question, plan ready, done, error, limit; content-free "private" bodies | Same stack, same shape |
| GitHub Issues + Threadline/DiscoHub; Plane / Vikunja self-host | Buy path: tickets + inbox + Discord sync with no code | Fails our constraints: tickets must stay in our SQLite; Plane is a heavy stack on a memory-limited box |

**Verdict (researcher): build, thin slice first.** Nothing combines tickets in our own SQLite,
Discord as the collaborator surface, and links to sessions / Tasks / merges. The inbox and
push patterns are well tested; copy them. Confidence medium.

## Decisions (owner, 2026-12-10)

| # | Question | Recommendation | Why |
|---|---|---|---|
| Q1 | Tickets replace Notes as the Inbox, or sit beside? | ✅ **Decided 2026-12-10: beside, with promote.** Notes stay the owner's private scratch inbox; tickets are shared work with the collaborator. A Note can be **promoted** to a ticket. | Different audiences: a Note is never seen in Discord, a ticket always is (Q4). Linear/Plane keep raw intake as a state of the issue, which 74's `proposed / in review` already is. |
| Q2 | Does 74 Q6 (approval creates a Note) still hold? | ✅ **Decided 2026-12-10: approval creates no Note.** The ticket itself gets "Build in chat" and "Make Task", with the same data framing Notes use (`buildNotesPrompt`). Peer tools `list_tickets` / `resolve_ticket` (mirroring the Notes ones) so sessions see tickets. | Otherwise one item sits in two inboxes and drifts. The safety point of Q6 (ticket text never becomes a Task body by the bot) still holds: only the owner taps "Make Task", on the phone. **Reopens a decided 74 question.** |
| Q3 | Notification centre replaces Live or sits beside? | ✅ **Decided 2026-12-10: Live becomes the Inbox** (same slot, renamed, phone and desktop; desktop badge moves from Workspace to it). Top: "Needs you" items across projects, grouped by project. Below: running sessions, as Live shows today. | Phone bar is full; a 6th slot costs more than a rename. Live already means "what needs me"; today it fails at that on the phone (attention never fires there). |
| Q4 | Where does the feed's state live? | ✅ **Decided 2026-12-10: daemon, new `inbox` table** (kind, project, target kind + id, created, read, done, snoozed-until). Push and the in-app feed are written by the same call; a WS event keeps clients in sync, so read on one device clears everywhere. | Today attention is in-memory per client, so phone and desktop disagree and nothing survives a restart. One table fixes that and gives push history. |
| Q5 | Which kinds push, which stay in the feed? | ✅ **Decided 2026-12-10, as recommended. Push:** permission, question, ticket awaiting approval, still broken, urgent flag, merge ready, merge bounced, limit paused, system alert. **Feed only:** turn done, task review, collaborator replied, confirmed / auto-closed, usage reset. Per-kind mute in Settings; no push for the owner's own actions; suppress only while a client window is focused (today: while any socket is connected), fail open. | Every product checked converges on "push when action is needed". This is 64's O3. |
| Q6 | Feed actions? | ✅ **Decided 2026-12-10: Unread, Done, Snooze** (1 h / tomorrow; returns unread, no push); open = deep-link to target. Done is automatic when the target resolves (permission answered, merge approved). Stack repeated events per target into one item. Done items auto-purge after 30 days. Skip saved, reminders, digests. | Linear / GitHub / Plane minimum set; more is team-tool weight. |
| Q7 | Push payload for non-session targets? | ✅ **Decided 2026-12-10: `{type, inboxId, target: session/ticket/task/merge/system, targetId}`, still content-free**; the phone fetches the item (generic text if the box is unreachable); `inboxId` lets read-from-notification clear the feed row. Write it up in `docs/protocols/`. | Keeps 64's privacy rule; deep-link needs the target kind. Cross-cutting change on both sides. |
| Q8 | Placement: phone vs desktop | ✅ **Decided 2026-12-10, as recommended. Phone:** Inbox in the Live slot; tickets per project via a Tickets button next to Notes in the project panel. **Desktop:** rename the Live rail item to Inbox (list + detail pane); Projects dashboard gains "open tickets / waiting on you" per project = the cross-project home. No new rail slots. | Reuses existing entry points; the dashboard already is cross-project. |
| Q9 | Ticket list: board or list? | ✅ **Decided 2026-12-10: list grouped by state**, phone and desktop: waiting on you (proposed, in review, still broken) · in progress (approved, in progress, needs info) · ready for review · recently done (14 days, collapsed). Rejected behind a filter. Row: #, title, type, age. No board. | 3–4 states that matter, phone-first; a board on a phone is sideways scrolling. |
| Q10 | App-filed ticket gets a Discord channel? (74 open question) | ✅ **Decided 2026-12-10: yes, always, if the project has a mapped Discord server;** otherwise app-only. Promote Note → ticket (Q1) takes the same path. Owner-filed starts at `approved` (skips triage); duplicate check still runs and is shown in the app. | Collaborator sees all work, which was the reason in 74. |
| Q11 | Reply from the app: how does text reach Discord? | ✅ **Decided 2026-12-10: outbox table in the daemon that `vibe-discord` reads over its existing localhost connection** (`pending → sent` + Discord message id; mirrored as a ticket event). The bot posts as itself, prefixed with the owner's name. App shows pending while the bot is down. Daemon never calls the bot; the bot token's scope adds "read/ack outbox" (goes into 74's token ADR). | Keeps the bot outbound-only and its token's scope unchanged in direction (74 security rules); no new listener. |
| Q12 | Reconfirm 73: personal tool, no team features? | ✅ **Decided 2026-12-10: holds.** The collaborator never opens VibeMobile; roles live only in `vibe-discord`. No accounts, assignees or per-user views in the app. | A collaborator who lives in Discord keeps VibeMobile single-user. |

### Gaps found after Q1–Q12 (owner, 2026-12-10)

| # | Question | Decision |
|---|---|---|
| G1 | What moves a ticket's state when work happens? | "Build in chat" / "Make Task" → ticket `in progress` automatically (posted to Discord). Linked Task merges → app **asks** "Mark ready for review?"; never automatic (it starts the 3-day auto-close clock). |
| G2 | What may a Claude session do to a ticket? (security) | `list_tickets` read-only, text framed as data. `resolve_ticket` only sets an app-side "built, awaiting owner" flag; never changes Discord-visible state; refused in plan mode. |
| G3 | Per-kind push mute | **Android notification channels:** Approvals & questions, Tickets, Merges, System. Muted in Android settings; no in-app mute screen (replaces the Settings mute in Q5). |
| G4 | Desktop alerts | Push-kind item arrives over `/events` while the window is unfocused → Windows toast. Tap opens **the workspace tab** for that target (today it pushes a ChatScreen route). Permission / question toasts carry Approve / Deny / answer actions. Resolves the owner's Note on desktop notifications. |
| G5 | Attachments in the app | Authenticated daemon route serves mirrored files; images inline, other files download-only; size cap. Never executed. |
| G6 | Showing Discord text (security) | Limited markdown (bold, italic, code, lists); no remote images; links open after a confirm showing the full URL. Zero-width and hidden-markdown characters stripped from titles and summaries. |
| G7 | Retention (74 open question) | Messages kept forever. Attachments kept; Inbox `system` item when the ticket-files dir passes a size (default 5 GB, data disk). Inbox rows still purge 30 days after done. |
| G8 | Done-when for phase 0 | On a real phone + Windows: permission push arrives with the app killed and its tap opens the right screen; read on desktop clears the phone; a minimised desktop window still gets the push; toast actions answer a permission. |
| G9 | Tickets in global Search | Yes, phase 1. Today Search filters sessions client-side; tickets need a new search route over 74's FTS index. |
| G10 | Who manages server → project and collaborators | **VibeMobile only** (project settings, owner's paired device over REST). The bot has no admin commands. |
| G11 | How `vibe-discord` reaches the daemon (security) | **Dedicated Unix socket** `discord.sock`, mode 600, allowlisted ops only, like `hook.sock`. No bearer token, no change to device auth. [ADR 0034](../decisions/0034-vibe-discord-daemon-socket.md). |
| T2 | Mode of a session started from a ticket (security) | **Plan mode.** The owner reviews the plan, then switches mode. Ticket text is untrusted (`docs/security.md` residual risk). |

Also from the build-facts scope: there is **no global WebSocket** today (only per-session
sockets), so the Inbox needs a new `/events` socket ([ADR 0033](../decisions/0033-inbox-and-push-targets.md),
[protocol](../protocols/inbox.md)).

## Phases

Owner decision G12 (2026-12-10): build 74 and 75 now, alongside the open base items in PLAN.md.
Build steps live as a Milestone in `PLAN.md`.

0. **Inbox without tickets** (no dependency on 74): ADR 0033, `inbox` table, `/events`, push
   policy + channels, Live → Inbox on phone and desktop, desktop toasts (G4), merge approvals in
   the Inbox. Fixes the dead phone attention badge.
1. **Tickets read-only:** ticket list per project and dashboard counts, ticket kinds in the
   Inbox, Search (G9), attachments (G5), safe rendering (G6), member admin (G10). Needs 74 MVP.
2. **Ticket → work:** approve / reject from the app, "Build in chat" (plan mode), "Make Task",
   state automation (G1), peer tools (G2), reply via outbox (Q11), file from app (Q10), promote
   Note → ticket (Q1).
3. **More ideas** below, each re-checked against "build only what is different" (73).

## More ideas (owner wants all of these, 2026-12-09; prior art unchecked, phase 3)

- **Ticket timeline:** Discord messages, state changes, linked sessions, commits and merges in
  one view; open the session that built it. (The one idea no prior art gives us: links to
  sessions are unique to VibeMobile.)
- **"Does this fit?" review aid:** owner-triggered read-only (plan mode) session that drafts an
  impact and approach note for a ticket before approving. Never auto-run on ticket text.
- **Cost per ticket:** plan usage attributed to the sessions linked to a ticket.
- **Milestones / releases:** group tickets into a release; draft release notes and the public
  changelog (74) from what closed.
- **Ticket templates** per project and type.
- **Filed from the app:** see Q10.
- **Weekly summary** screen: throughput, waiting-on-whom, oldest open.
- From prior art: **lock-screen approve / reply** for tickets (64 O1/O4 extended), **push
  health** (delivered / suppressed / no-device, Happy).

## Case against (kept, not softened)

- **Discord already is the ticket screen** for both people, with its own push. VibeMobile's
  ticket view has one reader, the owner; only the links to sessions, Tasks and merges are new.
- **Most of "More ideas" is a Linear clone for two people.** Milestones, templates, weekly
  summary and cost-per-ticket are team-tracker features; 73 says build only what is different.
  A weekly throughput screen measures one person.
- **The generic inbox is a cross-cutting change:** push, Live and the client all assume a
  `sessionId`. Schema, protocol and UI on both sides.
- **The biggest win doesn't need tickets.** Phase 0 (64 O1/O3/O4 + a persisted inbox) delivers
  most of the notification value even if 74 never ships.
