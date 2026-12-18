# 83 — Roadmap view: where every project is, from its own docs

**Status:** idea 2026-12-17 (owner asked: "a way to visualize docs / roadmaps / handoffs … see where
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

## Risks
- Wrong labels erode trust: R0 comes first, and the UI shows raw/unknown instead of guessing.
- Worktrees and clones listed twice: reuse Idea Scout's root-commit merge rule.
- Private handoff text over the wire: bearer-gated like every route; never in push payloads.

## Open questions for the owner
- R0 first (docs cleanup + lint across ~12 projects, mostly automated sessions), or ship R1–R2 on
  VibeMobile alone and widen later? Recommended: R0 for VibeMobile + construction-platform, then R1–R2.
