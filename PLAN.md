# VibeMobile — Plan

Mobile control plane for managing software projects + Claude Code sessions on a
home Linux server, from an Android phone. Built by/for a Flutter developer.

## 1. Goal

A "fully fledged" Android app to:
- See a **dashboard** of all projects on the home server (my-project,
  construction-platform, railroad-saas, …).
- Run **multiple Claude Code sessions per project** with a native mobile chat UI.
- Drop into a **raw terminal** per project for true "as if at my PC" console work.
- Manage a **prompt library** (templates/snippets) and reuse prompts across projects.
- Get **push notifications** when a session needs input or finishes.
- (Desktop track) The same app on the Windows PC: workspace, any model, token spend, box health.

## 2. Architecture (3 parts)

```
┌─────────────────┐      Tailscale (tailnet, TLS, no open ports)     ┌──────────────────────────┐
│  Android app    │  ───────────  WSS + HTTPS  ───────────────────▶  │  Home Linux server       │
│  (Flutter)      │                                                   │  vibe-daemon (Node/TS)   │
│                 │  ◀── stream: chat events, terminal bytes ──────   │                          │
│  - Dashboard    │                                                   │  ├─ Session manager      │
│  - Chat UI      │                                                   │  ├─ Claude engine (SDK)  │
│  - Terminal     │                                                   │  ├─ PTY engine (node-pty)│
│  - Prompt lib   │                                                   │  ├─ Project scanner      │
└─────────────────┘                                                   │  └─ Auth + SQLite        │
                                                                       └──────────────────────────┘
```

### A. Client — Flutter (Android first, iOS later)
- State mgmt: Riverpod (matches your existing my-project pattern).
- Networking: `web_socket_channel` for streams, `dio` for REST.
- Terminal rendering: `xterm.dart` (full ANSI terminal widget).
- Secure token storage: `flutter_secure_storage`.
- Push: Firebase Cloud Messaging (FCM).

### B. Server daemon — `vibe-daemon` (Node 20 + TypeScript)
- HTTP/WS framework: **Fastify** + `@fastify/websocket`.
- **Claude engine:** `@anthropic-ai/claude-agent-sdk` (TS). Spawns/streams Claude
  Code sessions headless (`stream-json` under the hood). One Claude session = one
  resumable session id, mapped to a project cwd.
- **PTY engine:** `node-pty`. One pseudo-terminal per terminal tab, optionally
  inside `tmux` so sessions survive daemon restarts / reconnects.
- **Project scanner:** lists project dirs under the home directory, detects type
  (Flutter = pubspec.yaml, Laravel = artisan/composer.json, Node = package.json),
  git status, last activity.
- **Persistence:** SQLite (`better-sqlite3`) — projects, sessions, prompt library,
  device tokens, audit log.
- **Process model:** systemd service `vibe-daemon.service`, runs as `boss`.

### C. Transport / security
- **Transport: Tailscale** (ADR 0005, supersedes the original Cloudflare Tunnel).
  Solo use — the box and phone share a tailnet. Daemon stays `127.0.0.1`-bound;
  `tailscale serve --bg 8787` proxies it onto the tailnet with auto-TLS at
  `https://<machine>.<tailnet>.ts.net`. No public endpoint, no domain.
- **Auth:** device pairing flow. First connect = one-time pairing code shown in
  terminal on server → phone exchanges for a long-lived device token (stored in
  secure storage). All WS/HTTP requires bearer token.
- Network boundary = the **tailnet** (Tailscale ACL limits to the owner's
  devices); bearer token is the second, app-level layer.
- Daemon binds **localhost only** — never directly exposed; `tailscale serve` is
  the only door.

## 3. Core data model (SQLite)

- `projects` — id, path, name, type, git_branch, last_active.
- `sessions` — id, project_id, kind(`claude`|`terminal`), claude_session_id,
  title, status, created_at.
- `messages` — id, session_id, role, content, tool_json, ts. (Claude transcript cache.)
- `prompts` — id, title, body, tags, project_id(nullable=global), vars_json.
  - **Ship seeded:** the 4 Karpathy behavioral guidelines (see CLAUDE.md) are a
    default global prompt/skill on first run — the canonical cross-project prompt
    the library exists to manage. Same content governs how we *build* VibeMobile.
- `devices` — id, name, token_hash, paired_at, last_seen, fcm_token.
- `events` — audit log of every command/prompt run (security + history).

## 4. Key flows

