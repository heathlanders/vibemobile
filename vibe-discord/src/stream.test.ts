import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fail } from "./fakes.js";
import { G, OWNER, POSTER, allowGuild, build } from "./harness.js";
import { SocketClient } from "./socket-client.js";
import { StreamHandler } from "./stream.js";

const CH = "300000000000000005";

test("outbox.pending: lists, posts as '<owner>: text' with no mentions allowed, acks with the message id", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  b.gw.memberNames.set(OWNER, "Sam");
  b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 41, number: 5, text: "@everyone ready soon", files: [], owner: OWNER }] });
  b.rpc.handlers["outbox.ack"] = () => ({});
  await b.stream.onLine({ event: "outbox.pending", guild: G, id: 41, number: 5 });
  const sent = b.gw.sent[0];
  assert.equal(sent.channelId, CH);
  assert.equal(sent.out.content, "**Sam:** @everyone ready soon");
  assert.deepEqual(b.rpc.of("outbox.ack")[0].args, { guild: G, row: 41, msg: sent.id });
});

test("the Discord adapter payload always sets allowedMentions parse: []", async () => {
  const { toPayload } = await import("./discord.js");
  assert.deepEqual(toPayload({ content: "@everyone" }).allowedMentions.parse, []);
  assert.deepEqual(toPayload({ embed: { title: "@here" } }).allowedMentions.parse, []);
});

test("outbox reply pings the poster (first chunk only), looks the owner up once per hour, and Owner on failure", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  b.gw.memberNames.set(OWNER, "Sam");
  const long = "x".repeat(2500);
  b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 1, number: 5, text: long, files: [], author: POSTER, owner: OWNER }, { id: 2, number: 5, text: "b", files: [], author: POSTER, owner: OWNER }] });
  b.rpc.handlers["outbox.ack"] = () => ({});
  await b.stream.drainOutbox(G);
  assert.equal(b.gw.sent.length, 3);
  assert.ok(b.gw.sent[0].out.content!.startsWith(`<@${POSTER}> **Sam:** `));
  assert.deepEqual(b.gw.sent[0].out.mentions, [POSTER]);
  assert.equal(b.gw.sent[1].out.mentions, undefined);
  assert.equal(b.gw.sent[2].out.content, `<@${POSTER}> **Sam:** b`);
  assert.deepEqual(b.gw.nameLookups, [OWNER], "cached after the first lookup");
  // lookup failure: "Owner"
  const c = build();
  await allowGuild(c);
  c.channels.set(G, 5, CH);
  c.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 1, number: 5, text: "hi", files: [], author: OWNER, owner: OWNER }] });
  c.rpc.handlers["outbox.ack"] = () => ({});
  await c.stream.drainOutbox(G);
  assert.equal(c.gw.sent[0].out.content, "**Owner:** hi"); // owner replying to their own ticket: no ping
});

test("owner name cache expires after the TTL", async () => {
  const { OwnerNames } = await import("./state.js");
  const { FakeGateway } = await import("./fakes.js");
  const gw = new FakeGateway();
  gw.memberNames.set(OWNER, "Sam");
  let t = 0;
  const names = new OwnerNames(gw, 1000, () => t);
  assert.equal(await names.get(G, OWNER), "Sam");
  gw.memberNames.set(OWNER, "Sam2");
  t = 999;
  assert.equal(await names.get(G, OWNER), "Sam");
  t = 1001;
  assert.equal(await names.get(G, OWNER), "Sam2");
  assert.equal(await names.get(G, undefined), "Owner");
});

test("outbox falls back to the name 'Owner' when the daemon gives no owner id", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 1, number: 5, text: "hi", files: [] }] });
  b.rpc.handlers["outbox.ack"] = () => ({});
  await b.stream.drainOutbox(G);
  assert.equal(b.gw.sent[0].out.content, "**Owner:** hi");
});

const discordErr = (status: number, code: number, message = "x") => Object.assign(new Error(message), { status, code });

test("transient Discord failure (5xx, network, rate limit) leaves the row pending, no ack", async () => {
  for (const err of [discordErr(503, 0), new Error("fetch failed"), discordErr(429, 0)]) {
    const b = build();
    await allowGuild(b);
    b.channels.set(G, 5, CH);
    b.gw.send = async () => {
      throw err;
    };
    b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 2, number: 5, text: "hi", files: [] }] });
    b.rpc.handlers["outbox.ack"] = () => ({});
    await b.stream.drainOutbox(G);
    assert.equal(b.rpc.of("outbox.ack").length, 0);
  }
});

test("permanent failure (Missing Access) acks with an error; unknown channel only on the second failure", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  let err: Error = discordErr(403, 50001, "Missing Access");
  b.gw.send = async () => {
    throw err;
  };
  b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 2, number: 5, text: "hi", files: [] }] });
  b.rpc.handlers["outbox.ack"] = () => ({});
  await b.stream.drainOutbox(G);
  assert.deepEqual(b.rpc.of("outbox.ack")[0].args, { guild: G, row: 2, error: "Missing Access" });
  err = discordErr(404, 10003, "Unknown Channel");
  b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 3, number: 5, text: "hi", files: [] }] });
  await b.stream.drainOutbox(G);
  assert.equal(b.rpc.of("outbox.ack").length, 1, "first unknown-channel failure is retried");
  await b.stream.drainOutbox(G);
  assert.equal(b.rpc.of("outbox.ack").length, 2);
});

