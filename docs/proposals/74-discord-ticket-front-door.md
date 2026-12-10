# 74 — Discord as a ticketing front door (`vibe-discord`)

**Status:** idea 2026-12-09, design worked through with the owner the same day (Q1–Q7 below).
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
5. Approved → a Note lands in that project's VibeMobile Inbox. The owner builds it from there.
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
| Q6 | What approval does in VibeMobile | Creates a **Note**, never a Task. Building VibeMobile's side out is proposal 75. |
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

**Model:** the daemon's existing locked-down Agent SDK call, as in `vibe-daemon/src/titler.ts`
(`tools: []`, `settingSources: []`, `mcpServers: {}`, `maxTurns: 1`, `persistSession: false`,
Haiku). Runs on the owner's Claude login; no API key. If triage is unavailable, the bot still
offers "create untriaged". Subscription terms for a bot others talk to: **unchecked**. Fine for
the owner's own team; a product would need an API key.

## Backend (source of truth)

- Tables, sketch: servers (→ project), members (role), tickets (project, number, type, state,
  title, summary, channel, links: related / regression-of / Note / Task), ticket events
  (mirrored messages, state changes, who).
- **Mirror live, not on close.** Every message and attachment is saved as it is posted.
  Attachment files are downloaded at once (Discord CDN links are signed and expire). Delete on
  close then loses nothing; **never delete a channel whose export is incomplete.**
- Attachment files live on the data disk (ADR 0025), not on `/`.

## Security rules

- **Outbound only.** `vibe-discord` is a gateway client; button clicks arrive as gateway
  `INTERACTION_CREATE`. No HTTP interactions endpoint, no inbound webhooks. ADR 0005 holds.
- **Narrow bot token to the daemon** (localhost): create/read tickets and Notes, run triage,
  read task state. No sessions, no dispatch, no pairing. Today device tokens have no scopes
  (`auth.ts`), so this is an auth change → **ADR + `reviewer` pass** (per proposal 73).
- **Triage has no tools.** Worst case from a hostile post is a bad suggestion a person rejects.
  Slugs are cleaned to `[a-z0-9-]` and length-capped.
- **Notes, never Tasks.** A Task body enters a session's first prompt as an instruction and
  dispatch starts auto mode (`tasks.ts`, `task-routes.ts`). Notes are framed as data.
- **Discord Manage Channels only on the ticket categories.** Untested: whether a category-level
  grant is enough to create/delete there. Test on a scratch server first.
- **Progress posts carry state only**, never session content or code.
- One bot token covers every server; keep it only on the box. Needs the Message Content intent
  (free under 10k users).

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

0. **Prep:** ADR for the bot token scope; scratch-server test of category-level permissions.
1. **MVP:** `vibe-discord` unit; server → project map and members; `#intake` triage with the
   duplicate check; ticket channels, states, pinned status; live mirroring; close flow,
   `#ticket-log`; approval → Note. `reviewer` pass before it touches a real server.
2. **Loop back:** link Note/Task ↔ ticket; state-only progress posts; "Draft ticket from this";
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

## Open questions

- Retention: how long are mirrored messages and attachments kept?
- Does a ticket with no Discord origin (filed from VibeMobile) get a channel? Leaning yes, so
  the collaborator sees all work. Decide in 75.