**Dashboard load:** app → `GET /projects` → scanner returns list w/ status badges
(running sessions count, git dirty, type icon).

**Open Claude session:** app → `WS /session/:id` → daemon attaches Agent SDK
stream → forwards events (assistant text, tool_use, tool_result, permission
requests) as JSON → app renders chat. Tap-to-approve maps to SDK permission reply.

**New prompt from library:** app picks template → fills `{{vars}}` → sends as
user turn into chosen session (any project). Same prompt reusable across projects.

**Terminal tab:** app → `WS /pty/:id` → daemon pipes node-pty/tmux bytes both
ways → `xterm.dart` renders. Resize events forwarded.

**Notification:** session emits "needs permission" or "completed" → daemon →
FCM → phone banner → tap deep-links to that session.

## 5. Security checklist (non-negotiable, you're exposing a shell)

- [x] Daemon localhost-bind only; `tailscale serve` = sole ingress (ADR 0005).
- [x] Bearer token on every request; reject unpaired devices.
- [x] Pairing requires physical server access (code printed in server terminal).
- [x] Per-device revoke (lost phone → kill token).
- [x] Rate limit + audit log every executed command.
- [ ] Tailnet ACL limits which devices can reach the daemon.
- [x] Scope command execution to project dirs where feasible.

> Live status of these items is tracked in `docs/security.md`.

## 6. Milestones

**M0 — Spike (prove the engine).** node-pty echo over WS → xterm.dart in a
throwaway Flutter screen. Confirm WSS carries over the tailnet (`tailscale
serve`, ADR 0005). Drive one Claude
Agent SDK session headless from a CLI script, print streamed events. *Goal: kill
the riskiest unknowns first.*

**M1 — Daemon skeleton.** Fastify + WS, SQLite schema, project scanner, systemd
unit, `tailscale serve` ingress (ADR 0005), pairing/auth.

**M2 — Terminal tab.** Full node-pty(+tmux) ↔ xterm.dart, resize, reconnect.
This alone = usable remote-PC-in-pocket.

**M3 — Claude sessions.** Agent SDK integration, native chat UI, multi-session
per project, permission approve/deny, transcript persistence + resume.

**M4 — Dashboard + prompt library.** Project grid w/ status, session switcher,
prompt CRUD + variables + cross-project reuse.

**M5 — Notifications + polish.** FCM, deep links, theming (port your app_theme),
session search, offline transcript cache.

**M6 — Hardening.** Security pass, device mgmt screen, audit log viewer, iOS build.

**Desktop track (2026-10, [ADR 0015](docs/decisions/0015-desktop-client.md)).** The
same Flutter app, built for Windows: a workspace with tabs and split view, every
major model provider plus agent CLI presets and hand-off, a token/cost
dashboard, prompt history and "Improve prompt", a read-only system monitor, and
an always-on Max-plan usage meter with a "use it before it resets" push
([ADR 0020](docs/decisions/0020-plan-usage-sidebar.md)).
Status and next steps are in `docs/milestones.md` → "Desktop client".

**Multi-device chat ([proposal 58](docs/proposals/58-multi-device-chat.md)).**
- [x] Chat sessions fan out to every attached client; first permission/dialog answer wins
- [x] `stop()` closes attached sockets (1012 retry, 4404 stop)
- [x] On-device check: phone + Windows app on one chat (1.0.31)

**Project files API + transfer ([proposal 59](docs/proposals/59-project-files-transfer.md)).**
- [x] ADR 0030 project-file writes + `security.md` items + docs-map row
- [x] Daemon `project-files.ts`: list / read text (sha) / write text (409 on stale sha), project + session scoped, tests
- [x] Daemon raw download / upload (encapsulated plugin, caps, `wx` unless overwrite), tests; `reviewer` pass
- [x] App: project Files screen, Download, Upload here (+ desktop drag-drop), progress, overwrite prompt
- [ ] On-device check: >5 MiB binary round trip on phone and Windows

**Code editor ([proposal 60](docs/proposals/60-code-editor.md)).**
- [ ] Phase 1: re_editor core — 2 MiB perf check, highlight + themes, folding, find/replace, save + 409 dialog, Markdown/JSON preview, desktop tab, all entry points
- [ ] Phase 2: format (Prettier, dart format) + lint (ESLint → Error Lens gutter + inline), exec allowlist; `reviewer` pass
- [ ] Phase 3: git change gutter, blame hint, rainbow brackets, indent guides
- [ ] On-device check on phone and Windows per proposal 60