test("a row without a channel is skipped and does not block newer rows", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 6, "300000000000000006");
  b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 1, number: 5, text: "a", files: [] }, { id: 2, number: 6, text: "b", files: [] }] });
  b.rpc.handlers["outbox.ack"] = () => ({});
  await b.stream.drainOutbox(G);
  assert.deepEqual(b.rpc.of("outbox.ack").map((c) => c.args.row), [2]);
  assert.equal(b.rpc.of("outbox.list")[0].args.limit, 100);
});

test("overlapping outbox hints never post a row twice", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  const pending = new Set([1]);
  b.rpc.handlers["outbox.list"] = async () => {
    await new Promise((r) => setTimeout(r, 10));
    return { rows: [...pending].map((id) => ({ id, number: 5, text: "x", files: [] })) };
  };
  b.rpc.handlers["outbox.ack"] = (a) => (pending.delete(a.row), {});
  await Promise.all([b.stream.drainOutbox(G), b.stream.drainOutbox(G), b.stream.drainOutbox(G)]);
  assert.equal(b.gw.sent.length, 1);
});

test("ticket.needs_channel creates the channel and status; ignored when the ticket already has one", async () => {
  const b = build();
  await allowGuild(b);
  const ev = { event: "ticket.needs_channel", guild: G, number: 9, slug: "from-app", type: "feature", title: "From app", state: "approved" };
  await b.stream.onLine(ev);
  assert.deepEqual(b.gw.created, [{ guild: G, name: "9-from-app", parentId: "900000000000000002" }]);
  assert.equal(b.rpc.of("ticket.channel")[0].args.number, 9);
  await b.stream.onLine(ev);
  assert.equal(b.gw.created.length, 1);
});

test("ticket.state from the app is applied to the pinned status", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  const { statusOut } = await import("./tickets.js");
  b.gw.pinnedMsgs.set(CH, [{ id: "1", channelId: CH, mine: true, embed: statusOut({ number: 5, type: "bug", title: "T", summary: "", state: "approved" }).embed! }]);
  await b.stream.onLine({ event: "ticket.state", guild: G, number: 5, state: "in_progress", actor: "owner-app" });
  assert.equal(b.gw.edits.length, 1);
});

test("catch-up on connect: subscribes, rebuilds the channel map, creates missing channels, drains the outbox", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.search"] = (a) =>
    a.state === "open"
      ? { tickets: [
          { number: 5, title: "A", state: "approved", type: "bug", slug: "a", channel: CH },
          { number: 6, title: "B", state: "approved", type: "bug", slug: "b", channel: null },
        ] }
      : { tickets: [] };
  b.rpc.handlers["outbox.list"] = () => ({ rows: [] });
  await b.stream.onConnect();
  assert.equal(b.streamRpc.of("subscribe").length, 1);
  assert.equal(b.channels.get(CH)!.number, 5);
  assert.equal(b.gw.created[0].name, "6-b");
  assert.equal(b.rpc.of("outbox.list").length, 1);
});

test("watchdog end to end: a stream that goes silent is dropped and re-subscribed, catch-up reruns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vd-"));
  const path = join(dir, "d.sock");
  let subs = 0;
  const server = createServer((s) => {
    s.on("error", () => {});
    s.on("data", (d) => {
      const o = JSON.parse(String(d).split("\n")[0]);
      subs++;
      s.write(JSON.stringify({ id: o.id, ok: true, stream: true }) + "\n"); // then silence: no pings
    });
  });
  await new Promise<void>((r) => server.listen(path, r));
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.search"] = () => ({ tickets: [] });
  b.rpc.handlers["outbox.list"] = () => ({ rows: [] });
  const conn = new SocketClient({ path, name: "stream", watchdogMs: 60, backoffMinMs: 5, backoffMaxMs: 10, onConnect: async () => {
    const h = new StreamHandler({ streamRpc: conn, control: b.rpc, gw: b.gw, gate: b.gate, tickets: b.tickets, channels: b.channels, owners: b.owners });
    await h.onConnect();
  } });
  conn.start();
  await new Promise((r) => setTimeout(r, 400));
  conn.stop();
  assert.ok(subs >= 3, `re-subscribed after silence (${subs})`);
  assert.ok(b.rpc.of("outbox.list").length >= 3, "catch-up reran on each reconnect");
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

test("ack failure for a row does not stop the next row", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  b.rpc.handlers["outbox.list"] = () => ({ rows: [{ id: 1, number: 5, text: "a", files: [] }, { id: 2, number: 5, text: "b", files: [] }] });
  b.rpc.handlers["outbox.ack"] = (a) => (a.row === 1 ? fail("not_found") : {});
  await b.stream.drainOutbox(G);
  assert.equal(b.rpc.of("outbox.ack").length, 2);
});
