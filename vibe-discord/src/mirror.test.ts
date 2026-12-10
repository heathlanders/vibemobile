import { test } from "node:test";
import assert from "node:assert/strict";
import { fail, msg } from "./fakes.js";
import { G, POSTER, allowGuild, build } from "./harness.js";
import { Mirror } from "./mirror.js";
import { OpFailed } from "./socket-client.js";

const att = (name: string, size: number) => ({ id: name, name, size, mime: "image/png", url: `https://cdn.discordapp.com/${name}` });
const CH = "300000000000000005";

test("router: human message in a ticket channel is mirrored with author and msg id; others are not", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, CH);
  await b.router.onMessage(msg({ channelId: CH, channelName: "5-x", id: "500000000000000010", content: "hello" }));
  await b.router.onMessage(msg({ channelId: CH, channelName: "5-x", authorBot: true }));
  await b.router.onMessage(msg({ channelId: "300000000000000077", channelName: "random" }));
  await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "flush", msg: null, attachments: [] });
  const calls = b.mirrorRpc.of("event.append").map((c) => c.args);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { guild: G, number: 5, author: POSTER, text: "hello", msg: "500000000000000010", files: [] });
});

test("attachments: each uploaded on its own call, refs go into one event.append; oversize is skipped with a note", async () => {
  const b = build({ fileMax: 100 });
  const r = await b.mirror.submit({
    guild: G, number: 5, author: POSTER, text: "pics", msg: "500000000000000011",
    attachments: [att("a.png", 10), att("big.png", 101), att("b.png", 20)],
  });
  assert.equal(r, "ok");
  assert.deepEqual(b.uploads.map((u) => u.meta.name), ["a.png", "b.png"]);
  const a = b.mirrorRpc.of("event.append")[0].args;
  assert.deepEqual(a.files, ["file-1", "file-2"]);
  assert.match(a.text, /big\.png \(too large\)/);
});

test("daemon refusals (quota, no_store) are recorded in the text, not dropped", async () => {
  const b = build({
    upload: async () => {
      throw new OpFailed("quota");
    },
  });
  await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "x", msg: null, attachments: [att("a.png", 5)] });
  const a = b.mirrorRpc.of("event.append")[0].args;
  assert.deepEqual(a.files, []);
  assert.match(a.text, /a\.png \(quota\)/);
});

test("uploads never exceed the cap", async () => {
  let live = 0;
  let peak = 0;
  const b = build({
    maxUploads: 1,
    upload: async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5));
      live--;
      return "f";
    },
  });
  await Promise.all([
    b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "", msg: null, attachments: [att("1", 1), att("2", 1)] }),
    b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "", msg: null, attachments: [att("3", 1)] }),
  ]);
  assert.equal(peak, 1);
});

test("rate_limited on event.append backs off and retries until it works, in order", async () => {
  const naps: number[] = [];
  const b = build({ sleep: async (ms) => void naps.push(ms) });
  let n = 0;
  b.mirrorRpc.handlers["event.append"] = (a) => (++n <= 2 ? fail("rate_limited") : { event: n });
  const r = await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "x", msg: "500000000000000012", attachments: [] });
  assert.equal(r, "ok");
  assert.equal(n, 3);
  assert.equal(naps.length, 2);
  assert.ok(naps[1] > naps[0], "exponential backoff");
});

test("queue is bounded: overflow is dropped loudly, not silently", async () => {
  const logs: string[] = [];
  const log = { info() {}, warn() {}, error: (m: string) => void logs.push(m) };
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const b = build({ queueMax: 2, log });
  b.mirrorRpc.handlers["event.append"] = async () => (await gate, { event: 1 });
  const s = (i: number) => b.mirror.submit({ guild: G, number: 5, author: POSTER, text: String(i), msg: null, attachments: [] });
  const p1 = s(1); // taken by the pump (still queued until done)
  const p2 = s(2);
  const p3 = s(3); // over the bound
  assert.equal(await p3, "dropped");
  assert.ok(logs.some((l) => /queue full/.test(l)));
  release();
  assert.deepEqual(await Promise.all([p1, p2]), ["ok", "ok"]);
});

test("a message the daemon refuses (not a member) is reported failed, not retried", async () => {
  const b = build();
  b.mirrorRpc.handlers["event.append"] = () => fail("forbidden");
  assert.equal(await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "x", msg: null, attachments: [] }), "failed");
  assert.equal(b.mirrorRpc.of("event.append").length, 1);
});

test("unknown_guild on mirroring leaves the guild", async () => {
  const left: string[] = [];
  const b = build({ onUnknownGuild: (g) => void left.push(g) });
  b.mirrorRpc.handlers["event.append"] = () => fail("unknown_guild");
  await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "x", msg: null, attachments: [] });
  assert.deepEqual(left, [G]);
});

test("Mirror class is exported and constructible", () => {
  assert.ok(Mirror);
});
