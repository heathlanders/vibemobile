// vibe-discord entry point. Outbound only: a Discord gateway client plus the daemon's Unix
// socket (ADR 0034). The token comes from DISCORD_TOKEN and is never logged.

import { homedir } from "node:os";
import { join } from "node:path";
import { Events } from "discord.js";
import { DiscordGateway, commandOf, incomingOf, makeClient, pressOf } from "./discord.js";
import { Intake } from "./intake.js";
import { Mirror, DEFAULT_FILE_MAX } from "./mirror.js";
import { makeRouter } from "./router.js";
import { SocketClient, uploadFile } from "./socket-client.js";
import { ChannelMap, GuildGate, OwnerNames, RoleCache } from "./state.js";
import { StreamHandler } from "./stream.js";
import { Tickets } from "./tickets.js";
import { consoleLogger as log } from "./types.js";

const token = process.env.DISCORD_TOKEN;
if (!token) {
  log.error("DISCORD_TOKEN is not set");
  process.exit(1);
}
const path = process.env.VIBE_DISCORD_SOCKET ?? join(homedir(), ".config", "vibe-daemon", "discord", "discord.sock");
const fileMax = Number(process.env.VIBE_TICKET_FILE_MAX) || DEFAULT_FILE_MAX;

const client = makeClient();
const gw = new DiscordGateway(client);

// Three long-lived connections (control, mirror, stream) + one upload at a time = the daemon's cap of 4.
let stream!: StreamHandler;
const rawControl = new SocketClient({ path, name: "control", log, onConnect: () => ensureGuilds() });
const rawMirror = new SocketClient({ path, name: "mirror", log });
const streamConn = new SocketClient({
  path, name: "stream", log, watchdogMs: 90_000,
  onLine: (o) => void stream.onLine(o),
  onConnect: async () => {
    ensureGuilds();
    await stream.onConnect();
  },
});

const gate = new GuildGate(rawControl, gw, log);
const control = gate.wrap(rawControl);
const channels = new ChannelMap();
const owners = new OwnerNames(gw);
const mirror = new Mirror({
  rpc: gate.wrap(rawMirror),
  upload: (meta, bytes) => uploadFile(path, meta, bytes),
  download: (u, max) => gw.download(u, max),
  fileMax, log, maxUploads: 1,
  onUnknownGuild: (g) => void gate.leave(g),
});
const roles = new RoleCache(control);
const tickets = new Tickets({ rpc: control, gw, mirror, channels, owners, roles, gate, log });
const intake = new Intake({ rpc: control, roles, gw, gate, tickets, mirror, channels, log });
const router = makeRouter({ gate, intake, tickets, mirror, channels });
// VIBE_DISCORD_BACKFILL_ORIGINALS=0 stops resync posting original posts into older ticket channels.
const backfillOriginals = process.env.VIBE_DISCORD_BACKFILL_ORIGINALS !== "0";
stream = new StreamHandler({ streamRpc: streamConn, control, gw, gate, tickets, channels, owners, log, backfillOriginals });

/** Check any server not yet allowed; retried with backoff while the daemon is unreachable. */
function ensureGuilds(): void {
  gate.ensure(gw.guildIds(), async (id) => {
    await stream.catchUpGuild(id);
    await gw.registerCommands(id).catch((e) => log.error("command registration failed", { guild: id, error: String(e?.message ?? e) }));
  });
}

client.once(Events.ClientReady, async () => {
  log.info("discord ready");
  rawControl.start();
  rawMirror.start();
  streamConn.start(); // its onConnect subscribes and catches up
  ensureGuilds();
});
client.on(Events.GuildCreate, () => ensureGuilds());
client.on(Events.MessageCreate, (m) => {
  if (m.inGuild()) router.onMessage(incomingOf(m)).catch((e) => log.error("message handler failed", { error: String(e?.message ?? e) }));
});
client.on(Events.MessageUpdate, async (before, after) => {
  try {
    const m = after.partial ? await after.fetch() : after;
    if (!m.inGuild() || (!before.partial && before.content === m.content)) return;
    await router.onEdit(incomingOf(m));
  } catch (e) {
    log.error("edit handler failed", { error: String((e as Error)?.message ?? e) });
  }
});
client.on(Events.InteractionCreate, (i) => {
  if (i.isChatInputCommand()) {
    router.onCommand(commandOf(i)).catch((e) => log.error("command handler failed", { error: String(e?.message ?? e) }));
    return;
  }
  if (!i.isButton() && !i.isStringSelectMenu()) return;
  router.onPress(pressOf(i, client.user?.id)).catch((e) => log.error("press handler failed", { error: String(e?.message ?? e) }));
});
client.on(Events.Error, (e) => log.error("discord client error", { error: e.message }));
process.on("unhandledRejection", (e) => log.error("unhandled rejection", { error: String((e as Error)?.message ?? e) }));

const stop = () => {
  rawControl.stop();
  rawMirror.stop();
  streamConn.stop();
  void client.destroy().finally(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

await client.login(token);
