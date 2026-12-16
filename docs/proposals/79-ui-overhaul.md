# 79 — UI overhaul: clearer, faster, ready for runs and tickets

**Status:** idea 2026-12-16 (owner: plan now, build after the in-flight work). Pairs with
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
- **U2 design pass:** visual system (spacing, type, color, density for desktop vs phone),
  consistent empty/loading/error states. Mockups for owner sign-off.
- **U3 ticket view** = 76 T4 (list + detail, T3 fields).
- **U4 runs view** = 78 O7 (run tree, lanes, budgets, evaluator reason, phone checkpoints).
- **U5 performance pass:** fix whatever U0 shows (lists virtualized, rebuild scope, socket
  traffic), measured before/after.

## Decisions for the owner
1. Wireframes/mockups before code for U1–U2 (recommended) or iterate in the app?
2. Desktop-first or phone-first layout for the new IA?
3. Keep the current theme or a new look?