**Improve from chat ([proposal 63](docs/proposals/63-improve-from-chat.md)).**
- [x] Chat Improve opens a sheet: type, or pick a sent message or a Claude reply; Improve / Go deeper
- [x] Composer keyboard refocus after Improve; widget tests
- [x] On-device check: phone keyboard comes back; improve a Claude reply (1.0.35)

**Idea Scout ([proposal 66](docs/proposals/66-idea-scout.md)).**
- [x] `signals.py` scanner + skill pipeline; SDK session loads the skill and `researcher`
- [ ] First full run: report reviewed, spend per run recorded
- [ ] Monthly Schedule from the app; "Run now" ends with the done push

### Review 2026-11-19 — fix the base before new features

Work these top to bottom, one box per session. Each box = one PR with its tests. Details,
file pointers and acceptance tests are in the linked proposal; tick the box and fill the
proposal's *What shipped* when merged.

**Stop the bleeding ([68](docs/proposals/68-daemon-auth-hardening.md), [69](docs/proposals/69-daemon-reliability-ops.md), [70](docs/proposals/70-app-resilience.md)).**
- [x] 69 R1: PTY frame guard + process-level error handlers
- [x] 68 A1: close a device's sockets on revoke (4401)
- [x] 68 A4: global `/pair` attempt cap
- [ ] 68 A4 ops (owner): confirm nothing uses the raw TCP forward, then remove it (private ops note)
- [x] 70 C1: queue sends while disconnected
- [x] 70 C2: auth failure from close code / REST probe, not text match
- [x] 70 C3: shared Dio with timeouts
- [x] 70 C4: confirm before ending a session

**CI ([72](docs/proposals/72-ci-and-release-hygiene.md)).**
- [x] 72 Q1: `ci.yml` runs analyze + tests for app and daemon
- [x] 72 Q1: all five checks required on main, no bypass (2026-12-22, [87](docs/proposals/87-merge-through-github.md) step 1)
- [x] 72 Q2: daemon `tsconfig.json` + `typecheck`, clean, in CI
- [x] 72 Q4: `release.sh` builds before tagging; `--rollback`
- [x] 72 Q3: zod schemas on incoming WS frames
- [x] 72 Q5: widget tests for pairing, updater, terminal
- [ ] 72 Q6: license decision (owner)

**Daemon reliability ([69](docs/proposals/69-daemon-reliability-ops.md)).**
- [x] 69 R5: logger, error handler, graceful stop, real `/health`
- [x] 69 R2: reaper skips running turns and pending dialogs
- [x] 69 R3: SDK loop crash removes the session (test first)
- [x] 69 R8 + R7: `messages` index, retention, vacuum, nightly backup (`tool_use_id` deferred)
- [ ] 69 R7 ops (owner): set `VIBE_BACKUP_DIR` to a dedicated dir under the backups disk in the live unit
- [x] 69 R6: audit log records command text; `security.md` corrected
- [x] 69 R4: spike — does tmux survive a daemon restart? fix if not
- [ ] 69 R11: commit the real unit with memory caps; Node 20+ (do last in a session).
  Unit + CI on Node 20 committed 2026-11-23; left: live `/health` + chat + terminal after the deploy restart.
- [x] 69 R10: backpressure on PTY and chat sockets
- [x] 69 R9: Bash ask-list in Auto mode; `reviewer` pass
- [x] 69 R12: spikes out of `src/`

**Auth lifecycle ([68](docs/proposals/68-daemon-auth-hardening.md)).**
- [ ] 68 A3: ADR + box-side confirmation for pair-code mint and revoking another device; `reviewer` pass
- [x] 68 A2: 60-day idle token expiry
- [x] 68 A5–A8: name cap, file-edits cap + secret check, symlink re-check, DB mode 600

**App polish and client security ([70](docs/proposals/70-app-resilience.md), [71](docs/proposals/71-client-security.md)).**
- [x] 70 C5 + C6: draft persistence; newline on phone
- [x] 70 C9: bad frame skipped, not thrown
- [x] 70 C7: memoize + throttle streaming rebuilds (measure before/after)
- [ ] 70 C8: desktop minimize keeps sockets (repro first)
- [x] 70 C10 + C11: readable errors, Retry now, full tool output
- [ ] 71 S1: signed update manifest (two-release rollout); `reviewer` pass
- [x] 71 S2: no Android backup; transcript cache in private files, pruned
- [x] 71 S4: https-only pairing
- [ ] 71 S3: optional app lock

