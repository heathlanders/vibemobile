# 75 — Project management and a notification centre in VibeMobile

**Status:** idea 2026-12-09. Split out of [74](74-discord-ticket-front-door.md). Needs its own
brainstorm session and a prior-art check (researcher) before anything is accepted. No code.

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

Missing: tickets as an entity, and one feed across projects.

## Starting points (not decisions)

1. **Notification centre = Live, extended.** One feed: tickets waiting for approval,
   collaborator replied, confirmed / still broken, merge bounced, session needs you. Each item
   deep-links. Push only for the urgent kinds; read/unread state.
2. **Tickets view per project.** List or board by state, reading the same backend tables
   `vibe-discord` writes, so app and Discord never disagree.
3. **Ticket → work in one tap.** Approve on the phone, then "Build in chat" or "Make Task",
   reusing 57 and 65. Ticket text stays framed as data.
4. **Reply from the app.** A reply in VibeMobile posts into the ticket's Discord channel.
5. **Cross-project home.** Each project with open tickets and what waits on the owner.

## More ideas (owner wants all of these, 2026-12-09; prior art unchecked)

- **Ticket timeline:** Discord messages, state changes, linked sessions, commits and merges in
  one view; open the session that built it.
- **"Does this fit?" review aid:** owner-triggered read-only (plan mode) session that drafts an
  impact and approach note for a ticket before approving. Never auto-run on ticket text.
- **Cost per ticket:** plan usage attributed to the sessions linked to a ticket.
- **Milestones / releases:** group tickets into a release; draft release notes and the public
  changelog (74) from what closed.
- **Ticket templates** per project and type.
- **Filed from the app:** create a ticket on the phone; it gets a Discord channel so the
  collaborator sees all work (open question in 74).
- **Weekly summary** screen: throughput, waiting-on-whom, oldest open.

## Open questions for the brainstorm

- Do tickets replace Notes as the Inbox, or sit beside them?
- Does the notification centre replace the Live entry or sit next to it?
- Where does it live on desktop vs phone?
- Prior art to check: Linear, GitHub Projects, Plane, and how CC Pocket / Paseo / Happy handle
  notifications. Proposal 73 says VibeMobile is a personal tool with no team features; a
  collaborator who only uses Discord keeps that true, but reconfirm.
