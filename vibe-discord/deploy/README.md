# Deploy — vibe-discord

The Discord ticket bot ([proposal 74](../../docs/proposals/74-discord-ticket-front-door.md),
[ADR 0034](../../docs/decisions/0034-vibe-discord-daemon-socket.md)). It is a gateway client:
outbound only, no HTTP server, no interactions endpoint. It talks to the daemon only over
`~/.config/vibe-daemon/discord/discord.sock` ([protocol](../../docs/protocols/discord-socket.md)).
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

The unit is sandboxed as an allowlist on the same Unix user: `ProtectHome=tmpfs` hides all of
`/home` and `/run/user` (no `~/.ssh`, `~/.claude`, the daemon's database or keys, and no user bus
to ask the systemd user manager for an unsandboxed command), `ProtectSystem=strict` makes the rest
read-only, `PrivateTmp` gives it its own `/tmp` (where tsx keeps its cache), and
`BindReadOnlyPaths=` puts back only three things: the checkout (code and `node_modules`), the Node
20 install directory that `VIBE_NODE` points into, and the daemon's socket **directory**
`~/.config/vibe-daemon/discord/`. It must be the directory: the daemon recreates the socket on
every start, and a bound single file keeps pointing at the old, deleted one, so the bot could
never reconnect after a daemon restart. Nothing else lives in that directory. Connecting to a
socket on a read-only bind works. The bot has no writable path in `/home` (anything it writes
there lands on the sandbox's own memory-backed tmpfs and is gone at stop). If you move the repo
or change Node versions, edit the matching `BindReadOnlyPaths=` lines (and `VIBE_NODE`).
`PrivateUsers=yes` is not decoration: a systemd 249 user manager cannot build the mount
namespace without it, and then logs "ignoring" and runs the unit **unsandboxed**. Address families
are limited to Unix and IP, and kernel tunables/modules and personality are locked. If a user
manager still rejects a line (`status=218/CAPABILITIES` or `226/NAMESPACE`), see
`journalctl --user -u vibe-discord`.

Check the sandbox without starting the bot or touching the real socket: run
`systemd-run --user --wait --collect -P` with the same properties and a node one-liner that tries
to read `~/.ssh`, list `~/.config/vibe-daemon` and connect to `/run/user/$UID/bus` (all must
fail with `ENOENT`), then one that connects to a dummy Unix socket server you start in another
directory bound the same way. Without `-p PrivateUsers=yes` the same command shows the host's
`/home` untouched on systemd 249.

The daemon now creates its socket at `~/.config/vibe-daemon/discord/discord.sock`; it needs one
restart to move there. Until then the bot cannot connect (or set `VIBE_DISCORD_SOCKET` to the old
path and drop the bind of the directory).

Restarting the bot never touches sessions or the daemon. The bot reconnects to the daemon with
backoff, and re-syncs on every connect (outbox, open tickets, closed tickets whose channel is
still there).

## Environment (`~/.config/vibe-discord.env`, mode 600)

| Variable | Required | Meaning |
|---|---|---|
| `DISCORD_TOKEN` | yes | Bot token. Read from the environment only; never logged. One token covers every server. |
| `VIBE_DISCORD_SOCKET` | no | Daemon socket. Default `~/.config/vibe-daemon/discord/discord.sock`. |
| `VIBE_TICKET_FILE_MAX` | no | Per-file cap in bytes (default 25 MB). Keep equal to the daemon's value; larger files are skipped and noted. |
| `VIBE_NODE` | no | Node 20 binary for the unit. |
| `VIBE_DISCORD_BACKFILL_ORIGINALS` | no | `0` stops catch-up from posting the original post into open ticket channels that lack it (proposal 76 T1). Default on. |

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
  matching category with no overwrites of their own, so they inherit that privacy. The bot
  deletes a new channel unless `@everyone` is denied View Channel on it, and refuses to create
  anything if two categories share a name. Collaborators' roles must **not** have Administrator
  (it bypasses every overwrite), Manage Channels, Manage Roles or Manage Threads.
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

- Owner actions (approve, reject, needs info, in review, start work, ready for review, force
  close) are done from the VibeMobile app only. The pinned status message shows buttons only at
  `ready for review` (Confirm, Still broken, usable by collaborators); every other state has none.
  On each (re)connect the bot re-renders the status message of every open ticket, so buttons from
  an older version disappear. `/merge` is unchanged.
- The ticket's poster is pinged (only that one user; `@everyone`, roles and other users are never
  mentioned) when the ticket becomes approved, rejected, needs info or ready for review, when the
  owner force-closes it, and on owner replies typed in the app. No ping for in progress, the 3-day
  auto-close, confirmations, or anything the poster did themselves.
- The owner's name on replies typed in VibeMobile is looked up by the owner's user id (a guild
  member REST fetch, which needs no privileged intent; nickname, else the account name) and cached
  for an hour. If the lookup fails, replies are prefixed `Owner`.
- The bot keeps 3 long-lived connections to the daemon (control, mirror, stream) plus one
  attachment upload at a time, which is the daemon's cap of 4. The daemon limits each connection
  to 60 requests/min and the whole socket to 240/min.
- A message in a ticket channel from someone who is not a project member is not saved; closing
  the ticket skips it (logged by message id and author id only) instead of keeping the channel.
- Do not run two copies of the bot with the same token.
