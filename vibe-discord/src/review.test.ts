import { test } from "node:test";
import assert from "node:assert/strict";
import { fail, msg, press } from "./fakes.js";
import { G, OWNER, POSTER, allowGuild, build } from "./harness.js";
import { DiscordGateway } from "./discord.js";
import { Intake } from "./intake.js";
import { ConnError, OpFailed } from "./socket-client.js";
import { GuildGate, RoleCache, searchAll } from "./state.js";
import { NotLocked, statusOut } from "./tickets.js";
import { FakeGateway, FakeRpc } from "./fakes.js";
import type { Component, StoredMessage } from "./types.js";

const CH = "300000000000000005";
const labels = (rows?: Component[][]) => (rows ?? []).flat().map((c) => (c.kind === "button" ? c.label : `[${c.placeholder}]`));
const statusMsg = (state = "approved", channelId = CH): StoredMessage => ({
  id: "400000000000000001", channelId, mine: true, embed: statusOut({ number: 5, type: "bug", title: "T", summary: "", state }).embed!,
});

// 1 -------------------------------------------------------------------------------------------

test("triage gets its own long timeout; a timeout offers Create untriaged", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["triage"] = () => {
    throw new ConnError("timeout");
  };
  const m = msg({ authorId: POSTER });
  await b.router.onMessage(m);
  assert.ok(b.rpc.of("triage")[0].timeoutMs! >= 25_000);
  assert.deepEqual(labels(b.gw.sent[0].out.rows), ["Create untriaged", "Not a ticket", "[Change type]"]);
});

// 2 -------------------------------------------------------------------------------------------

test("guild gate retries after a ConnError until server.lookup answers, then runs onAllowed", async () => {
  const rpc = new FakeRpc();
  const gw = new FakeGateway();
  let n = 0;
  rpc.handlers["server.lookup"] = () => {
    if (++n === 1) throw new ConnError("closed");
    return { project: { id: "p", name: "P" } };
  };
  const gate = new GuildGate(rpc, gw);
  const naps: number[] = [];
  let allowedCalls = 0;
  gate.ensure([G], () => void allowedCalls++, async (ms) => void naps.push(ms));
  for (let i = 0; i < 20 && !gate.isAllowed(G); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gate.isAllowed(G), true);
  assert.equal(naps.length, 1);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(allowedCalls, 1);
  gate.ensure([G], () => void allowedCalls++); // already allowed: nothing
  assert.equal(rpc.of("server.lookup").length, 2);
});

// 4 -------------------------------------------------------------------------------------------

test("a message in a thread under a ticket channel is mirrored to that ticket", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  await b.router.onMessage(msg({ channelId: "300000000000000555", channelName: "side-thread", threadParentId: CH, id: "500000000000000020" }));
  await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "flush", msg: null, attachments: [] });
  assert.equal(b.mirrorRpc.of("event.append")[0].args.msg, "500000000000000020");
});

test("close scan includes threads; their missing messages are re-mirrored", async () => {
  const b = build();
  await allowGuild(b);
  const TH = "300000000000000555";
  b.gw.threads.set(CH, [TH]);
  b.gw.historyByChannel.set(CH, [msg({ id: "600000000000000002" })]);
  b.gw.historyByChannel.set(TH, [msg({ id: "600000000000000009", channelId: TH })]);
  const missing = new Set(["600000000000000009"]);
  b.rpc.handlers["event.missing"] = (a) => ({ missing: a.msgs.filter((x: string) => missing.has(x)) });
  b.mirrorRpc.handlers["event.append"] = (a) => (missing.delete(a.msg), { event: 1 });
  assert.equal(await b.tickets.close({ guild: G, number: 5, channel: CH, title: "T", state: "rejected" }), "deleted");
  assert.deepEqual(b.mirrorRpc.of("event.append").map((c) => c.args.msg), ["600000000000000009"]);
});