**On-device verification sweep.** Built but never checked on a device. Per row: test on the
phone (and Windows where it applies), fix what breaks, set the proposal and its README row to
`shipped` or back to `building` with the defect named.
- [ ] Chat rendering: 32 status line, 33 images, 34 links, 35 markdown, 36 thinking, 47 paste collapse, 48 file links, 57 timestamps
- [ ] Session controls: 25 modes, 37 model switch, 39 effort, 40 context/compact, 41 slash commands, 42 branch, 43 MCP
- [ ] Files and git: 45 PR/CI status, 46 file browser, 59 >5 MiB binary round trip
- [ ] Terminal: 38 key row
- [ ] Notes and prompts: 31 notes, 56 inbox batch, 61 rule packs
- [ ] Desktop: 49 non-maximized window, 55 mouse back/forward
- [ ] Swarm and limits: 65 tasks + leases, 67 continue after limit (real limit hit)
- [ ] Fix status drift in `docs/proposals/README.md` (59, 67; only vocabulary statuses)

**Tickets and Inbox ([74](docs/proposals/74-discord-ticket-front-door.md), [75](docs/proposals/75-project-management-and-notifications.md); [ADR 0033](docs/decisions/0033-inbox-and-push-targets.md), [ADR 0034](docs/decisions/0034-vibe-discord-daemon-socket.md)).**
Owner chose to build this now, alongside the open base items (75 G12). Tracks A and B are
independent and can run in parallel; C needs A1 and B1. Done when a collaborator's `#intake`
post becomes a ticket, the owner approves and builds it from the phone Inbox, and the ticket
closes in Discord with its full record in the daemon.
- [x] A1 daemon: `inbox` table, `notify()`, inbox routes, `/events` WS with focus suppression; move every `notifyDevices` caller (protocol `inbox.md`)
- [x] A2 app: Live → Inbox on phone and desktop (Needs you by project, then Running); `/events` client; read / done / snooze; desktop badge moves to Inbox
- [x] A3 app: push payload `{type, inboxId, target, targetId}`; four Android channels; desktop toasts open the workspace tab, with Approve / Deny actions (resolves the desktop-notification Note)
- [ ] A4 verify on phone + Windows (75 G8); ADR 0033 → Accepted
- [ ] B0 owner: bot app with Message Content intent; test category-only Manage Channels create/delete (no code). Owner decided 2026-12-10: skip the scratch server, set up directly on the real server with `vibe-discord/scripts/setup-server.ts`
- [x] B1 daemon: ticket tables (servers, members, tickets, events, attachments, outbox, FTS), `discord.sock` op set, Ollama triage, member admin REST (75 G10); `reviewer` pass
- [x] B2 `vibe-discord/`: discord.js gateway client, `#intake` triage + buttons, channel per ticket, pinned status, live mirror + attachments, close flow + `#ticket-log`, ignore bots / webhooks; own systemd unit with memory cap; CI job
- [ ] B3 end-to-end on the real server (scratch server skipped, 2026-12-10; `setup-server.ts --verify` + `--selftest`); `reviewer` pass on bot + socket; ADR 0034 → Accepted
- [x] C1 app: tickets per project (grouped list), dashboard counts, ticket detail (limited markdown, link confirm, attachments), ticket Search route, Discord admin screen
- [x] C2 ticket → work: approve / reject, Build in chat (plan mode), Make Task, state automation (G1), `list_tickets` / `resolve_ticket` (G2), reply via outbox, file from app, promote Note; `reviewer` pass
- [ ] C3 real server with the collaborator; 74 and 75 → `shipped`

