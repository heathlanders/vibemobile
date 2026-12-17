# 76 — Ticket trail in Discord and ticket review in the app

**Status:** accepted 2026-12-14 (owner: plan now; build in order, one step at a time, stop after
T1). Follows [74](74-discord-ticket-front-door.md) and [75](75-project-management-and-notifications.md)
after the first real use on a live server. Build steps: PLAN.md Milestone "Ticket trail and review".

## Why

The first week on a real server (one collaborator, 11 tickets) showed four gaps:
- A ticket channel starts with only the status embed. The request itself stays in `#intake`, so
  nobody reading the channel sees what the ticket is about or its screenshots.
- Triage summaries are always empty, so the status embed, the app and `list_tickets` show a title
  only. The triage also files almost everything as "update".
- Reviewing tickets in the desktop app happens in a 520×640 dialog: cramped for reading a request,
  its screenshots and its history.
- Tickets have no project-management fields (priority, due date, labels, size, links to the build
  session / Task / commits), so a growing backlog can't be ordered or tracked.

## What exists to build on

- Bot: `ensureChannel` / `postStatus` / `statusOut` (`vibe-discord/src/tickets.ts`); the original
  post is fetched in `intake.ts` and sent to `ticket.create` as `text` (8000 cap); attachments go
  to the daemon mirror with `msg: null`. Mentions off by default (`NO_MENTIONS`), targeted pings
  since #83.
- Daemon: `tickets.text` (cleaned by `cleanText`), `ticket_events`, `ticket_attachments`; detail
  route `GET /tickets/:id` (`ticket-routes.ts`) already returns more than the app shows
  (`updatedAt`, `stateChangedAt`, links, `taskId`, `builtAt`).
- Triage: `vibe-daemon/src/triage.ts` (Ollama, JSON schema, `cleanText`, 1000-char summary); bot
  falls back to `summary: ""` on any failure (`intake.ts`).
- App: `ticket_detail_screen.dart` (original post, timeline, inline images, owner actions),
  opened from a dialog (`ticket_list_panel.dart`). Separate desktop windows exist only as the
  editor's second process (proposal 62).

## Steps (run in order; one step per loop iteration, one PR each)

### T1 — Original post in the ticket channel (bot)
- When the bot creates a ticket channel, after the pinned status it posts one message:
  "**Original post** by <@author>" (no ping: allowedMentions empty), the daemon's cleaned `text`
  (escape markdown; embed description ≤ 4096, longer text split into follow-up messages ≤ 2000),
  a jump link to the `#intake` message when there is one, and the original attachments
  re-uploaded to the channel (≤ 25 MB each; skipped files listed by name).
- App-filed tickets get the same message ("by Owner", no jump link).
- Idempotent: the bot marks the message (footer `vibe-original n=<N>`) and does not post it twice
  (channel re-creation, bot restart, resync).
- Existing open tickets: on resync, post it once to channels that lack it (owner decision at
  review time if this is noisy; default on).
- Acceptance: tests for text split, markdown escape, no mentions, attachments re-uploaded and
  oversize skipped, idempotence, app-filed ticket. Deploy = bot restart only (sessions safe).
  If it needs the daemon's cleaned text or attachment bytes over the socket, the daemon change is
  additive and the step notes that a daemon restart is needed before it works.

### T2 — Triage fills summary and type properly (daemon)
- Find why `summary` is empty while `type` is set (prompt, schema, model output, `cleanText`), and
  why "update" dominates. Fix; fall back to a summary built from the first lines of the cleaned
  text when triage gives none. Spike first if the cause isn't obvious (re-run command recorded).
- Acceptance: tests with recorded model outputs; a real triage on the box returns a non-empty
  summary and a sensible type for a bug, a feature and an update sample. Deploy = daemon restart.

### T3 — Project-management review (doc only)
- **2026-12-17: folded into [79 U1b](79-ui-overhaul.md)**: prior-art check done there; recommended
  fields: priority + daemon-filled links, `type` as the only label. Owner decides there.
- Prior-art check (Linear, GitHub Projects, Jira; minimal setups for a 1–3 person team) via the
  `researcher` subagent. Recommend the smallest field set (candidates: priority, due date,
  labels, size, assignee, links to build session / Task / commits) and where each is set
  (app, Discord, both). Output: an update to this proposal with the recommended set and an ADR
  only if it changes the ticket model in a hard-to-reverse way. Owner decides before T4.

### T4 — Ticket review view in the app
- In-app full view first: a Tickets view in the workspace with the list on the left and the
  full detail on the right (desktop), full screen on the phone. Shows everything the detail route
  returns (incl. dates, links, Task/session, Discord channel link) plus the T3 fields.
- Pop-out OS window (Windows, proposal 62's second-process approach) only if the owner still
  wants it after using the in-app view.
- Acceptance: widget tests; `flutter analyze` clean; owner checks on desktop and phone.

## Risks
- T1 reposts outside text into a channel everyone in it already can read; the risk is mention or
  markdown abuse, covered by escaping and empty allowedMentions.
- T1 re-uploads files the daemon already holds: double storage on Discord, none on the box.
- T2 touches the triage prompt: test with recorded outputs, not just live calls.
- T4 depends on T3's fields; building the view before T3 means building it twice.

## Loop rules
- One step per iteration: implementer in a worktree on branch `feat/<step-id>`, lead runs the
  tests (daemon: Node 20, `VIBE_OLLAMA_URL`/`VIBE_GATEWAY_MODELS` unset, `npm test && npm run
  typecheck`; vibe-discord: `npm run typecheck && npm test`; app: `flock /tmp/vibe-flutter.lock`
  around Flutter commands), shipper opens one PR, owner approves the merge.
- Never restart vibe-daemon from a session; the owner restarts it when sessions are idle.
- **Owner instruction 2026-12-14: stop after T1** and wait for the owner before T2.
