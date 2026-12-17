// Test doubles (not a test file). Fake Rpc and Gateway record what the bot does.

import { OpFailed, type Resp, type Rpc } from "./socket-client.js";
import { ChannelGone, type Gateway, type IncomingMessage, type Out, type Press, type StoredMessage } from "./types.js";

export type Handler = (args: Record<string, any>) => Resp | Promise<Resp>;

export class FakeRpc implements Rpc {
  calls: { op: string; args: Record<string, any>; timeoutMs?: number }[] = [];
  handlers: Record<string, Handler> = {};
  async request(op: string, args: Record<string, unknown> = {}, opts?: { timeoutMs?: number }): Promise<Resp> {
    this.calls.push({ op, args, timeoutMs: opts?.timeoutMs });
    const h = this.handlers[op];
    if (!h) throw new OpFailed("unknown_op");
    return h(args);
  }
  of(op: string) {
    return this.calls.filter((c) => c.op === op);
  }
}

export const fail = (code: string): never => {
  throw new OpFailed(code);
};

export class FakeGateway implements Gateway {
  guilds = ["100000000000000001"];
  left: string[] = [];
  sent: { channelId: string; out: Out; replyTo?: string; id: string }[] = [];
  edits: { channelId: string; id: string; out: Out }[] = [];
  pins: string[] = [];
  pinnedMsgs = new Map<string, StoredMessage[]>();
  messages = new Map<string, IncomingMessage>();
  historyByChannel = new Map<string, IncomingMessage[]>();
  channelsByName = new Map<string, string>();
  categories = new Map<string, string>();
  created: { guild: string; name: string; parentId: string }[] = [];
  createdIds: string[] = [];
  deleted: string[] = [];
  gone = new Set<string>();
  private n = 5000;
  nextChannel = () => `3000000000000000${String(++this.n).slice(-2)}`;

  guildIds() {
    return this.guilds;
  }
  async leaveGuild(g: string) {
    this.left.push(g);
  }
  async reply(to: { channelId: string; id: string }, out: Out) {
    const id = `4${String(++this.n).padStart(17, "0")}`;
    this.sent.push({ channelId: to.channelId, out, replyTo: to.id, id });
    return { id };
  }
  async send(channelId: string, out: Out) {
    const id = `4${String(++this.n).padStart(17, "0")}`;
    this.sent.push({ channelId, out, id });
    return { id };
  }
  async edit(channelId: string, id: string, out: Out) {
    this.edits.push({ channelId, id, out });
  }
  pinFails = false;
  async pin(c: string, id: string) {
    if (this.pinFails) throw new Error("Maximum number of pins reached");
    this.pins.push(id);
    const s = this.sent.find((m) => m.id === id);
    if (s) this.pinnedMsgs.set(c, [...(this.pinnedMsgs.get(c) ?? []), { id, channelId: c, embed: s.out.embed ?? null, mine: true }]);
  }
  async pinned(c: string) {
    return this.pinnedMsgs.get(c) ?? [];
  }
  async fetchMessage(_c: string, id: string) {
    return this.messages.get(id) ?? null;
  }
  async history(c: string, before: string | undefined, limit: number) {
    if (this.gone.has(c)) throw new ChannelGone();
    const all = this.historyByChannel.get(c) ?? []; // newest first
    const start = before ? all.findIndex((m) => m.id === before) + 1 : 0;
    return all.slice(start, start + limit);
  }
  async findChannelByName(_g: string, name: string) {
    return this.channelsByName.get(name) ?? null;
  }
  async findCategory(_g: string, name: string) {
    return this.categories.get(name.toUpperCase()) ?? null;
  }
  async createTicketChannel(guild: string, name: string, parentId: string): Promise<{ id: string; locked: boolean }> {
    const id = this.nextChannel();
    this.created.push({ guild, name, parentId });
    this.createdIds.push(id);
    return { id, locked: this.locked };
  }
  locked = true;
  info = new Map<string, { guildId: string; parentId: string | null }>();
  async channelInfo(id: string) {
    return this.info.get(id) ?? { guildId: "100000000000000001", parentId: "900000000000000001" };
  }
  threads = new Map<string, string[]>();
  threadsFail = false;
  async listThreads(channelId: string) {
    if (this.threadsFail) throw new Error("Missing Permissions");
    return this.threads.get(channelId) ?? [];
  }
  commandsRegistered: string[] = [];
  async registerCommands(g: string) {
    this.commandsRegistered.push(g);
  }
  async deleteChannel(id: string) {
    this.deleted.push(id);
  }
  async channelExists(id: string) {
    return !this.gone.has(id);
  }
  memberNames = new Map<string, string>();
  nameLookups: string[] = [];
  async memberName(_g: string, userId: string) {
    this.nameLookups.push(userId);
    return this.memberNames.get(userId) ?? null;
  }
  async download(_u: string, _max: number) {
    return Buffer.from("data");
  }
}

export function press(o: Partial<Press> & { customId: string; message: StoredMessage }): Press & { followUps: string[]; deferred: boolean } {
  const r = {
    values: [],
    userId: "200000000000000001",
    displayName: "Pat",
    guildId: "100000000000000001",
    followUps: [] as string[],
    deferred: false,
    defer: async () => void (r.deferred = true),
    followUp: async (t: string) => void r.followUps.push(t),
    ...o,
  };
  return r as Press & { followUps: string[]; deferred: boolean };
}

export const msg = (o: Partial<IncomingMessage> = {}): IncomingMessage => ({
  id: "500000000000000001",
  guildId: "100000000000000001",
  channelId: "300000000000000001",
  channelName: "intake",
  authorId: "200000000000000001",
  authorBot: false,
  webhookId: null,
  system: false,
  content: "the app button is broken",
  attachments: [],
  ...o,
});
