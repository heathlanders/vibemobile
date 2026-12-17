import { test } from "node:test";
import assert from "node:assert/strict";
import { fail, msg } from "./fakes.js";
import { G, POSTER, allowGuild, build } from "./harness.js";
import { ORIGINAL_FILE_MAX, escapePost, originalFooter, splitPost } from "./tickets.js";
import { toPayload } from "./discord.js";
import type { AttachmentInfo } from "./types.js";

const CH = "300000000000000005";
const INTAKE = "300000000000000001";
const ORIGIN = "500000000000000001";
const file = (name: string, size = 10): AttachmentInfo => ({ id: name, name, size, mime: "image/png", url: `https://cdn.discordapp.com/${name}` });

/** ticket.get answering like the daemon. */
const daemonHas = (b: ReturnType<typeof build>, t: { text: string; author: string | null; origin_msg: string | null; title?: string }) => {
  b.rpc.handlers["ticket.get"] = (a) => ({ number: a.number, title: t.title ?? "Fix button", ...t });
};
const originals = (b: ReturnType<typeof build>) => b.gw.sent.filter((s) => s.out.embed?.footer?.startsWith("vibe-original"));

test("splitPost: first piece up to 4096, the rest up to 2000, nothing lost, never cut after a backslash", () => {
  const s = "a".repeat(9000);
  const parts = splitPost(s);
  assert.deepEqual(parts.map((p) => p.length), [4096, 2000, 2000, 904]);
  assert.equal(parts.join(""), s);
  const esc = "x".repeat(4095) + "\\*" + "y".repeat(10);
  const p2 = splitPost(esc);
  assert.ok(!p2[0].endsWith("\\"));
  assert.ok(p2[1].startsWith("\\*"));
  assert.equal(p2.join(""), esc);
  // a line break in the second half of the window is preferred
  const lines = "b".repeat(3000) + "\n" + "c".repeat(3000);
  assert.deepEqual(splitPost(lines).map((p) => p.length), [3001, 2000, 1000]);
  assert.deepEqual(splitPost(""), []);
});

test("escapePost: bold, links, headings, lists and code are shown as typed", () => {
  const e = escapePost("# Head\n- item\n1. one\n**b** _i_ `c` ||s|| [x](https://evil.example)");
  assert.equal(e, "\\# Head\n\\- item\n1\\. one\n\\*\\*b\\*\\* \\_i\\_ \\`c\\` \\|\\|s\\|\\| \\[x](https://evil.example)");
});

test("Discord-filed: header without a ping, escaped text, jump link, files re-uploaded, pinned with the marker", async () => {
  const b = build();
  await allowGuild(b);
  const long = "**loud** " + "z".repeat(5000);
  daemonHas(b, { text: long, author: POSTER, origin_msg: ORIGIN });
  const big = file("movie.mp4", ORIGINAL_FILE_MAX + 1);
  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "fix-button", title: "Fix button", summary: "" });
  const r = await b.tickets.fileTicket({
    guild: G, author: POSTER, type: "bug", title: "Fix button", summary: "", text: long, originMsg: ORIGIN,
    attachments: [file("a.png"), big, file("b.png")], intakeChannel: INTAKE,
  });
  const inCh = b.gw.sent.filter((s) => s.channelId === r.channel);
  // status, original, 1 follow-up, 2 files, the skipped list
  assert.equal(inCh.length, 6);
  const head = inCh[1].out;
  assert.equal(head.content, `**Original post** by <@${POSTER}> · [jump to #intake](https://discord.com/channels/${G}/${INTAKE}/${ORIGIN})`);
  assert.equal(head.mentions, undefined);
  assert.deepEqual(toPayload(head).allowedMentions, { parse: [], repliedUser: false });
  assert.equal(head.embed!.footer, originalFooter(5));
  assert.equal(head.embed!.title, "#5 Fix button");
  assert.ok(head.embed!.description!.startsWith("\\*\\*loud\\*\\* "));
  assert.equal(head.embed!.description!.length, 4096);
  assert.ok(inCh[2].out.content!.length <= 2000);
  assert.equal(inCh[1].out.embed!.description! + inCh[2].out.content!, escapePost(long));
  assert.deepEqual(inCh[3].out.files!.map((f) => f.name), ["a.png"]);
  assert.deepEqual(inCh[4].out.files!.map((f) => f.name), ["b.png"]);
  assert.match(inCh[5].out.content!, /Not re-uploaded \(over 25 MB.*\): movie\.mp4$/);
  for (const s of inCh) assert.equal(s.out.mentions, undefined);
  assert.deepEqual(b.gw.pins, [inCh[0].id, inCh[1].id]);
});

test("toPayload carries files and still allows no mentions", () => {
  const p = toPayload({ content: "<@200000000000000001>", files: [{ name: "a.png", data: Buffer.from("x") }] });
  assert.deepEqual(p.allowedMentions.parse, []);
  assert.equal((p.files as unknown as { name: string }[])[0].name, "a.png");
  assert.equal("files" in toPayload({ content: "x" }), false);
});

