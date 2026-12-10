# Deploy — vibe-discord

The Discord ticket bot ([proposal 74](../../docs/proposals/74-discord-ticket-front-door.md),
[ADR 0034](../../docs/decisions/0034-vibe-discord-daemon-socket.md)). It is a gateway client:
outbound only, no HTTP server, no interactions endpoint. It talks to the daemon only over
`~/.config/vibe-daemon/discord.sock` ([protocol](../../docs/protocols/discord-socket.md)).
These steps are operator actions; nothing here is run from application code.

## Install (user unit)

The unit assumes the repo at `~/vibemobile` and Node 20 at the nvm path in `VIBE_NODE`.

```bash
cd vibe-discord
PATH="$(dirname "$VIBE_NODE"):$PATH" npm ci --cache /data/cache/npm   # ADR 0025: no cache on /

install -m 600 /dev/null ~/.config/vibe-discord.env   # then add the variables below
systemd-analyze --user verify deploy/vibe-discord.service
cp deploy/vibe-discord.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now vibe-discord
journalctl --user -u vibe-discord -f
```

The unit is sandboxed (`ProtectSystem=strict`, `ProtectHome=read-only`, `PrivateTmp`, address
families limited to Unix and IP, kernel tunables/modules protected, `LockPersonality`). A user
manager that lacks the privileges may reject one of them (`status=218/CAPABILITIES` or
`226/NAMESPACE`); drop that line and note it, the rest still applies. The socket directory is
listed in `ReadWritePaths` so it stays reachable.

Restarting the bot never touches sessions or the daemon. The bot reconnects to the daemon with
backoff, and re-syncs on every connect (outbox, open tickets, closed tickets whose channel is
still there).

## Environment (`~/.config/vibe-discord.env`, mode 600)

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token. Read from the environment only; never logged. One token covers every server. |
| `VIBE_DISCORD_SOCKET` | no | Daemon socket. Default `~/.config/vibe-daemon/discord.sock`. |
| `VIBE_TICKET_FILE_MAX` | no | Per-file cap in bytes (default 25 MB). Keep equal to the daemon's value; larger files are skipped and noted. |
| `VIBE_NODE` | no | Node 20 binary for the unit. |

The daemon side needs `VIBE_TICKET_FILES_DIR` set (on the data disk) or attachments are not
stored, and the server must be mapped to a project with its members in VibeMobile (admin is
app-only). The bot leaves any server the daemon does not know.

## Discord application setup

- **Gateway intents:** Guilds, Guild Messages, **Message Content** (privileged; switch it on in
  the developer portal. It also gates the `attachments` field, so live mirroring needs it).
  Guild Members is not used.
- **Server layout** (`scripts/setup-server.ts` does this; see "Server setup script" below, or create by hand): a channel named `intake`, a channel named `ticket-log`,
  and three **private** categories named `BUGS`, `FEATURES`, `UPDATES` (case-insensitive) that
  only the owner, collaborators and the bot can see. Ticket channels are created under the
  matching category with no overwrites of their own, so they inherit that privacy.
- **Bot permissions** (grant at the server or on the channels/categories named here): View
  Channels, Send Messages, Embed Links, Attach Files, Read Message History, Pin Messages (or
  Manage Messages), and **Manage Channels on the three ticket categories** (to create and delete
  ticket channels). Never grant Manage Roles or Administrator; the bot needs neither. Scratch-test
  the category-level Manage Channels grant first (proposal 74, Security rules).
- **Threads:** deny **Create Public Threads** and **Create Private Threads** for everyone on the
  three ticket categories (the bot mirrors threads under a ticket channel, but the close flow
  must read them all before deleting, so fewer is safer). The bot needs **Manage Threads** on the
  categories so it can list archived private threads; if it cannot list them, a closed ticket's
  channel is kept (never deleted) and retried at the next start.
- **Slowmode on `#intake`:** set a channel slowmode (for example 30 s). The bot also allows one
  triage per person per 30 s, but slowmode keeps the channel readable.
- OAuth scopes: `bot` and `applications.commands` (for `/merge`).
- **`/merge from:<n> into:<n>`** (owner only; the daemon decides) is registered per allowed
  server at start over Discord's REST API (outbound only). Replies are visible only to the caller.

## Server setup script

`scripts/setup-server.ts` reconciles the layout and permissions above over Discord's REST API (it
never logs in to the gateway). It reads `DISCORD_TOKEN` from `~/.config/vibe-discord.env`. It
creates what is missing, merges only the overwrites for @everyone, the bot and the given people,
and never deletes or renames anything. While it runs, the bot needs server-wide Manage Channels
and Manage Roles, plus Pin Messages (a bot can only grant overwrite bits it holds).

    npx tsx scripts/setup-server.ts --guild <server-id> --owner <user-id> [--collaborator <user-id> ...] [mode]

Modes (mutually exclusive):

- (none) dry run: print the plan and warnings, change nothing.
- `--apply`: perform the plan, re-read, print the result.
- `--verify`: read-only; exit 1 if the bot still has Administrator, Manage Roles, Manage Channels,
  Manage Messages, Manage Threads or Pin Messages server-wide, or if the layout drifted.
- `--selftest` (needs only `--guild`): create a temporary channel under `BUGS` with no
  overwrites, check it inherits them, send and pin a message, then delete it.

Order: dry run (exits 1 on a duplicate or wrong-type name), `--apply`, the owner removes Manage
Roles, Manage Channels, Manage Messages, Manage Threads and Pin Messages from the bot's server role, `--verify`, `--selftest`. Do not start the bot before
the server is mapped to a project in the app (the bot leaves unknown servers).

## Behaviour notes

- The owner's name on replies typed in VibeMobile comes from the first owner who successfully
  presses an owner-only button in a ticket channel; until then (and after a bot restart) replies
  are prefixed `Owner`.
- The bot keeps 3 long-lived connections to the daemon (control, mirror, stream) plus one
  attachment upload at a time, which is the daemon's cap of 4.
- Do not run two copies of the bot with the same token.
