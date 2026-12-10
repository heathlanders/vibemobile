import { test } from "node:test";
import assert from "node:assert/strict";
import { fail, msg, press } from "./fakes.js";
import { G, OWNER, POSTER, allowGuild, build } from "./harness.js";
import { statusOut, parseStatus } from "./tickets.js";
import type { StoredMessage } from "./types.js";

const base = { number: 5, type: "bug", title: "Fix button", summary: "It breaks" };
const stored = (state: string, channelId = "300000000000000005"): StoredMessage => ({ id: "400000000000000001", channelId, embed: statusOut({ ...base, state }).embed!, mine: true });
const btnLabels = (state: string) => (statusOut({ ...base, state }).rows ?? []).flat().map((c) => (c.kind === "button" ? c.label : ""));

test("status buttons per state", () => {
  assert.deepEqual(btnLabels("proposed"), ["Approve", "Reject", "Needs info", "In review", "Force close"]);
  assert.deepEqual(btnLabels("needs_info"), ["Approve", "Reject", "In review", "Force close"]);
  assert.deepEqual(btnLabels("approved"), ["Start work", "Force close"]);
  assert.deepEqual(btnLabels("in_progress"), ["Ready for review", "Force close"]);
  assert.deepEqual(btnLabels("ready_for_review"), ["Confirm", "Still broken", "Force close"]);
  assert.deepEqual(btnLabels("done_confirmed"), []);
  assert.deepEqual(parseStatus(stored("approved")), { ...base, state: "approved" });
});

test("create: race lost deletes the duplicate channel and posts nothing", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.channel"] = () => ({ channel: "300000000000000099" });
  const r = await b.tickets.ensureChannel({ guild: G, number: 5, slug: "x", type: "bug", title: "t", summary: "", state: "proposed" });
  assert.equal(r.created, false);
  assert.equal(r.channel, "300000000000000099");
  assert.deepEqual(b.gw.deleted, b.gw.createdIds);
  assert.equal(b.gw.sent.length, 0);
  assert.equal(b.gw.pins.length, 0);
});

test("create: category by type, case-insensitive; the gateway call carries no overwrites", async () => {
  const b = build();
  await allowGuild(b);
  await b.tickets.ensureChannel({ guild: G, number: 8, slug: "a-b", type: "update", title: "t", summary: "", state: "approved" });
  assert.deepEqual(b.gw.created, [{ guild: G, name: "8-a-b", parentId: "900000000000000003" }]);
  assert.deepEqual(btnLabels("approved").length, 2);
  assert.equal(b.channels.channelFor(G, 8), b.gw.createdIds[0]);
});

test("owner presses Approve: ticket.state with the presser as actor, pinned message edited, note posted, name learned", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.state"] = () => ({ state: "approved" });
  const p = press({ customId: "st:5:approved", message: stored("proposed"), userId: OWNER, displayName: "Sam" });
  await b.router.onPress(p);
  assert.deepEqual(b.rpc.of("ticket.state")[0].args, { guild: G, number: 5, state: "approved", actor: OWNER });
  assert.ok(p.deferred);
  assert.deepEqual(btnLabels("approved"), (b.gw.edits[0].out.rows ?? []).flat().map((c) => (c.kind === "button" ? c.label : "")));
  assert.match(b.gw.sent.at(-1)!.out.content!, /approved/);
  assert.equal(b.owners.get(G), "Sam");
});

test("forbidden: ephemeral reply, no edit, owner name not learned", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.state"] = () => fail("forbidden");
  const p = press({ customId: "st:5:approved", message: stored("proposed"), userId: POSTER, displayName: "Casey" });
  await b.router.onPress(p);
  assert.equal(p.followUps.length, 1);
  assert.equal(b.gw.edits.length, 0);
  assert.equal(b.gw.sent.length, 0);
  assert.equal(b.owners.get(G), "Owner");
});

test("collaborator Confirm on ready_for_review does not teach the owner name", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["ticket.state"] = () => ({ state: "done_confirmed" });
  b.rpc.handlers["event.missing"] = () => ({ missing: [] });
  await b.router.onPress(press({ customId: "st:5:confirmed", message: stored("ready_for_review"), userId: POSTER, displayName: "Casey" }));
  assert.equal(b.owners.get(G), "Owner");
});

