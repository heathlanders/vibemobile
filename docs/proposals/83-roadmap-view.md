# 83 — Roadmap view: where every project is, from its own docs

**Status:** accepted 2026-12-18, plan only (owner asked: "a way to visualize docs / roadmaps / handoffs … see where
every project is at visually"). Builds on [79](79-ui-overhaul.md) (Project page, Workspace),
[77](77-project-context-pack.md) (collect.sh parsing) and ADR 0028 (work vocabulary).

## Why
Each project's plan lives in PLAN.md milestones, proposal Status lines and the newest handoff. Today
the only way to see "what's next" is to read those files. VibeMobile already shows live state (runs,
tickets, sessions, Inbox) but none of the plan.

## What exists (prior art, checked 2026-12-17)
- **In VibeMobile:** the Project page (`project_overview.dart`) shows needs-you, tickets, runs,
  sessions — no roadmap. `skills/project-context/collect.sh` (77) already parses PLAN.md checkboxes
  and the proposals index (from a git ref, with fixtures). `retrofit-workflow.ts` `planRetrofit()`
  reports which standard files a project lacks. Idea Scout (66) merges worktrees/clones into one
  project. No route or screen shows milestones, proposal status or handoffs.
- **Elsewhere:** Backlog.md (markdown task files + kanban, multi-repo; would replace our vocabulary),
  Command Center (local portfolio API with health grades, minimal/archive tags), Linear project
  health (On track / At risk + one line), GitHub Projects roadmap (needs issues + dates; a second
  source of truth), Obsidian Dataview (desktop only). Inspiration only: the "Ready" filter, a
  portfolio row per project, minimal tags for projects outside the layout, health + one line.
- **Layout on this box:** ~12 projects have the full layout; others are partial or none.
- **Data quality is the main risk:** 4 of 12 PLAN.md files have no checkboxes (tables/prose);
  ~18 of 64 VibeMobile proposal statuses use words outside the vocabulary (`implemented`, `built`);
  the proposals index disagrees with files (27, 79); only 1 of 9 sampled handoffs uses a "Next step"
  heading. A naive board would mislabel confidently.

Verdict: build a thin deterministic parser + views on existing screens; fix the formats first.

## Design (read-only files; actions start sessions)
- **R0 — make the docs parseable (doc + lint, before any UI):** tighten WORKFLOW.md (Status line on
  line 3 with an exact vocabulary word; milestones always as checkboxes; handoffs always have a
  "## Next" section) and add a drift report to `retrofit-workflow` (off-vocabulary status, index ≠
  file, PLAN.md without checkboxes, handoff without Next). Run a "fix drift" session per project.
- **R1 — daemon parser `roadmap.ts`** (pure functions, fixtures from real files on the box):
  PLAN.md `- [ ]`/`- [x]` grouped by nearest heading (no checkboxes → `milestones: null` + reason, no
  guessing); proposal Status from the file (index used only to flag drift; off-vocabulary words
  returned raw with `nonStandard`); newest handoff title + its Next section verbatim (≤10 lines, no
  model summary); `planRetrofit` badge. Cached by file mtimes. Routes `GET /projects/:id/roadmap`,
  `GET /roadmap` (one compact row per project), bearer-gated (handoffs are private notes).
  Shares rules with collect.sh so the two can't drift (one parser long term).
- **R2 — app:** Project page gets a **Roadmap** section: **Now** (building proposals + live runs +
  in-progress tickets), **Next** (handoff Next, first open milestone, accepted proposals), **Later**
  (ideas, remaining milestones), **Done** (collapsed). Each item shows its source and a drift flag.
  **Portfolio:** the project list (Workspace sidebar / phone Home) shows per project: last activity,
  current item, next item, milestone open/done, drift/layout badge; projects without the layout are
  "minimal" and sink to the bottom.
- **R3 — actions:** "Work on this" on a milestone/proposal starts a Claude session with the item
  named; "Fix drift" starts a session to reconcile statuses; "Open source" jumps to the line.
- **Later:** read from `main` instead of the working tree; a deterministic health light (days since
  last handoff/commit, needs-you count); editing from the app only via a session or PR, never direct
  file writes.

## Wireframes (for owner review; sample names and items are made up)

**1. Portfolio — desktop Workspace, shown when no tab is open (and "All projects" at the top of the
sidebar).** One row per project, sorted: needs you → active → quiet → minimal (no layout).
```
┌──────────┬──────────────────────────────────────────────────────────────────────────────┐
│ Workspace│ All projects                               [Needs you first ▾]  [Search…]     │
│ Inbox  4 │──────────────────────────────────────────────────────────────────────────────│
│ Runs     │ ● web-shop      Milestone "Checkout v2"  ██████░░░░ 6/10      ⚑ 2 need you   │
│ ...      │   Now: Payment retry (building) · Next: Refund emails · last handoff 1d       │
│          │──────────────────────────────────────────────────────────────────────────────│
│ PROJECTS │ ● blog          Milestone "Launch"       █████████░ 9/10                     │
│ All  ▸   │   Now: — · Next: RSS feed · last commit 3h                                   │
│ web-shop │──────────────────────────────────────────────────────────────────────────────│
│ blog     │ ○ old-tool      Milestone "Cleanup"      ██░░░░░░░░ 2/10    ⚠ docs drift (3) │
│ old-tool │   Now: — · Next: (handoff has no Next section) · quiet 21d                   │
│ scratch  │──────────────────────────────────────────────────────────────────────────────│
│          │ · scratch       No roadmap (missing PLAN.md)                 [Set up docs]    │
└──────────┴──────────────────────────────────────────────────────────────────────────────┘
● active (activity < 7d)  ○ quiet  · minimal.  Click a row → that project's Overview → Roadmap.
```

**2. Project Overview → Roadmap section (desktop).** Columns from the project's own docs; every
card shows its source; ⚠ marks drift. Cards are read-only; the menu starts sessions.
```
┌───────────────────────────────────────────────────────────────────────────────────────────┐
│ web-shop · Overview          Needs you 2 · Runs 1 active · Sessions 3 live · last 5m      │
├───────────────────────────────────────────────────────────────────────────────────────────┤
│ ROADMAP   Milestone "Checkout v2" ██████░░░░ 6/10          Last handoff: 2026-12-16 ▸     │
│ ┌ NOW ───────────────┐┌ NEXT ──────────────┐┌ LATER ─────────────┐┌ DONE (24) ────── ▸ ┐ │
│ │ Payment retry       ││ Refund emails      ││ Gift cards         ││ Checkout v1        │ │
│ │ proposal 12·building││ handoff · Next     ││ proposal 15 · idea ││ PLAN ✓ 2026-12-10  │ │
│ │ ▶ run "PR-12" 2/4   ││ Address autofill   ││ Multi-currency     ││ …                  │ │
│ │ ticket #23 urgent   ││ PLAN · open        ││ PLAN · open        ││                    │ │
│ │                     ││ Tax rules ⚠        ││                    ││                    │ │
│ │                     ││ prop 14 · "built"? ││                    ││                    │ │
│ └─────────────────────┘└────────────────────┘└────────────────────┘└────────────────────┘ │
│ Card ⋮ / right-click: Work on this · Open source · (drift) Fix drift                      │
│ ⚠ 3 drift items: 1 status outside vocabulary, 1 index ≠ file, 1 handoff without Next  [Fix]│
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

**3. Last handoff peek** (click "Last handoff ▸"): title, date, the Next section verbatim, Open file.
```
┌ Handoff 2026-12-16 · "Checkout v2 halfway" ─────────────────────┐
│ ## Next                                                          │
│ 1. Refund emails (template in docs/emails)                       │
│ 2. Address autofill behind a flag                                │
│ [Open file]                    [Work on "Refund emails"]          │
└──────────────────────────────────────────────────────────────────┘
```

**4. Phone.** Home: each project in the list gets a one-line status under its name. Tapping a
project → Overview, where the Roadmap is one scrolling column with collapsible sections.
```
┌───────────────────────────────┐   ┌───────────────────────────────┐
│ Home                    [⋮]   │   │ ← web-shop                ⋮   │
│ ┌───┐ web-shop      ⚑2       │   │ Needs you 2 · Runs 1 · 5m     │
│ │ W │ Checkout v2 6/10        │   │ Roadmap · Checkout v2 6/10    │
│ └───┘ Now: Payment retry      │   │ ▾ NOW (3)                     │
│ ┌───┐ blog                    │   │   Payment retry · building    │
│ │ B │ Launch 9/10             │   │   run PR-12 2/4               │
│ └───┘ Next: RSS feed          │   │   ticket #23 urgent           │
│ ┌───┐ old-tool       ⚠        │   │ ▾ NEXT (3)                    │
│ │ O │ quiet 21d               │   │   Refund emails · handoff     │
│ └───┘                         │   │   …                           │
│                               │   │ ▸ LATER (2)   ▸ DONE (24)     │
└───────────────────────────────┘   └───────────────────────────────┘
Long-press a card → Work on this / Open source / Fix drift.
```

**Bucket rules (deterministic, shown in a "?" tooltip):** Now = proposals `building` + runs/tickets
in progress. Next = the newest handoff's Next items, the first open milestone's open checkboxes,
proposals `accepted`. Later = proposals `idea`, open items in later milestones. Done = ticked items
and `shipped` proposals (collapsed). Unknown or off-vocabulary status → shown with ⚠ in the column
its raw word suggests, never silently re-labelled.

## Risks
- Wrong labels erode trust: R0 comes first, and the UI shows raw/unknown instead of guessing.
- Worktrees and clones listed twice: reuse Idea Scout's root-commit merge rule.
- Private handoff text over the wire: bearer-gated like every route; never in push payloads.

## Open questions for the owner
1. R0 first (docs cleanup + lint), or ship R1–R2 on whatever parses? Recommended: R0 for VibeMobile +
   construction-platform, then R1–R2, then widen.
2. Wireframes 1–4: right sections and columns? Anything missing (e.g. dates, a timeline)? There are
   no dates in the docs today, so no Gantt/timeline is planned.
3. "How it's going": a health light (on track / at risk / stalled, from days since last
   handoff/commit and needs-you count), or facts only? Recommended: facts only first.
4. Portfolio home on desktop: the Workspace's empty state + "All projects" in the sidebar
   (recommended), or a rail tab?

**Decided (owner, 2026-12-18: "do recommended"):** (1) R0 first for VibeMobile and
construction-platform, then R1–R2, then widen to other projects; (2) wireframes 1–4 as drawn, no
timeline; (3) facts only, no health light for now; (4) portfolio = the Workspace's empty state plus
"All projects" at the top of the sidebar, no new rail tab. Build not started: owner asked to stay in
the plan phase; steps are listed in PLAN.md "Roadmap view".