test("if threads cannot be listed the channel is kept", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.threadsFail = true;
  b.rpc.handlers["event.missing"] = () => ({ missing: [] });
  assert.equal(await b.tickets.close({ guild: G, number: 5, channel: CH, title: "T", state: "rejected" }), "kept");
  assert.deepEqual(b.gw.deleted, []);
});

// 5 -------------------------------------------------------------------------------------------

const nt = { guild: G, number: 5, slug: "x", type: "bug" as const, title: "T", summary: "", state: "approved" };

test("ensureChannel: a stored channel without a status gets the status, no new channel", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  const r = await b.tickets.ensureChannel(nt);
  assert.deepEqual(r, { channel: CH, created: true });
  assert.equal(b.gw.created.length, 0);
  assert.equal(b.gw.pins.length, 1);
  // with a status already pinned: nothing at all
  b.gw.pinnedMsgs.set(CH, [statusMsg()]);
  assert.deepEqual(await b.tickets.ensureChannel(nt), { channel: CH, created: false });
  assert.equal(b.gw.pins.length, 1);
});

test("ensureChannel: ticket.channel is retried on ConnError; the channel is deleted only if another id won", async () => {
  const b = build();
  await allowGuild(b);
  let n = 0;
  b.rpc.handlers["ticket.channel"] = (a) => {
    if (++n < 3) throw new ConnError("closed");
    return { channel: a.channel };
  };
  const r = await b.tickets.ensureChannel(nt);
  assert.equal(r.created, true);
  assert.equal(n, 3);
  assert.deepEqual(b.gw.deleted, []);

  const b2 = build();
  await allowGuild(b2);
  b2.rpc.handlers["ticket.channel"] = () => {
    throw new ConnError("timeout");
  };
  await assert.rejects(b2.tickets.ensureChannel(nt), ConnError);
  assert.deepEqual(b2.gw.deleted, [], "outcome unknown: the channel is kept");

  const b3 = build();
  await allowGuild(b3);
  b3.rpc.handlers["ticket.channel"] = () => ({ channel: "300000000000000099" });
  await b3.tickets.ensureChannel(nt);
  assert.deepEqual(b3.gw.deleted, b3.gw.createdIds);
});

// 6 -------------------------------------------------------------------------------------------

test("member.role is cached 60 s per (guild, user), 'none' included", async () => {
  const rpc = new FakeRpc();
  let calls = 0;
  rpc.handlers["member.role"] = () => (calls++, { role: "none" });
  let t = 0;
  const roles = new RoleCache(rpc, 60_000, () => t);
  await roles.get(G, "1");
  await roles.get(G, "1");
  assert.equal(calls, 1);
  await roles.get(G, "2");
  assert.equal(calls, 2);
  t = 61_000;
  await roles.get(G, "1");
  assert.equal(calls, 3);
});

test("#intake: one triage per user per 30 s; the first extra post gets a note, later ones are silent", async () => {
  const b = build();
  await allowGuild(b);
  let t = 1_000;
  const intake = new Intake({ rpc: b.rpc, roles: b.roles, gw: b.gw, gate: b.gate, tickets: b.tickets, mirror: b.mirror, channels: b.channels, now: () => t });
  b.rpc.handlers["triage"] = () => ({ verdict: "new", ref: null, type: "bug", title: "T", summary: "", missing: [] });
  await intake.onMessage(msg({ authorId: POSTER, id: "500000000000000001" }));
  t += 5_000;
  await intake.onMessage(msg({ authorId: POSTER, id: "500000000000000002" }));
  await intake.onMessage(msg({ authorId: POSTER, id: "500000000000000003" }));
  assert.equal(b.rpc.of("triage").length, 1);
  assert.equal(b.gw.sent.length, 2, "proposal + one throttle note");
  t += 31_000;
  await intake.onMessage(msg({ authorId: POSTER, id: "500000000000000004" }));
  assert.equal(b.rpc.of("triage").length, 2);
});

