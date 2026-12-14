# 74 — Discord as a ticketing front door (`vibe-discord`)

**Status:** accepted 2026-12-10 (owner: build now, 75 G12). Design Q1–Q7 decided 2026-12-09; Q6 amended, triage model, transport and admin decided 2026-12-10 (below and in [75](75-project-management-and-notifications.md)). Decisions: [ADR 0034](../decisions/0034-vibe-discord-daemon-socket.md) (proposed). Build steps: PLAN.md Milestone "Tickets and Inbox".
Prior-art check done 2026-12-09. Not accepted; no code. The VibeMobile side (notification
centre, ticket views) is split out to [75](75-project-management-and-notifications.md).

## Why

The owner builds several projects from this harness. A collaborator lives on his phone in
Discord and already brainstorms there. Discord becomes the place where ideas, bugs and updates
are filed, discussed and confirmed, in the open. **The owner's backend on the box is the source
of truth; Discord is only the collaboration UI.**

## Flow

1. A collaborator posts an idea / bug / update with context in `#intake`.
2. The bot triages it (AI, no tools) and checks for duplicates, then replies with a proposal and
   buttons. The poster taps to confirm.
3. The bot creates a private ticket channel in the right category, named from the backend's
   per-project number: `BUGS / #591-fix-mobile-app-button`.
4. The owner reviews: approve, reject, or ask questions in the channel (`needs info`).
5. Approved → the ticket shows in VibeMobile's Inbox as approved; the owner builds it from there (75).
6. The bot posts state-only progress into the channel (build started, merged).
7. The owner marks **Ready for review**; the collaborator (or the owner) confirms it works.
8. On close the bot posts one line to `#ticket-log` and deletes the channel. The full record is
   already in the backend.

## Decisions (owner, 2026-12-09)

| # | Question | Decision |
|---|----------|----------|
| Q1 | Which projects? | One bot, invited to any number of Discord servers. **Each server maps to one project.** Ticket numbers are per project. The backend holds a server → project allowlist; the bot ignores and leaves unknown servers. |
| Q2 | Grouping inside a server | Categories by type: **BUGS, FEATURES, UPDATES**, plus `#intake` and `#ticket-log`. Triage picks the type, the poster can change it. (Also gives 3 × 50 open-channel headroom.) |
| Q3 | Intake granularity | **One post → one proposal**, with a **duplicate / already-done check** against the backend (below). No gathering of several messages. |
| Q4 | Who closes | Owner marks **Ready for review**; collaborator **or owner** confirms. "Still broken" → back to in progress. Unconfirmed after 3 days → auto-close as `done (unconfirmed)`. Owner can force-close. |
| Q5 | Who may do what | Roles held in the backend per server, keyed by Discord user ID (not Discord roles). See table. Ticket channels are private to owner + collaborators. |
| Q6 | What approval does in VibeMobile | ~~Creates a **Note**~~ **Amended 2026-12-10 ([75](75-project-management-and-notifications.md) Q2):** creates no Note; the approved ticket itself is the work item, with "Build in chat" / "Make Task" in the app (owner tap only). The bot never creates a Task. |
| Q7 | Where the bot runs | Its own process and systemd unit, `vibe-discord/` next to `vibe-daemon/`. Restarting it never touches sessions; own memory limit. |

| Action | Owner | Collaborator | Anyone else |
|---|---|---|---|
| Post in `#intake` → triage proposal | ✅ | ✅ | ignored, logged |
| Create ticket from proposal | ✅ | ✅ | — |
| Approve / reject / needs info | ✅ | ❌ | — |
| Chat in ticket channel | ✅ | ✅ | channel hidden |
| Ready for review | ✅ | ❌ | — |
| Confirm done / still broken | ✅ | ✅ | — |
| Force-close, `/merge` | ✅ | ❌ | — |

Public app users get their own channels (`#questions`, `#suggestions`) that the bot does **not**
watch. Owner or a collaborator rewrites a worthwhile suggestion into `#intake`, so public text
never reaches triage or the backend directly.

## Ticket states

`proposed → in review → needs info ⇄ in review → approved | rejected → in progress →
ready for review → done (confirmed | unconfirmed)`; `still broken` returns to `in progress`.

The channel name is fixed at creation (Discord throttles renames to roughly 2 per 10 min). State
lives in the backend and in a pinned status message the bot edits.

## Triage and the duplicate check

1. Keyword pre-filter (SQLite FTS) over the project's open tickets and those closed in the last
   ~90 days → top 5–10 candidates.
2. One locked-down LLM call gets the post plus candidates' titles/summaries, returns JSON:
   `verdict` (`new` / `matches #N` / `done in #N`), `type`, `title`, `summary`, `missing[]`.
3. The bot replies with buttons:

| Verdict | Buttons | Effect |
|---|---|---|
| New | Create · Change type · Not a ticket | New ticket channel |
| Matches open #N | Add to #N · It's different | Post is copied into #N ("added by …"), recorded on #N |
| Done in #N | Still broken · Never mind | New ticket linked "regression of #N" with #N's summary |

The AI only suggests; a person always taps. Owner-only `/merge A into B` fixes misses.

**Model (amended 2026-12-10, owner decision T1): local Ollama, not the owner's Claude login.**
The collaborator triggers triage and reads its output; the Claude terms forbid routing
subscription credentials "on behalf of" others ([legal and compliance](https://code.claude.com/docs/en/legal-and-compliance),
[consumer terms](https://www.anthropic.com/legal/consumer-terms)), and enforcement would hit
the login that runs all of VibeMobile. Ollama is already wired (`VIBE_OLLAMA_URL`,
`providers.ts`); a model like `qwen3.5:9b` is installed. Call: no tools, JSON format, schema-checked
output, 20 s timeout, short `keep_alive` (RAM; the box has hit OOM). Weaker duplicate checks
are the accepted cost; the FTS pre-filter carries most of it and a person always taps. If
triage fails or Ollama is down, the bot offers "create untriaged". (Rejected: API key on Haiku,
~$1/month; subscription login, grey.) See [ADR 0034](../decisions/0034-vibe-discord-daemon-socket.md).

**Which model where (rule for every later feature):** if the collaborator (or any Discord user)
triggers an LLM call, or its output is posted to Discord without the owner writing or
approving it, it runs on local Ollama or uses no LLM. Work the owner starts in VibeMobile on a
ticket ("Build in chat", "Does this fit?", Tasks) is the owner's own Claude Code use and runs on
the owner's subscription as usual. Applied to the ideas below: voice-note transcription and
the weekly digest run locally; changelog drafts are owner-triggered and owner-approved before
posting; progress posts carry state only, no LLM.

## Backend (source of truth)

- Tables, sketch: servers (→ project), members (role), tickets (project, number, type, state,
  title, summary, channel, links: related / regression-of / promoted-from Note / Task), ticket events
  (mirrored messages, state changes, who).
- **Mirror live, not on close.** Every message and attachment is saved as it is posted.
  Attachment files are downloaded at once (Discord CDN links are signed and expire). Delete on
  close then loses nothing; **never delete a channel whose export is incomplete.**
- Attachment files live on the data disk (ADR 0025), not on `/`.

## Security rules

- **Outbound only.** `vibe-discord` is a gateway client; button clicks arrive as gateway
  `INTERACTION_CREATE`. No HTTP interactions endpoint, no inbound webhooks. ADR 0005 holds.
- **Dedicated Unix socket, not a token** (decided 2026-12-10, 75 G11): the bot reaches the
  daemon only over `~/.config/vibe-daemon/discord.sock`, mode 600, with an allowlisted op set
  (tickets, triage, attachments, outbox). No sessions, no dispatch, no Tasks, no pairing, no
  change to device auth. [ADR 0034](../decisions/0034-vibe-discord-daemon-socket.md),
  [protocol](../protocols/discord-socket.md). **`reviewer` pass** before a real server.
- **Admin only from VibeMobile** (75 G10): server → project map and collaborator IDs are
  edited on the owner's paired device. The bot has no admin commands.
- **Ignore bots and webhooks:** drop any message with `author.bot` or `webhook_id`; match
  people by user ID only (the claude-code-action `[bot]` actor bypass is the cautionary case).
- **Strip zero-width and hidden-markdown characters** from triage titles and summaries before
  the owner sees them at approval.
- **Attachments are untrusted files:** size cap, stored on the data disk, never executed;
  the voice-note transcription path treats them as hostile input too.
- **Triage has no tools.** Worst case from a hostile post is a bad suggestion a person rejects.
  Slugs are cleaned to `[a-z0-9-]` and length-capped.
- **Never Tasks from the bot.** A Task body enters a session's first prompt as an instruction and
  dispatch starts auto mode (`tasks.ts`, `task-routes.ts`). Ticket text reaches a session only
  framed as data, and a Task only by the owner's tap in the app (75 Q2).
- **Discord Manage Channels only on the ticket categories; never `MANAGE_ROLES`.** Docs
  conflict on whether a category-level grant is enough; staff statements and the positions
  endpoint say the category is the permission context (checked 2026-12-10). Create with
  `parent_id` and **no** `permission_overwrites` so the channel inherits the private category.
  Still test on a scratch server first.
- **Progress posts carry state only**, never session content or code.
- One bot token covers every server; keep it only on the box. Needs the Message Content intent
  (free and unverified under 100 servers / 10k users); it also gates the `attachments` field,
  so live mirroring depends on it.

## Prior art (checked 2026-12-09)

Nothing found does the whole loop: AI triage the poster confirms, the owner's numbering,
structured export with files into a self-hosted backend, no inbound traffic.

| Option | Verdict |
|---|---|
| [Ticket Tool](https://ticket-tool.app) | Channel per ticket, transcripts, log channel. Pro ($12/mo/server) API can be polled, but create can't set a channel name, transcripts are HTML, and triage still needs our own bot. Not worth it. |
| [discord-tickets/bot](https://github.com/discord-tickets/bot) | GPL-3.0, discord.js, active. Built around staff panels and a web portal; stores attachment URLs not files. Borrow its archiver's paging idea, don't fork. |
| [Open Ticket](https://github.com/open-discord-bots/open-ticket) | HTML transcripts upload to the maintainer's server. Ruled out. |
| Tickets.bot | Shut down 2025-03; self-host needs ~7 services. Ruled out. |
| AI ticket bots (Ticket Tool AI, Cipher, Ticketly, AutoTicket) | Support-desk deflection, not draft-and-confirm. Snippets only, unverified. |
| Dispatch | Discord → GitHub issues with approve queue. Ends in GitHub, not here. |
| Discord forum channels | Zero-code alternative: post per ticket, tags as states, archive not delete. Rejected in favour of channel per ticket (owner's call). |

**Verdict: build a small discord.js bot.** Confidence medium.

## Case against (kept, not softened)

- It's a ticketing system for a team of two. A forum channel gets ~80% of the value with no code.
- Channel-per-ticket + delete brings the Manage Channels blast radius, the 50-per-category cap,
  rename throttling, and permanent loss if an export fails. Mitigated by live mirroring and
  "never delete on incomplete export", not removed.
- An LLM in the path is a prompt-injection surface even without tools (misleading summary).
- Another process, another long-lived secret, discord.js upkeep, on a box that has hit memory
  limits.

## Phases

0. **Prep:** ADR 0034 (socket, written, proposed); scratch-server test of category-level permissions.
1. **MVP:** `vibe-discord` unit; server → project map and members; `#intake` triage with the
   duplicate check; ticket channels, states, pinned status; live mirroring; close flow,
   `#ticket-log`; approval marks the ticket approved (no Note, 75 Q2). `reviewer` pass before it touches a real server.
2. **Loop back:** link Task ↔ ticket; state-only progress posts; "Draft ticket from this";
   stale nudges and digest (ideas below).
3. **VibeMobile side:** proposal 75.

## More ideas (owner wants all of these, 2026-12-09; prior art unchecked, not yet phased)

- **Draft ticket from this** *(owner wants it, phase 2)*: right-click on a public message,
  visible to owner + collaborators only. Copies it into `#intake` as a draft credited to the
  original poster, for editing before triage.
- **Voice notes → text.** The collaborator is on his phone; Discord voice messages are
  attachments. Transcribe locally on the box before triage.
- **Bug template prompts.** Triage's `missing[]` asks for device, screen, steps, screenshot.
- **Test link on Ready for review.** Post the APK / preview build link so confirming is one tap.
  Must not add ingress to the box.
- **Tell the requester.** When a ticket that came from a public suggestion ships, post a short
  note in the public channel crediting them.
- **Public changelog.** On release, the bot drafts notes from closed tickets into a public
  `#updates` channel; owner approves before posting.
- **Stale nudges.** `needs info` unanswered 2 days → ping; `ready for review` → reminder before
  auto-close.
- **Weekly digest** in `#ticket-log`: opened, closed, waiting on whom.
- **Urgent flag.** Collaborator marks a ticket urgent → push to the owner's phone.
- **`/ticket search`** over the backend history from Discord.

## Update 2026-12-10

Owner decided to skip the scratch server and set up directly on the real server with
`vibe-discord/scripts/setup-server.ts`. The bot gets a temporary setup grant (Manage Channels,
Manage Roles server-wide); the owner removes it afterwards and `--verify` checks it is gone.

## Update 2026-12-11

Owner buttons moved to the app: the pinned status shows only Confirm and Still broken at
`ready_for_review` (the only actions a collaborator may take), since Discord cannot show buttons
per user. The bot re-renders open tickets' status messages on connect. The ticket's poster is
pinged (one user id, never `@everyone` or roles) on approved, rejected, needs info, ready for
review, a force close and app replies, but not on in progress, the auto-close or their own
actions. The owner's name for app replies is looked up by id (daemon `outbox.list` now carries
`owner` and `author`; `ticket.search` hits carry `author`) instead of learned from a button press.

## Open questions

- ~~Retention~~ **Decided (75 G7):** messages forever; attachments kept with a size warning (default 5 GB).
- ~~Does a ticket with no Discord origin (filed from VibeMobile) get a channel?~~ **Decided in
  75 Q10 (2026-12-10): yes, always, when the project has a mapped server; starts `approved`.**
