# ADR 0035 — Approve everything setting

**Status:** Accepted (2026-12-17, owner decision).

## Context

In Auto mode two tripwires still send calls to the phone: the file-scope check
(`file-scope.ts`: file tools outside the session cwd, registered projects and `~/.claude`,
audited `permission.out_of_scope`) and the Bash ask-list (`bash-scope.ts`, proposal 69 R9).
In practice this meant dozens of prompts in a few hours for harmless paths such as a Write to
`/tmp`, and many of them timed out unanswered. The owner asked for one switch that makes
every permission approved.

## Decision

A global setting `permissions.approve_all` (boolean, default `false`) in the typed settings
store (ADR 0026), set only by a paired device through `PUT /settings`. When it is `true` and
the session is in Auto mode, `PermissionGate` auto-allows a call the two tripwires would have
sent to the phone. It is read per call (a cheap `settings` row read, only when a call is
out of scope), so flipping it needs no restart. Each such decision is audited as
`permission.auto_allow` with ` [approve_all: out of scope or ask-list]` appended to the detail.
The app shows it as a switch on the Session rules & storage screen, with one confirm
dialog when turning it on.

Unchanged: Ask and Plan mode; `AskUserQuestion` and `ExitPlanMode` round-trips; file leases;
the native engine's root confinement; and the ticket-origin plan lock (security.md #37), which
runs before the gate and so still denies everything but reads in a ticket session until the
owner approves its plan.

## Consequences

- The owner accepts the risk: with the setting on, a prompt-injected Auto session can touch
  any file the daemon user can and run any shell command without a prompt. The remaining
  controls are the audit log, the ticket plan lock, Ask mode and the OS user's own permissions.
- Default off, so nothing changes until the owner flips it; flipping it back restores the
  tripwires immediately.
- The audit log stays complete: no decision goes unrecorded, and the marker lets a reviewer
  separate calls that were only allowed because of this setting.

## Review fixes (2026-12-17)

The `reviewer` pass found that the gate's auto-allow flag is also on in Plan mode, so the first
version leaked into Plan sessions, including ticket-origin ones (whose read tools pass the lock).
Fixed:

- The setting applies only while the session's mode is `auto`.
- A ticket-origin session in plan mode may read only inside its own checkout: the PreToolUse hook
  denies `Read`/`Glob`/`Grep` paths outside it (not `~/.claude`, not other projects). The hook
  runs before Claude Code's settings allow rules, so owner-level allow rules in
  `~/.claude/settings.json` don't widen it either.
- A settings read that throws asks instead of approving.

Residual: the setting lives in the daemon DB, which an Auto session can write directly (no
`settings.update` audit row). Sessions could already write the DB; this setting makes that a
one-command way to turn the tripwires off. Not closed here.