test("app-filed ticket: 'by Owner', no jump link, no files", async () => {
  const b = build();
  await allowGuild(b);
  daemonHas(b, { text: "From the app", author: "owner-app", origin_msg: null });
  await b.stream.onLine({ event: "ticket.needs_channel", guild: G, number: 9, slug: "from-app", type: "feature", title: "From app", state: "approved" });
  const o = originals(b);
  assert.equal(o.length, 1);
  assert.equal(o[0].out.content, "**Original post** by Owner");
  assert.equal(o[0].out.embed!.description, "From the app");
  assert.equal(b.gw.sent.filter((s) => s.out.files).length, 0);
});

test("idempotent: a pinned marker means no second post (restart, re-create, resync)", async () => {
  const b = build();
  await allowGuild(b);
  daemonHas(b, { text: "hello", author: POSTER, origin_msg: null });
  assert.equal(await b.tickets.postOriginal(G, 5, CH), true);
  assert.equal(await b.tickets.postOriginal(G, 5, CH), false); // same process
  // a fresh process (bot restart) reads the marker back from the pins
  const c = build();
  await allowGuild(c);
  daemonHas(c, { text: "hello", author: POSTER, origin_msg: null });
  c.gw.pinnedMsgs.set(CH, b.gw.pinnedMsgs.get(CH)!);
  assert.equal(await c.tickets.postOriginal(G, 5, CH), false);
  assert.equal(c.gw.sent.length, 0);
  assert.equal(c.rpc.of("ticket.get").length, 0, "pins are checked before anything else");
  // another ticket's marker does not count
  assert.equal(await c.tickets.postOriginal(G, 6, CH), true);
});

test("idempotent across a retried intake Create (ticket.create returns the same ticket and channel)", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "x", title: "Fix button", summary: "" });
  b.rpc.handlers["ticket.search"] = () => ({ tickets: [] });
  daemonHas(b, { text: "post", author: POSTER, origin_msg: ORIGIN });
  const args = { guild: G, author: POSTER, type: "bug" as const, title: "Fix button", summary: "", text: "post", originMsg: ORIGIN, attachments: [], intakeChannel: INTAKE };
  await b.tickets.fileTicket(args);
  await b.tickets.fileTicket(args);
  assert.equal(originals(b).length, 1);
});

test("a failed pin still never posts twice in the same process", async () => {
  const b = build();
  await allowGuild(b);
  daemonHas(b, { text: "hello", author: POSTER, origin_msg: null });
  b.gw.pinFails = true;
  assert.equal(await b.tickets.postOriginal(G, 5, CH), true);
  assert.equal(await b.tickets.postOriginal(G, 5, CH), false);
  assert.equal(originals(b).length, 1);
});

test("old daemon without ticket.get: intake falls back to the bot's copy; resync posts nothing", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "x", title: "Fix button", summary: "" });
  await b.tickets.fileTicket({ guild: G, author: POSTER, type: "bug", title: "Fix button", summary: "", text: "my post", originMsg: ORIGIN, attachments: [], intakeChannel: INTAKE });
  assert.equal(originals(b)[0].out.embed!.description, "my post");
  assert.equal(await b.tickets.postOriginal(G, 7, CH), false);
  assert.equal(originals(b).length, 1);
});

test("resync backfill: posts once into open channels that lack it, finds #intake and the files itself", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.channelsByName.set("intake", INTAKE);
  b.gw.messages.set(ORIGIN, msg({ id: ORIGIN, attachments: [file("shot.png")] }));
  b.rpc.handlers["ticket.search"] = (a) => ({
    tickets: a.state === "open" ? [{ number: 5, title: "Fix button", state: "approved", type: "bug", slug: "x", channel: CH, author: POSTER }] : [],
  });
  b.rpc.handlers["outbox.list"] = () => ({ rows: [] });
  daemonHas(b, { text: "it broke", author: POSTER, origin_msg: ORIGIN });
  await b.stream.catchUpGuild(G);
  await b.stream.catchUpGuild(G); // a reconnect
  const o = originals(b);
  assert.equal(o.length, 1);
  assert.equal(o[0].channelId, CH);
  assert.match(o[0].out.content!, new RegExp(`/channels/${G}/${INTAKE}/${ORIGIN}\\)$`));
  assert.deepEqual(b.gw.sent.filter((s) => s.out.files).map((s) => s.out.files![0].name), ["shot.png"]);
});

test("resync backfill can be switched off", async () => {
  const b = build();
  await allowGuild(b);
  const { StreamHandler } = await import("./stream.js");
  const s = new StreamHandler({ streamRpc: b.streamRpc, control: b.rpc, gw: b.gw, gate: b.gate, tickets: b.tickets, channels: b.channels, owners: b.owners, retryMs: 0, backfillOriginals: false });
  b.rpc.handlers["ticket.search"] = (a) => ({ tickets: a.state === "open" ? [{ number: 5, title: "t", state: "approved", type: "bug", slug: "x", channel: CH, author: POSTER }] : [] });
  b.rpc.handlers["outbox.list"] = () => ({ rows: [] });
  daemonHas(b, { text: "x", author: POSTER, origin_msg: null });
  await s.catchUpGuild(G);
  assert.equal(originals(b).length, 0);
});

test("a ticket.get failure is logged, not thrown, and the next call retries", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.get"] = () => fail("not_found");
  assert.equal(await b.tickets.postOriginal(G, 5, CH), false);
  daemonHas(b, { text: "x", author: POSTER, origin_msg: null });
  assert.equal(await b.tickets.postOriginal(G, 5, CH), true);
});