// 7 -------------------------------------------------------------------------------------------

test("presses on messages the bot did not author are ignored", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.state"] = () => ({ state: "approved" });
  const p = press({ customId: "st:5:approved", message: { ...statusMsg("proposed"), mine: false }, userId: OWNER });
  await b.router.onPress(p);
  assert.equal(p.deferred, false);
  assert.equal(b.rpc.of("ticket.state").length, 0);
});

// 8 -------------------------------------------------------------------------------------------

test("close refuses to delete a channel of another server or outside the ticket categories", async () => {
  for (const info of [{ guildId: "100000000000000999", parentId: "900000000000000001" }, { guildId: G, parentId: "900000000000000077" }, { guildId: G, parentId: null }]) {
    const b = build();
    await allowGuild(b);
    b.gw.info.set(CH, info);
    b.rpc.handlers["event.missing"] = () => ({ missing: [] });
    assert.equal(await b.tickets.close({ guild: G, number: 5, channel: CH, title: "T", state: "rejected" }), "kept");
    assert.deepEqual(b.gw.deleted, []);
    assert.equal(b.gw.sent.filter((s) => s.channelId === "800000000000000001").length, 0, "nothing logged either");
  }
});

// 9 -------------------------------------------------------------------------------------------

test("a channel that did not inherit its category is deleted and the create fails visibly", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.locked = false;
  await assert.rejects(b.tickets.ensureChannel(nt), NotLocked);
  assert.deepEqual(b.gw.deleted, b.gw.createdIds);
  assert.equal(b.rpc.of("ticket.channel").length, 0);

  // through the Create button: the presser is told why
  const b2 = build();
  await allowGuild(b2);
  b2.gw.locked = false;
  b2.rpc.handlers["triage"] = () => ({ verdict: "new", ref: null, type: "bug", title: "T", summary: "", missing: [] });
  b2.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "x", title: "Fix button", summary: "" });
  const m = msg({ authorId: POSTER });
  b2.gw.messages.set(m.id, m);
  await b2.router.onMessage(m);
  const r = b2.gw.sent[0];
  const p = press({ customId: `in:create:${m.id}:${POSTER}`, userId: OWNER, message: { id: r.id, channelId: r.channelId, embed: r.out.embed!, mine: true } });
  await b2.router.onPress(p);
  assert.match(p.followUps[0], /inherit/);
});

// 10 ------------------------------------------------------------------------------------------

test("close: a message posted during the scan triggers a re-scan before deleting", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.historyByChannel.set(CH, [msg({ id: "600000000000000002" })]);
  const origHistory = b.gw.history.bind(b.gw);
  let injected = false;
  b.gw.history = async (c, before, limit) => {
    if (limit === 1 && !injected) {
      injected = true;
      b.gw.historyByChannel.set(CH, [msg({ id: "600000000000000003" }), ...b.gw.historyByChannel.get(CH)!]);
    }
    return origHistory(c, before, limit);
  };
  const saved = new Set<string>();
  b.rpc.handlers["event.missing"] = (a) => ({ missing: a.msgs.filter((x: string) => !saved.has(x) && x !== "600000000000000002") });
  b.mirrorRpc.handlers["event.append"] = (a) => (saved.add(a.msg), { event: 1 });
  assert.equal(await b.tickets.close({ guild: G, number: 5, channel: CH, title: "T", state: "rejected" }), "deleted");
  assert.deepEqual(b.mirrorRpc.of("event.append").map((c) => c.args.msg), ["600000000000000003"]);
});