**Project context pack ([77](docs/proposals/77-project-context-pack.md)).** A collaborator's
claude.ai Project stays current from one Google Doc built from the repo. Done when the pilot
partner's Project passes the ten known-answer questions and one partner ticket has made the
round trip.
- [x] P1 draft: skill prompt (grounding rules, Doc template, Project-instructions template, partner setup guide) + `collect.sh` with fixture-repo tests; pilot `docs/context/config.json` and `business-facts.md` template (in the pilot repo)
- [ ] P2 pilot by hand: generate the first pilot `CURRENT.md`; it must list all five known source conflicts as "being confirmed"; owner pastes it into the Doc; partner sets up his Project; run the ten questions
- [ ] P3 loop: CLAUDE.md rule "regenerate in the same PR when a fact source changes" in the pilot repo; one partner ticket → source updated → next Doc
- [ ] P4 ship the skill from VibeMobile as a user-level skill (every project's composer); generic defaults for projects without a product guide
- [ ] P5 publish: merge to main that changes `CURRENT.md` → Google Doc updated (Docs API, one Doc's access only); secret scan + denylist run first
- [ ] P6 weekly safety-net Schedule opens a PR only when something drifted; app button only if the pilot shows a need

**Ticket trail and review ([76](docs/proposals/76-ticket-trail-and-review.md)).** Gaps found in the
first week on a real server. Run in order, one step per PR; stop after T1 (owner, 2026-12-14). T1 is built as the loop dogfood (78 O5).
- [x] T1 bot: original post (text, jump link, re-uploaded attachments) as the first message in each ticket channel; idempotent; app-filed tickets too
- [x] T2 daemon: triage fills summary and a sensible type; fallback summary from the text
- [ ] T3 doc: project-management field review (prior art) → owner picks the field set
- [ ] T4 app: full ticket review view (workspace list + detail; phone full screen) with T3 fields; pop-out window only if still wanted

**Next phase — loops first, then everything else ([78](docs/proposals/78-orchestration-graph-and-loop.md), [79](docs/proposals/79-ui-overhaul.md)).**
Owner, 2026-12-16: primary goal = upgrade the loop/workflow machinery so it can build the rest.
Main goal: maximum throughput (parallel sessions, isolated workers, box limits drive the schedule; see 78 "Efficiency"). Two lanes run in parallel: A = O0a → O2 → O3 → O5, B = O0b + O1 → O1b → O4.
Owner reviews the plan before any step starts. One PR per step; owner approves merges.
- [x] P0 ship in-flight: merge PR #84 (77), then commit these planning docs (76, 78, 79, this section)
- [x] O0a security: turn off inbound cross-session messaging for daemon sessions (verified reachable 2026-12-16); `reviewer`
- [x] O0b spike: Claude workflows, `/goal`, `/loop` in SDK sessions; what they emit
- [x] O1 resource governor: system monitoring + admission control + budgets (loops and sessions stay within what the box can handle)
- [x] O1b parallel execution: per-worker worktree + cloned database + ports + shared caches, heavy-job queue sized to cores, CI offload for tests, throughput metrics
- [x] O2 runs: dependency graph (ready steps start in parallel), spawn with a brief, completion callback, run event log
- [x] O3 verification gate: tests, then a fresh reviewer session; capped retries; then the merge queue
- [x] O4 runs view (desktop + phone): run tree, lanes, checkpoints in the Inbox, headroom gauge (first slice of 79)
- [x] O5 dogfood: 76 T1 through the loop end to end → Phase 1 done
- [ ] O9a drain before restart (daemon #152 and app card #157 merged 2026-12-22, three real-CLI trials passed; left: "Restart now" button with an ADR + `reviewer` pass, and a real-CLI retry of #157's faster `ready`) ([82](docs/proposals/82-drain-before-restart.md)): owner-only drain mode, safe-point turn to busy sessions, restart when all safe (replaces cross-session messaging for this)
- [ ] Phase 2, each as a run: O6–O10 (78); 79 U0–U5 + U1b (lag readout, IA, Inbox by state + project page + ticket priority/links = 76 T3, design pass, ticket view = 76 T4, performance; U1b wireframes during O5); code editor: E1 owner repro list → fixes (suspects: re-open doesn't jump to line, silent "not paired" on open, window may not come to front; phone perf check never done), E2 proposal 60 phases 2–3 (format/lint, git gutter/blame) only if still wanted; 76 T2; C3 + paperwork (B0/B3/C3, ADR 0034, 74/75 shipped); cleanup (close 05, ADR 0011, B0 scratch steps, 64 header, 27/28 README rows); owner-only ops (68 A4 raw TCP forward, 69 R7 backup dir, 72 Q1 required checks, 72 Q6 license, PLAN.md:51 placeholder, A4 Windows checks → ADR 0033)

**Roadmap view ([83](docs/proposals/83-roadmap-view.md)).** Plan only (owner 2026-12-18): not building yet.
- [ ] R0 docs parseable: WORKFLOW.md rules (exact Status word on line 3, milestones as checkboxes, handoff "## Next") + drift report in `retrofit-workflow`; fix drift in VibeMobile and construction-platform
- [ ] R1 daemon `roadmap.ts` parser (PLAN checkboxes, proposal Status, newest handoff Next) + `GET /projects/:id/roadmap`, `GET /roadmap`
- [ ] R2 app: Roadmap section on the Project Overview (Now / Next / Later / Done) + "All projects" portfolio (Workspace empty state, sidebar link; phone Home status line)
- [ ] R3 actions: Work on this · Open source · Fix drift (start sessions; files stay read-only)
- [ ] Widen R0 to other projects

**Ticket review and batch close ([85](docs/proposals/85-ticket-review-batch-close.md)).** Building (owner 2026-12-20).
- [x] A daemon: `built_note`, `close_built`, review from approved, resolve note, batch + clear routes; `reviewer` pass (#136)
- [x] B app: built chip/badge on all open states, Built filter, multi-select + batch bar, results sheet (#138)
- [x] Deploy: daemon restarted, app v1.0.47

**Merge through GitHub ([87](docs/proposals/87-merge-through-github.md)).** Building (owner 2026-12-22).
- [x] 1 GitHub settings: required checks, auto-merge, merge commits only; `release.sh` merges through a PR (#159)
- [x] 2 merge screen shows the PR, base and checks, with Open on GitHub · 3 daemon refuses Approve for a GitHub project
- [ ] Deploy (daemon + app), then check the screen and Open on GitHub on the phone

**Approvals (2026-12-22).**
- [ ] Pairing guard: alert on every new device, pairing commands always ask (#162; needs a daemon restart and an app release)
- [ ] Ask mode asks even where CLI allow rules would skip it (#163)
- [ ] Owner decides: Auto mode's out-of-scope prompts (skipped by the same allow rules; about 75 a day if restored as is) and commands in Plan mode

**Style lab ([84](docs/proposals/84-style-lab.md)).** Accepted 2026-12-20; on `ui/style-lab`, nothing ships without a keep.
- [x] L0 direction boards: owner picked A · Quiet + status strip (#137)
- [ ] L1 tokens ✓ · LAB ✓ · L2 chat blocks ✓ · L3 Inbox ✓ · L4 pill diet ✓ · L5 status strip + Live Update ✓ · L6 a11y ✓ (all on `ui/style-lab`, none tried on a device) · L7 perf
- [ ] Keep/drop table; kept items land on main one PR each

**Workspace tab groups ([86](docs/proposals/86-workspace-tab-groups.md)).**
- [x] Server limits in `/system`, tab cap from them, tabs grouped by project (#143)
- [x] App release 1.0.48

**After the base is fixed:** pick from [73](docs/proposals/73-post-review-direction.md). Code
editor phases (proposal 60) wait until then.

## 7. Open questions / risks

- **Agent SDK auth:** confirm SDK uses your existing `claude` CLI login/credentials
  vs. needing an API key. (Verify in M0 — changes cost model.)
- **TUI parity gaps:** some interactive Claude features (slash-command pickers)
  render differently in headless; map them in chat UI or fall back to terminal tab.
- ~~**Node 18 → 20:**~~ Done (proposal 69 R11): the user unit
  (`vibe-daemon/deploy/vibe-daemon.service`) runs nvm Node 20 via `VIBE_NODE`; CI
  tests on 20. Hazard stays: run `npm install` / `npm rebuild better-sqlite3 node-pty`
  under that same Node, or native modules get the wrong ABI and the daemon fails on
  restart. Server health → Diagnostics flags the drift (proposal 29).
- ~~**tmux dependency:** decide tmux-backed PTY (survives restart) vs. raw node-pty.~~
  Decided: tmux-backed — see `docs/decisions/0004-tmux-backed-pty.md`.
- **Plan mode is not a hard boundary (found in C2 review, 2026-12-10):** the daemon's
  `canUseTool` only sees calls the CLI asks about; settings allow rules, read-only Bash and
  preapproved WebFetch hosts run without it, even in plan mode (spike M17). Ticket-started
  sessions are locked with a PreToolUse hook; ordinary plan sessions are not. Decide whether
  every plan session should get the same read-only hook.
- **Multi-device sync:** if you use 2 phones, sessions are server-side so it's fine,
  but UI state sync is future work.

## 8. Existing prior art to study (M0 research)

- Conductor / Claude Code mobile wrappers, `claude-code-webui`, Happy Coder app,
  vibetunnel, ttyd + xterm patterns. Borrow transport/UX ideas, not code.
