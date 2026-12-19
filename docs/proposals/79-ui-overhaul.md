# 79 — UI overhaul: clearer, faster, ready for runs and tickets

**Status:** idea 2026-12-16 (owner: plan now, build after the in-flight work); U1b accepted 2026-12-17. Pairs with
[78](78-orchestration-graph-and-loop.md) (run tree, lanes) and [76](76-ticket-trail-and-review.md)
T4 (ticket view). Build steps: PLAN.md "Next phase", track U.

## Why

- The owner finds the app harder to use than it should be: the Projects tab goes unused, its
  features (Tasks, project settings, Discord admin, ticket counts) are buried there, and closed
  sessions clutter the lists (owner, 2026-12-11).
- Orchestration (78) needs places that don't exist yet: a run tree, lanes, budgets, evaluator
  results.
- Tickets need a full review view (76 T4); the phone has no Discord admin entry at all.
- The desktop app "sometimes lags" (owner, 2026-12-16). Server snapshot that day: swap 100% full,
  daemon at 8 of 11 GB, CPU pressure ~20% (a VM and a backup running). The client side (Flutter
  rendering, GPU driver, network path) can't be seen from the server, so the cause is unproven.

## Prior art
Unchecked for the visual design. For the run/lanes model: Claude Projects' overview ("Waiting on
you", "ready for review"), Orchestrator.inc lanes, Claude agent view states (needs input /
completed / failed) — see 78. Check 2–3 of these hands-on before U2.

## Steps (track U; one PR each)

Owner, 2026-12-16: loops come first. The first UI slice is 78 O4 (runs view: run tree, lanes,
checkpoints, headroom gauge); U0–U5 follow in 78's Phase 2, each run through the loop, and build on
O4 rather than replacing it.