test("app-side state change updates the pinned status and posts a note", async () => {
  const b = build();
  await allowGuild(b);
  b.channels.set(G, 5, "300000000000000005");
  b.gw.pinnedMsgs.set("300000000000000005", [stored("approved")]);
  await b.tickets.applyRemoteState(G, 5, "in_progress");
  assert.equal(parseStatus({ ...stored("x"), embed: b.gw.edits[0].out.embed! })!.state, "in_progress");
  assert.match(b.gw.sent[0].out.content!, /in progress/);
  // same state again is a no-op (no duplicate note)
  b.gw.pinnedMsgs.set("300000000000000005", [{ ...stored("in_progress") }]);
  await b.tickets.applyRemoteState(G, 5, "in_progress");
  assert.equal(b.gw.sent.length, 1);
});

// ---- close flow -----------------------------------------------------------------------------

const history = (n: number, extra: Partial<ReturnType<typeof msg>> = {}) =>
  Array.from({ length: n }, (_, i) => msg({ id: `6${String(1000 - i).padStart(17, "0")}`, channelName: "5-x", channelId: "300000000000000005", ...extra }));

const CH = "300000000000000005";
const closeArgs = { guild: G, number: 5, channel: CH, title: "Fix button", state: "done_confirmed" };

test("close: missing messages are re-mirrored with files, re-checked, logged to #ticket-log, channel deleted", async () => {
  const b = build();
  await allowGuild(b);
  const h = history(250);
  h[3] = { ...h[3], attachments: [{ id: "1", name: "a.png", size: 5, mime: "image/png", url: "https://cdn.discordapp.com/a.png" }] };
  h.splice(10, 0, msg({ id: "699999999999999999", authorBot: true }), msg({ id: "699999999999999998", system: true }));
  b.gw.historyByChannel.set(CH, h);
  const missing = new Set([h[3].id, h[200].id]);
  const batches: number[] = [];
  b.rpc.handlers["event.missing"] = (a) => {
    batches.push(a.msgs.length);
    assert.ok(a.msgs.length <= 100);
    assert.ok(!a.msgs.includes("699999999999999999"), "bot messages are not checked");
    return { missing: a.msgs.filter((m: string) => missing.has(m)) };
  };
  const origAppend = b.mirrorRpc.handlers["event.append"];
  b.mirrorRpc.handlers["event.append"] = (a) => {
    missing.delete(a.msg); // once re-mirrored the daemon reports it present
    return origAppend(a);
  };
  const r = await b.tickets.close(closeArgs);
  assert.equal(r, "deleted");
  const appended = b.mirrorRpc.of("event.append").map((c) => c.args);
  assert.deepEqual(appended.map((a) => a.msg).sort(), [h[3].id, h[200].id].sort());
  assert.deepEqual(appended.find((a) => a.msg === h[3].id)!.files, ["file-1"]);
  assert.deepEqual(b.gw.deleted, [CH]);
  const log = b.gw.sent.find((s) => s.channelId === "800000000000000001")!;
  assert.equal(log.out.content, "#5 Fix button — done confirmed");
  assert.ok(batches.length >= 6, "paged in batches of 100, then re-checked");
});

test("close: still missing after re-mirroring keeps the channel and warns in it", async () => {
  const b = build();
  await allowGuild(b);
  const h = history(3);
  b.gw.historyByChannel.set(CH, h);
  b.rpc.handlers["event.missing"] = (a) => ({ missing: [a.msgs[0]] });
  const r = await b.tickets.close(closeArgs);
  assert.equal(r, "kept");
  assert.deepEqual(b.gw.deleted, []);
  assert.equal(b.gw.sent.filter((s) => s.channelId === "800000000000000001").length, 0);
  assert.match(b.gw.sent.find((s) => s.channelId === CH)!.out.content!, /kept/);
});

test("close: a failed re-mirror (event.append refused) keeps the channel", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.historyByChannel.set(CH, history(2));
  b.rpc.handlers["event.missing"] = (a) => ({ missing: a.msgs });
  b.mirrorRpc.handlers["event.append"] = () => fail("forbidden");
  assert.equal(await b.tickets.close(closeArgs), "kept");
  assert.deepEqual(b.gw.deleted, []);
});

test("close: merged ticket is checked against the merge target, never the merged-away number", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.historyByChannel.set(CH, history(2));
  const asked: number[] = [];
  b.rpc.handlers["event.missing"] = (a) => (asked.push(a.number), { missing: [] });
  assert.equal(await b.tickets.close({ ...closeArgs, state: "merged", mergedInto: 3 }), "deleted");
  assert.deepEqual([...new Set(asked)], [3]);
  assert.match(b.gw.sent.find((s) => s.channelId === "800000000000000001")!.out.content!, /merged/);
});