test("an edit in a ticket channel is appended as a note, text only", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  await b.router.onEdit(msg({ channelId: CH, channelName: "5-x", id: "500000000000000030", content: "fixed typo", attachments: [{ id: "1", name: "a", size: 1, mime: "x", url: "https://cdn.discordapp.com/a" }] }));
  await b.router.onEdit(msg({ channelId: CH, channelName: "5-x", authorBot: true, content: "bot" }));
  await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "flush", msg: null, attachments: [] });
  const a = b.mirrorRpc.of("event.append")[0].args;
  assert.deepEqual(a, { guild: G, number: 5, author: POSTER, text: "edited: fixed typo", msg: null, files: [], kind: "note" });
  assert.equal(b.uploads.length, 0);
  assert.equal(b.mirrorRpc.of("event.append").length, 2);
});

// 12 ------------------------------------------------------------------------------------------

test("searches page with the before cursor", async () => {
  const rpc = new FakeRpc();
  const all = Array.from({ length: 120 }, (_, i) => ({ number: 120 - i, title: "t", state: "open", type: "bug", slug: "t", channel: null }));
  rpc.handlers["ticket.search"] = (a) => ({ tickets: all.filter((t) => !a.before || t.number < a.before).slice(0, a.limit) });
  const hits = await searchAll(rpc, G, "open");
  assert.equal(hits.length, 120);
  assert.deepEqual(rpc.of("ticket.search").map((c) => c.args.before), [undefined, 71, 21]);
});

test("a merged ticket's target comes from ticket.search merged_into (before cursor, limit 1)", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  b.gw.pinnedMsgs.set(CH, [statusMsg("approved")]);
  b.gw.historyByChannel.set(CH, [msg({ id: "600000000000000002" })]);
  b.rpc.handlers["ticket.search"] = (a) => ({ tickets: a.state === "merged" && a.before === 6 ? [{ number: 5, title: "T", state: "merged", type: "bug", slug: "t", channel: CH, merged_into: 3 }] : [] });
  const asked: number[] = [];
  b.rpc.handlers["event.missing"] = (a) => (asked.push(a.number), { missing: [] });
  await b.tickets.applyRemoteState(G, 5, "merged");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([...new Set(asked)], [3]);
  assert.deepEqual(b.gw.deleted, [CH]);
});

// 14 ------------------------------------------------------------------------------------------

const cmd = (o: Record<string, unknown> = {}) => {
  const c = { name: "merge", userId: OWNER, guildId: G, from: 5, into: 3, replies: [] as string[], deferred: false, defer: async () => void (c.deferred = true), reply: async (t: string) => void c.replies.push(t), ...o };
  return c as typeof c & import("./types.js").CommandCall;
};

test("/merge calls the merge op with the invoker as actor and replies ephemerally", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  b.gw.pinnedMsgs.set(CH, [statusMsg("approved")]);
  b.rpc.handlers["merge"] = () => ({ number: 3, moved: 4 });
  const c = cmd();
  await b.router.onCommand(c);
  assert.deepEqual(b.rpc.of("merge")[0].args, { guild: G, from: 5, into: 3, actor: OWNER });
  assert.ok(c.deferred);
  assert.match(c.replies[0], /Merged #5 into #3 \(4 events/);
});

test("/merge by a non-owner: the daemon says forbidden, the reply says so, nothing else happens", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["merge"] = () => fail("forbidden");
  const c = cmd({ userId: POSTER });
  await b.router.onCommand(c);
  assert.match(c.replies[0], /owner/);
  assert.equal(b.gw.sent.length, 0);
  // not allowed guild: ignored
  const c2 = cmd({ guildId: "100000000000000999" });
  await b.router.onCommand(c2);
  assert.equal(c2.deferred, false);
});

test("the adapter registers /merge with the REST client (guild commands only)", async () => {
  let args: unknown[] = [];
  const client = { application: { commands: { set: async (...a: unknown[]) => void (args = a) } } };
  await new DiscordGateway(client as never).registerCommands(G);
  assert.equal(args[1], G);
  assert.equal((args[0] as { name: string }[])[0].name, "merge");
});

test("OpFailed is exported for the daemon codes the bot branches on", () => {
  assert.equal(new OpFailed("forbidden").code, "forbidden");
});