- **U0 lag diagnosis first:** a small latency readout in the desktop app (round trip to the
  daemon, the daemon's event-loop delay, app frame time) plus a daemon `/health` field for
  event-loop lag and memory. Tells server vs network vs client apart. Owner-side ops in the
  meantime: reset swap, schedule backups off-hours, check the VM.
- **U1 information architecture:** fold Projects into the Workspace sidebar (Tasks, settings,
  Discord admin, tickets, notes per project); hide closed sessions behind "Old sessions";
  Discord admin reachable on the phone. Owner reviews a wireframe before code.
  **Status: building (PR open, 2026-12-17).** Owner decision 2026-12-17 (approved wireframe):
  the Projects tab goes; the Workspace is the only project home on the desktop. What shipped:
  - Desktop rail: no **Projects** and no **Multi-chat** (Multi-chat is a Ctrl+K palette entry).
    Inbox links to a project now land on the Workspace.
  - Workspace sidebar header: **+ Project** (the new-project flow) and Refresh; footer: the plan
    usage meter (tap → Usage).
  - One **project menu**, opened by right-click or ⋮ on the project tile: Overview (project page),
    Tasks, Tickets, Notes, Files, Settings, Discord admin, New ▸ (Claude, Isolated Claude
    (worktree), Terminal, From template…, Agent CLI ▸ presets), Clean up old sessions ▸ (Older
    than 7 days, All stale; confirm dialog, then `POST /sessions/prune`). Clicking the project
    name opens Overview; the chevron expands the tile. The old per-project button row (+ Chat,
    Isolated chat, Terminal, Notes, Tickets, Files, Agent) is gone: all of it is in the menu.
  - One **session menu**, by right-click or ⋮ on a session row: Open, Rename, Edit tags, Copy
    session ID, Stop (`POST /sessions/:id/stop`; the session stays and moves to Archived; disabled
    when not live), Delete (the existing kill + confirm, in the error colour). The desktop adds
    Open in new split and Close tab.
  - Phone **Home** (the project rail + session list): the same two menus, by long-press (rail
    avatar, project header, session row) or ⋮ (project header, session row); the same live-only
    list with the searchable **Archived sessions** folder. The header's Notes/Tickets/Files/agent
    icons moved into the menu; the New chat / Terminal buttons stay.
  - Shared code: `features/workspace/presentation/project_menus.dart` (`ActionMenu`,
    `projectMenuItems`, `sessionMenuItems`, `LiveAndArchivedSessions`); `pruneStaleSessions` and
    `startFromTemplate` moved out of the phone project screen so both menus reuse them.
  - Tests: `app/test/ia_menus_test.dart`, `phone_shell_test.dart`, `desktop_shell_test.dart`.
  - Open: `SessionApi.stop` does not check the status code, so a 409 (mid-turn) is silent and
    the row just stays live. No server change was made.
- **U1b Inbox and project management:** see below. Owner, 2026-12-17: the Inbox hurts most;
  design now (in parallel with 78 O5), build after O5 through the loop; phone and desktop
  designed equally. Folds in 76 T3 (ticket fields) so tickets and the Inbox are designed once.
- **U2 design pass** (run as [84 Style lab](84-style-lab.md)): visual system (spacing, type, color, density for desktop vs phone),
  consistent empty/loading/error states. Mockups for owner sign-off.
- **U3 ticket view** = 76 T4 (list + detail, T3 fields).
- **U4 runs view** = 78 O7 (run tree, lanes, budgets, evaluator reason, phone checkpoints).
- **U5 performance pass:** fix whatever U0 shows (lists virtualized, rebuild scope, socket
  traffic), measured before/after.

## U1b — Inbox and project management

**Problem (owner, 2026-12-17):** the Inbox is "one giant list"; managing projects is a hassle; items
carry too little information.

**Today (live DB, 2026-12-17, counts only):** 60 open rows, 44 unread; 41 of them in one project.
By kind: `ticket_reply` 23, `done` 23, `ticket_awaiting_approval` 8, the rest 1–2 each. About 10
need a decision; the rest is FYI. One open row has stacked 782 times. Rows are grouped by project
and sorted newest first (`app/lib/features/inbox/domain/inbox_item.dart:96`); ticket and other
non-session rows show only the kind phrase, no title (`inbox_view.dart:55`). Actions: Done,
Snooze 1 h / tomorrow. No filters, no sections, no bulk action. The daemon already supports
`GET /inbox?state=&project=` and ticket search; the app uses neither.

**What exists (researcher, 2026-12-17; links in the session record):** Claude Code agent view and
Claude Projects overview group by **state** (ready for review / needs input / working / completed),
with project as a toggle or filter, a one-line summary per row and a peek to answer in place.
Linear Inbox splits Priority from Other, with keyboard and swipe triage; GitHub notifications group
by repo or date with a few filters and Done. Orchestrator.inc lanes (already copied for Runs, 78
O4). Height shut down 2025-09. Saved filters and many splits (GitHub, Superhuman) are overkill for
one owner.

**Diagnosis:** grouping by project already shipped and did not help. The cause is volume (FYI rows
beside blocking ones) and rows without content.

**Proposed design:**
- **Sections by state**, top to bottom: **Needs you** (blocking: permission/question/cli_*,
  merge_ready/bounced, budget_paused, verify_failed, limit_*, ticket_awaiting_approval,
  ticket_still_broken, system_alert; permissions first, then oldest first) · **Review** (task_review,
  done, tickets ready for review) · **FYI** (replies, confirmed, auto-closed, usage, headroom;
  collapsed, one "Clear all") · **Working** (running sessions and runs, one expandable count line).
  Snoozed hidden behind a count. One toggle: by state / by project. Reuse the Runs lane vocabulary
  (`laneOf`), no third lane system.
- **Rows:** line 1 icon + the target's title; line 2 project chip, kind-specific context, age.
  Ticket: `#N`, type, author, first line of summary. Merge: branch, diffstat, test result. Run
  checkpoint / verify failed: step and reviewer reason. Budget pause: spent / cap. Session: the
  question or tool name. Needs `GET /inbox` to join the target's title and one-line context
  (ADR 0033 keeps rows themselves text-free; push stays content-free).
- **Filters:** project (multi-select) and section. Nothing saved.
- **Actions:** the primary action inline (Approve / Answer / Raise / Merge), plus Done, Snooze,
  Open; items still auto-resolve with their target.
- **Phone:** one column; swipe right Done, left Snooze; tap opens a bottom-sheet peek with actions.
- **Desktop:** list left, detail right; J/K move, E done, H snooze, Enter open, Space peek.
- **Project page** (with U1's sidebar): per project, its open Needs-you count, tickets by state,
  active runs, last activity. No project navigation inside the Inbox.
- **Ticket fields (76 T3):** add **priority** (none / urgent / high / normal; owner sets it in the
  app, Discord shows it read-only; a collaborator can only request urgent, which raises the
  existing `ticket_urgent` kind for the owner to confirm) and **links** filled by the daemon
  (build sessions via a new link table, Task via `task_id`, merge/commits from the merge queue).
  `type` stays the only label. Skip due date, size, assignee (Q12 already rules out assignees).

**Skip:** saved filters, splits, phone multi-select, labels, pinning.

**Wireframes (step a, for owner sign-off):**

Phone, Inbox tab (one column; swipe right = Done, left = Snooze; tap = peek sheet):
```
┌─────────────────────────────────┐
│ Inbox            [All projects ▾]│
│ (By state) By project            │
├─────────────────────────────────┤
│ NEEDS YOU · 4                    │
│ 🔒 Bash: npm publish        2m  │
│    [vibemobile] session "rel…"  │
│    [Allow] [Deny]               │
│ 🔀 feat/T1 ready to merge   10m │
│    [vibemobile] +84 −3 · tests ✓│
│    [Review]                     │
│ 🎫 #23 Login fails on iOS   1h  │
│    [web-shop] bug · Sam · "Afte…"│
│    [Approve] [Ask]              │
│ 💸 Run "T1" paused        3h    │
│    [vibemobile] $4.80 / $5.00   │
│    [Raise]                      │
├─────────────────────────────────┤
│ REVIEW · 3                     ▾│
│ ✅ "Fix pager" finished     20m │
│    [blog] 2 commits          │
├─────────────────────────────────┤
│ FYI · 46          [Clear all]  ▸│
├─────────────────────────────────┤
│ WORKING · 5 sessions, 1 run    ▸│
│ Snoozed · 2                    ▸│
└─────────────────────────────────┘

Peek sheet (tap a row):
┌─────────────────────────────────┐
│ 🎫 #23 Login fails on iOS        │
│ web-shop · bug · urgent · Sam     │
│ "After the 2.1 update the login  │
│  button does nothing on iOS 18…" │
│ 📎 2 attachments · Discord ↗     │
│ [Approve] [Ask] [Open] [Snooze]  │
└─────────────────────────────────┘
```

Desktop, Inbox page (list left, detail right; J/K move, E done, H snooze, Enter open, Space peek):
```
┌──────────┬──────────────────────────────────┬───────────────────────────────────┐
│ Workspace│ Inbox   (By state) By project     │ 🎫 #23 Login fails on iOS          │
│ Inbox  4 │ [Projects ▾] [Sections ▾]         │ web-shop · bug                     │
│ Runs     │──────────────────────────────────│ Priority: [urgent ▾] · Sam · 1h    │
│ ...      │ NEEDS YOU · 4                     │───────────────────────────────────│
│          │ 🔒 Bash: npm publish  vibemob  2m │ After the 2.1 update the login     │
│ PROJECTS │ 🔀 feat/T1 ready      vibemob 10m │ button does nothing on iOS 18 …    │
│ vibemob 3│▶🎫 #23 Login fails…  web-sh   1h │ 📎 screenshot.png  📎 log.txt      │
│ web-sh  1│ 💸 Run "T1" paused    vibemob  3h │ Links: Discord ↗ · Task — · PR —   │
│ blog    0│ REVIEW · 3                    ▾   │ Trail: proposed → in review (1h)   │
│          │ ✅ "Fix pager" finished blog  20m │                                   │
│          │ FYI · 46            [Clear all] ▸ │ [Approve] [Ask for info] [Reject]  │
│          │ WORKING · 5 sessions, 1 run    ▸  │ [Make Task] [Build in chat]        │
└──────────┴──────────────────────────────────┴───────────────────────────────────┘
```

Project page (desktop: click a project in the sidebar; phone: project chip → page):
```
┌────────────────────────────────────────────────────────────┐
│ web-shop                                   last activity 5m │
│ Needs you 1 · Runs 0 active · Sessions 3 live               │
├──────────────────────────┬─────────────────────────────────┤
│ TICKETS                  │ RUNS / SESSIONS                  │
│ Proposed 8   ▸           │ ● "nightly ci" working   12m     │
│ Approved 14  ▸           │ ● "lead" idle            2h      │
│ In progress 1 ▸          │ Old sessions (12)  ▸             │
│ Ready for review 1 ▸     │                                  │
├──────────────────────────┴─────────────────────────────────┤
│ Tasks · Notes · Settings (test command) · Discord admin     │
└────────────────────────────────────────────────────────────┘
```
Sample text and names in the wireframes are made up.

**Steps:** (a) wireframes for phone and desktop → owner sign-off; (b) daemon: `GET /inbox` joins
title + context, `priority` column, ticket link table, `ticket_urgent` producer; (c) app: sections,
rows, filters, actions, swipe/keys; (d) project page. Each a run after 78 O5. Acceptance: widget
tests per section and row kind; owner checks on phone and Windows; open Needs-you rows readable
without opening any target.

**Decided (owner, 2026-12-17: "go with recommended"):** (1) sections as proposed; (2) `done`
stays in Review; (3) priority none / urgent / high / normal, no Low; (4) keep stacking one row per
target and kind, and show the count on the row. Status: accepted; wireframes next.

## Decisions for the owner
1. Wireframes/mockups before code for U1–U2 (recommended) or iterate in the app?
2. Desktop-first or phone-first layout for the new IA? **Decided 2026-12-17: both equally.**
3. Keep the current theme or a new look?