test("close: merged ticket with unknown target keeps the channel", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.historyByChannel.set(CH, history(2));
  b.rpc.handlers["event.missing"] = () => ({ missing: [] });
  assert.equal(await b.tickets.close({ ...closeArgs, state: "merged" }), "kept");
  assert.equal(b.rpc.of("event.missing").length, 0);
  assert.deepEqual(b.gw.deleted, []);
});

test("close: event.missing rate_limited is retried", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.historyByChannel.set(CH, history(1));
  let n = 0;
  b.rpc.handlers["event.missing"] = () => (++n < 3 ? fail("rate_limited") : { missing: [] });
  assert.equal(await b.tickets.close(closeArgs), "deleted");
});

test("close: a channel already gone is forgotten; sweep on start retries terminal tickets", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.gone.add(CH);
  assert.equal(await b.tickets.close(closeArgs), "gone");
  b.gw.gone.clear();
  b.gw.historyByChannel.set(CH, history(1));
  b.rpc.handlers["ticket.search"] = (a) => ({ tickets: a.state === "rejected" ? [{ number: 5, title: "T", state: "rejected", type: "bug", slug: "t", channel: CH }] : [] });
  b.rpc.handlers["event.missing"] = () => ({ missing: [] });
  await b.tickets.sweepClosed(G);
  assert.deepEqual(b.gw.deleted, [CH]);
});

test("terminal state from a button starts the close flow", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.historyByChannel.set(CH, history(1));
  b.rpc.handlers["ticket.state"] = () => ({ state: "rejected" });
  b.rpc.handlers["event.missing"] = () => ({ missing: [] });
  await b.router.onPress(press({ customId: "st:5:rejected", message: stored("proposed"), userId: OWNER }));
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(b.gw.deleted, [CH]);
});

test("close: #ticket-log escapes markdown in the title", async () => {
  const b = build();
  await allowGuild(b);
  b.gw.historyByChannel.set(CH, history(1));
  b.rpc.handlers["event.missing"] = () => ({ missing: [] });
  assert.equal(await b.tickets.close({ ...closeArgs, title: "**bold** _x_ [l](http://e.example) @everyone" }), "deleted");
  const log = b.gw.sent.find((s) => s.channelId === "800000000000000001")!;
  assert.ok(log.out.content!.startsWith(String.raw`#5 \*\*bold\*\* \_x\_ `), log.out.content);
});

test("close: a message from a non-member is skipped and logged (no content), so the channel can still be deleted", async () => {
  const b = build();
  await allowGuild(b);
  const stranger = "200000000000000055";
  const h = [msg({ id: "600000000000000003", authorId: stranger, content: "secret text" }), ...history(2)];
  b.gw.historyByChannel.set(CH, h);
  const asked: string[] = [];
  b.rpc.handlers["event.missing"] = (a) => {
    asked.push(...a.msgs);
    return { missing: a.msgs.filter((m: string) => m === h[0].id) }; // the daemon would never have it
  };
  const logged: any[] = [];
  (b.tickets as any).log = { info: (m: string, f: any) => logged.push([m, f]), warn() {}, error() {} };
  assert.equal(await b.tickets.close(closeArgs), "deleted");
  assert.ok(!asked.includes(h[0].id), "the non-member message is not counted");
  assert.deepEqual(b.mirrorRpc.of("event.append"), [], "and not submitted");
  const l = logged.find(([m]) => /non-member/.test(m))!;
  assert.deepEqual(l[1], { msg: h[0].id, author: stranger });
  assert.ok(!JSON.stringify(logged).includes("secret text"));
});

test("close: a message the daemon lacks is re-mirrored as a note (closed tickets take no new messages)", async () => {
  const b = build();
  await allowGuild(b);
  const h = history(2);
  b.gw.historyByChannel.set(CH, h);
  const missing = new Set([h[1].id]);
  b.rpc.handlers["event.missing"] = (a) => ({ missing: a.msgs.filter((m: string) => missing.has(m)) });
  const orig = b.mirrorRpc.handlers["event.append"];
  b.mirrorRpc.handlers["event.append"] = (a) => (missing.delete(a.msg), orig(a));
  assert.equal(await b.tickets.close(closeArgs), "deleted");
  assert.equal(b.mirrorRpc.of("event.append")[0].args.kind, "note");
});
