// Test harness: the whole bot wired against fakes (not a test file).

import { FakeGateway, FakeRpc } from "./fakes.js";
import { Intake } from "./intake.js";
import { Mirror, type MirrorOpts } from "./mirror.js";
import { makeRouter } from "./router.js";
import { ChannelMap, GuildGate, OwnerNames, RoleCache } from "./state.js";
import { StreamHandler } from "./stream.js";
import { Tickets } from "./tickets.js";

export const G = "100000000000000001";
export const OWNER = "200000000000000009";
export const POSTER = "200000000000000001";

/** The guild is already allowed and has the three categories and a #ticket-log. */
export function build(mirrorOpts: Partial<MirrorOpts> = {}) {
  const rpc = new FakeRpc();
  const mirrorRpc = new FakeRpc();
  const gw = new FakeGateway();
  gw.categories.set("BUGS", "900000000000000001");
  gw.categories.set("FEATURES", "900000000000000002");
  gw.categories.set("UPDATES", "900000000000000003");
  gw.channelsByName.set("ticket-log", "800000000000000001");
  const uploads: { meta: any; bytes: Buffer }[] = [];
  const gate = new GuildGate(rpc, gw);
  const channels = new ChannelMap();
  const owners = new OwnerNames(gw);
  const mirror = new Mirror({
    rpc: mirrorRpc,
    upload: async (meta, bytes) => {
      uploads.push({ meta, bytes });
      return `file-${uploads.length}`;
    },
    download: async () => Buffer.from("bytes"),
    sleep: async () => {},
    ...mirrorOpts,
  });
  mirrorRpc.handlers["event.append"] = () => ({ event: 1 });
  const roles = new RoleCache(rpc);
  const tickets = new Tickets({ rpc, gw, mirror, channels, owners, roles, gate, sleep: async () => {} });
  const intake = new Intake({ rpc, roles, gw, throttleMs: 0, gate, tickets, mirror, channels });
  const router = makeRouter({ gate, intake, tickets, mirror, channels });
  const streamRpc = new FakeRpc();
  streamRpc.handlers["subscribe"] = () => ({ stream: true });
  const stream = new StreamHandler({ streamRpc, control: rpc, gw, gate, tickets, channels, owners, retryMs: 0 });
  rpc.handlers["server.lookup"] = () => ({ project: { id: "p", name: "P" } });
  rpc.handlers["member.role"] = (a) => ({ role: a.user === OWNER ? "owner" : a.user === POSTER ? "collaborator" : "none" });
  rpc.handlers["ticket.channel"] = (a) => ({ channel: a.channel });
  return { roles, rpc, mirrorRpc, streamRpc, gw, gate, channels, owners, mirror, tickets, intake, router, stream, uploads };
}

export const allowGuild = async (b: ReturnType<typeof build>) => void (await b.gate.check(G));
