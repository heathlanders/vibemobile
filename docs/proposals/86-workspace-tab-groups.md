# 86 — Workspace tabs: cap from the server, grouped by project

**Status:** accepted 2026-12-20 (owner: "the tab open limit in workspace should match the raised session limit …
auto group tabs from the same project, or some way to keep them organized").

## Why
- The Workspace caps open tabs at a hard-coded 8 (`WorkspaceScreen.maxTabs`). The server's live limits are set
  per box: `VIBE_MAX_CLAUDE`, default 6, is 14 on the owner's box, and `VIBE_MAX_TERMINAL` defaults to 8.
  So the app refuses tabs the server would allow.
- With more tabs open, a flat strip mixes projects and gets hard to scan.

## What exists
- The cap is in `app/lib/features/workspace/presentation/workspace_screen.dart:56` and is used at 125, 157,
  175 and 235.
- `_TabStrip` (line 684) is a flat strip that shrinks tabs and then scrolls. Tabs can be reordered and
  split.
- The server enforces limits in `sessions.ts` `maxLive()`, `maxWorktrees()`. `GET /system`
  (`system.ts:341`) reports no limits.
- Prior art: Chrome tab groups (a coloured label chip, click to collapse, drag the group). VS Code groups
  tabs by editor group, not by project. The Chrome pattern fits, and project grouping is automatic here
  because every session belongs to one project.

## Design
1. **Limits from the server:** `GET /system` gains `limits: { claude, terminal, worktrees }`, read from the
   same functions the server enforces with. The app caps tabs at `claude + terminal`, or 8 when the field is
   missing (older daemon). The server still refuses past its live limits; the tab cap is never the tighter
   one. The editor window's own 8-tab cap (files) is unchanged.
2. **Groups by project:**
   - The strip shows each project's tabs contiguously, behind a header chip: the project avatar
     (initials and colour, as in the sidebar) and the name on hover.
   - New tabs go at the end of their project's group. Groups keep their first-open order.
   - Clicking a header collapses or expands it. A collapsed group shows its tab count and the attention
     dot if any of its tabs needs the owner.
   - The active tab's group never stays collapsed.
   - Drag reorders within a group. Dragging a header moves the whole group.
   - The tab menu gains "Close group".
   - Collapsed groups persist in `WorkspacePrefs`.
   - Restored tab order is regrouped on load, keeping the order within each project.
   - Tabs without a project (file tabs on non-Windows) form their own trailing group.
3. **Phone or compact mode:** same grouping, and headers stay tappable (48 dp).

## Steps
- [ ] Daemon: `limits` in `GET /system`, plus a test. Docs: the protocol doc for `/system`.
- [ ] App: cap from `limits` (fallback 8), project grouping in `_TabStrip`, collapse persistence, "Close
  group". Widget tests: the cap follows the server, regrouping on open and restore, collapse and expand,
  the attention dot on a collapsed group, group drag, the fallback.

## Case against / risks
- More open tabs means more live sockets and more memory on the phone and the box. The server's live caps
  and the memory governor still bound the box.
- `workspace_screen.dart` is also restyled on `ui/style-lab`. Expect a merge when lab items land on main.
