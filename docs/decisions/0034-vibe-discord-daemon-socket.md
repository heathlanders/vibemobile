# ADR 0034 — vibe-discord talks to the daemon over a dedicated Unix socket

**Status:** Proposed (2026-12-10). Replaces the "narrow bot token" idea in
[proposal 74](../proposals/74-discord-ticket-front-door.md) (Security rules). Needs a
`reviewer` pass before the bot touches a real Discord server. API:
[discord-socket protocol](../protocols/discord-socket.md).

## Context

`vibe-discord` is a separate process (own systemd user unit, own memory limit) that turns
Discord posts into tickets held by the daemon. It must call the daemon to triage text, create
tickets, mirror messages and read the outbox ([75](../proposals/75-project-management-and-notifications.md)
Q11). Proposal 74 planned a "narrow bot token" over localhost HTTP. Checking the code shows
that is a bigger change than it sounds:

- **Device tokens have no scopes.** `auth.ts` looks up a Bearer token by sha256 in `devices`
  (60-day idle expiry) and a global `onRequest` hook in `app.ts` guards every route except
  `/health` and `/pair`. A scoped token means a scope check on every route.
- **Ticket text is hostile.** Triage reads posts from anyone the collaborator lets in. A
  Task body enters a session's first prompt as an instruction, and dispatch starts auto mode
  (`tasks.ts`, `task-routes.ts`). The bot-facing surface must never create Tasks or sessions.
- **There is precedent.** `hook.ts` already serves `~/.config/vibe-daemon/hook.sock`, mode
  600, where filesystem access is the auth.

## Decision

1. **A second Unix socket, `~/.config/vibe-daemon/discord.sock`, mode 600, same Unix user.**
   It is the only way `vibe-discord` reaches the daemon. No bearer token, no change to
   `auth.ts`, no new HTTP route. The daemon never connects to the bot.
2. **Allowlisted ops only.** The socket speaks a small fixed request set (server map lookup,
   member role, triage, ticket create / state change / event append, a read-only "which message ids are not mirrored yet" check, attachment store, outbox
   read + ack, merge, search, pending-state stream). Anything else gets
   `{"ok":false,"error":"unknown_op"}`. There is no op that creates a Task or a session, runs
   a command, reads a file outside the ticket store, or edits settings.
3. **The daemon enforces roles.** State changes and merges carry the actor's Discord ID; the
   daemon checks the actor against its own members table. A compromised or buggy bot cannot
   approve a ticket by claiming to be the owner's button click without the owner's ID, and
   the daemon rejects collaborator IDs for owner-only actions.
4. **Admin lives only in VibeMobile (G10).** The server → project map and collaborator
   Discord IDs are edited by the owner's paired device over normal REST. The bot has no admin
   op. An unknown guild returns `unknown`, and the bot leaves it.
5. **Triage runs on the local Ollama model, not the owner's Claude login.** The collaborator
   triggers triage and reads its output, which the Claude subscription terms treat as use
   "on behalf of" someone else (proposal 74, owner decision T1). `triage.ts` calls Ollama
   (`VIBE_OLLAMA_URL`, as in `providers.ts`) with a plain HTTP chat request: no tools, JSON
   output format, a string system prompt, 20 s timeout, a cap on in-flight calls, a short
   `keep_alive` so the model leaves RAM soon after use. The output is validated against the
   verdict schema; anything else is treated as "untriaged". Model configurable
   (`VIBE_TRIAGE_MODEL`).
6. **Ticket text is untrusted everywhere.** Triage has no tools. Slugs are cleaned to
   `[a-z0-9-]` and length-capped. The app renders limited markdown and asks before opening
   links (75 G6). Ticket text reaches a session only framed as data.
7. **Replies from the app (Q11).** The daemon writes an outbox row; the bot reads it over the
   socket, posts as itself prefixed with the owner's name, and acks with the Discord message
   id. The bot learns of app-side changes through a long-lived stream on the same socket
   (see protocol), not by the daemon calling out.
8. **Retention (G7).** Mirrored messages are kept forever. Attachments are kept; the daemon
   raises an Inbox warning when the ticket-files dir on the data disk (ADR 0025) passes a
   configurable size, default 5 GB. Nothing is deleted automatically.

## Consequences

- **The socket's file permissions are the security boundary.** Any process running as the
  owner's Unix user can open `discord.sock`. That user can already reach `hook.sock` and read
  the daemon DB directly, so this adds no new class of access. A process under another user
  cannot connect.
- No auth code changes, so no new risk to the device-token path. The cost is a new listener
  to review: framing, size caps, and the op allowlist are the attack surface.
- A compromised bot can still file junk tickets, read ticket history, and send triage text
  (which runs on local Ollama: it costs box RAM and CPU, capped by the in-flight limit and
  the triage rate limit). It cannot approve, merge or close as the owner, build, or touch
  sessions. Limits: per-op rate caps and the triage in-flight cap.
- Sessions get peer tools **in-process** (not on this socket): `list_tickets` (read-only,
  data framing) and `resolve_ticket`, which only sets an app-side "built, awaiting owner"
  flag. It never changes Discord-visible state and is refused in plan mode (75 G2).
- Bot and daemon restart independently. The bot reconnects with backoff and re-syncs from the
  pending-state stream; the daemon keeps the outbox so nothing is lost while the bot is down.
- Needs: new `discord-socket.ts`, `tickets.ts`, `triage.ts`, the
  `vibe-discord/` workspace and unit, and control tests (non-allowlisted op refused, wrong-role
  actor refused, oversize frame and attachment refused, socket mode 600).
- Same-user trust means the socket is no defence against an Auto-mode agent with Bash (it
  runs as the same user). That is the existing residual risk from ADR 0032, not a new one.

## Alternatives rejected

| Option | Why not |
|---|---|
| Scoped HTTP bearer token | An auth change to every route; a leaked token works over localhost HTTP from any process or user on the box, not only the owner's. |
| Bot holds a full device token | Can do everything a paired device can: sessions, dispatch, files, git. Far too much for a process that reads public text. |
| Inbound HTTP interactions endpoint | Adds ingress and breaks ADR 0005 (`tailscale serve` is the only ingress). The gateway client stays outbound-only. |
| Daemon calls the bot (webhook / HTTP) | A second listener, and the bot would need its own auth. Pull over the existing socket is simpler. |
