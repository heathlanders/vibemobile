import { test } from "node:test";
import assert from "node:assert/strict";
import { fail, msg, press } from "./fakes.js";
import { G, OWNER, POSTER, allowGuild, build } from "./harness.js";
import { parseProposal } from "./intake.js";
import { AmbiguousCategory, type Component, type StoredMessage } from "./types.js";

const labels = (out: { rows?: Component[][] }) => (out.rows ?? []).flat().map((c) => (c.kind === "button" ? c.label : `[${c.placeholder}]`));
const ids = (out: { rows?: Component[][] }) => (out.rows ?? []).flat().map((c) => c.id);
const triageOk = (o: object) => ({ verdict: "new", ref: null, type: "bug", title: "Fix button", summary: "It breaks", missing: [], ...o });

async function posted(verdict: object | "unavailable" | "busy", over: Parameters<typeof msg>[0] = {}) {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["triage"] = () => (typeof verdict === "string" ? fail(verdict === "busy" ? "busy" : "triage_unavailable") : triageOk(verdict));
  const m = msg({ authorId: POSTER, ...over });
  b.gw.messages.set(m.id, m);
  await b.router.onMessage(m);
  const reply = b.gw.sent.at(-1);
  const stored = (r: NonNullable<typeof reply>): StoredMessage => ({ id: r.id, channelId: r.channelId, embed: r.out.embed ?? null, mine: true });
  return { b, m, reply, stored };
}

test("bot, webhook and system messages are ignored", async () => {
  for (const o of [{ authorBot: true }, { webhookId: "700000000000000001" }, { system: true }]) {
    const { b, reply } = await posted({}, o);
    assert.equal(reply, undefined);
    assert.equal(b.rpc.of("triage").length, 0);
  }
});

test("a non-member in #intake is ignored without a reply", async () => {
  const { b, reply } = await posted({}, { authorId: "200000000000000077" });
  assert.equal(reply, undefined);
  assert.equal(b.rpc.of("triage").length, 0);
});

test("posts in an unmapped or unchecked guild are ignored", async () => {
  const b = build();
  await b.router.onMessage(msg({ authorId: POSTER }));
  assert.equal(b.gw.sent.length, 0);
});

test("verdict new: Create, Change type, Not a ticket; reply points at the post; missing shown", async () => {
  const { reply, m } = await posted({ missing: ["device", "steps"] });
  assert.ok(reply);
  assert.equal(reply.replyTo, m.id);
  assert.deepEqual(labels(reply.out), ["Create", "Not a ticket", "[Change type]"]);
  const miss = reply.out.embed!.fields!.find((f) => f.name === "Please add")!.value;
  assert.match(miss, /device/);
  assert.match(miss, /steps/);
  assert.equal(reply.out.embed!.title, "Fix button");
});

test("verdict matches: Add to #N, It's different", async () => {
  const { reply } = await posted({ verdict: "matches", ref: "#12" });
  assert.deepEqual(labels(reply!.out), ["Add to #12", "It's different"]);
});

test("verdict done: Still broken, Never mind", async () => {
  const { reply } = await posted({ verdict: "done", ref: 7 });
  assert.deepEqual(labels(reply!.out), ["Still broken", "Never mind"]);
});

test("matches without a usable ref falls back to new", async () => {
  const { reply } = await posted({ verdict: "matches", ref: null });
  assert.deepEqual(labels(reply!.out), ["Create", "Not a ticket", "[Change type]"]);
});

test("triage_unavailable and busy offer Create untriaged", async () => {
  for (const v of ["unavailable", "busy"] as const) {
    const { reply } = await posted(v, { content: "Login page is broken\nmore text" });
    assert.deepEqual(labels(reply!.out), ["Create untriaged", "Not a ticket", "[Change type]"]);
    assert.equal(reply!.out.embed!.title, "Login page is broken");
    assert.equal(reply!.out.embed!.description, "Login page is broken more text");
  }
});

test("a triage with an empty summary shows the post's first lines instead", async () => {
  const { reply } = await posted({ summary: "" }, { content: "  Export does nothing\n\nTried two browsers.\nNo error.\nDropped line." });
  assert.equal(reply!.out.embed!.description, "Export does nothing Tried two browsers. No error.");
  assert.equal(parseProposal(reply!.out.embed)!.summary, "Export does nothing Tried two browsers. No error.");
});

test("customIds are restart-safe: the proposal parses back from the stored embed alone", async () => {
  const { reply } = await posted({ verdict: "matches", ref: 12, missing: ["a"] });
  const p = parseProposal(reply!.out.embed);
  assert.deepEqual(p, { verdict: "matches", ref: 12, type: "bug", title: "Fix button", summary: "It breaks", missing: ["a"] });
  for (const id of ids(reply!.out)) assert.ok(id.length <= 100 && id.startsWith("in:"));
});

test("only the poster or an owner may press; others get an ephemeral refusal and nothing happens", async () => {
  const { b, reply, stored } = await posted({});
  const create = ids(reply!.out)[0];
  const stranger = press({ customId: create, message: stored(reply!), userId: "200000000000000055" });
  await b.router.onPress(stranger);
  assert.equal(stranger.followUps.length, 1);
  assert.equal(b.rpc.of("ticket.create").length, 0);

  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "fix-button", title: "Fix button", summary: "" });
  const owner = press({ customId: create, message: stored(reply!), userId: OWNER });
  await b.router.onPress(owner);
  assert.equal(b.rpc.of("ticket.create").length, 1);
});

test("Create: ticket.create with origin_msg, category by type, no overwrites, status posted and pinned, files mirrored", async () => {
  const { b, reply, stored, m } = await posted({ type: "feature" }, { attachments: [{ id: "1", name: "a.png", size: 10, mime: "image/png", url: "https://cdn.discordapp.com/a.png" }] });
  b.gw.messages.set(m.id, { ...m, attachments: [{ id: "1", name: "a.png", size: 10, mime: "image/png", url: "https://cdn.discordapp.com/a.png" }] });
  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "fix-button", title: "Fix button", summary: "" });
  await b.router.onPress(press({ customId: ids(reply!.out)[0], message: stored(reply!) }));
  const c = b.rpc.of("ticket.create")[0].args;
  assert.equal(c.origin_msg, m.id);
  assert.equal(c.author, POSTER);
  assert.equal(c.type, "feature");
  assert.equal(c.links, undefined);
  assert.deepEqual(b.gw.created, [{ guild: G, name: "5-fix-button", parentId: "900000000000000002" }]);
  assert.equal(b.gw.pins.length, 2); // the status, then the original post (76 T1)
  await b.mirror.submit({ guild: G, number: 5, author: POSTER, text: "", msg: null, attachments: [] }); // drain queue
  assert.equal(b.uploads.length, 1);
  assert.equal(b.uploads[0].meta.number, 5);
  const last = b.gw.edits.at(-1)!;
  assert.match(last.out.embed!.title, /Created #5/);
  assert.deepEqual(last.out.rows, []);
});

test("It's different links related; Still broken links regression_of", async () => {
  for (const [verdict, action, key] of [["matches", "diff", "related"], ["done", "still", "regression_of"]] as const) {
    const { b, reply, stored } = await posted({ verdict, ref: 9 });
    b.rpc.handlers["ticket.create"] = () => ({ number: 6, slug: "x", title: "Fix button", summary: "" });
    const id = ids(reply!.out).find((i) => i.startsWith(`in:${action}:`))!;
    await b.router.onPress(press({ customId: id, message: stored(reply!) }));
    assert.deepEqual(b.rpc.of("ticket.create")[0].args.links, { [key]: 9 });
  }
});

test("Change type rebuilds the proposal with the new type", async () => {
  const { b, reply, stored } = await posted({});
  const sel = ids(reply!.out).find((i) => i.startsWith("in:type:"))!;
  await b.router.onPress(press({ customId: sel, values: ["update"], message: stored(reply!) }));
  assert.equal(parseProposal(b.gw.edits.at(-1)!.out.embed)!.type, "update");
});

test("Not a ticket and Never mind end the proposal without touching the daemon", async () => {
  const { b, reply, stored } = await posted({});
  await b.router.onPress(press({ customId: ids(reply!.out)[1], message: stored(reply!) }));
  assert.deepEqual(b.gw.edits.at(-1)!.out.rows, []);
  assert.equal(b.rpc.of("ticket.create").length, 0);
});

test("Add to #N: event.append on N with 'added by', and a copy posted in N's channel", async () => {
  const { b, reply, stored } = await posted({ verdict: "matches", ref: 12 });
  b.channels.set(G, 12, "300000000000000012");
  b.rpc.handlers["event.append"] = () => ({ event: 1 });
  await b.router.onPress(press({ customId: ids(reply!.out)[0], message: stored(reply!) }));
  const a = b.rpc.of("event.append")[0].args;
  assert.equal(a.number, 12);
  assert.match(a.text, new RegExp(`^added by <@${POSTER}>: the app button`));
  const copy = b.gw.sent.find((s) => s.channelId === "300000000000000012")!;
  assert.match(copy.out.content!, /Added by/);
  assert.equal(b.rpc.of("ticket.create").length, 0);
});

test("a missing category is reported before any ticket is created", async () => {
  const { b, reply, stored } = await posted({});
  b.gw.categories.delete("BUGS");
  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "x", title: "Fix button", summary: "" });
  const p = press({ customId: ids(reply!.out)[0], message: stored(reply!) });
  await b.router.onPress(p);
  assert.equal(b.rpc.of("ticket.create").length, 0);
  assert.match(p.followUps[0], /BUGS/);
  assert.ok(b.gw.edits.at(-1)!.out.rows!.length > 0, "buttons restored");
});

test("triage unknown_guild makes the bot leave", async () => {
  const b = build();
  await allowGuild(b);
  b.rpc.handlers["triage"] = () => fail("unknown_guild");
  // wrap like main.ts does
  const wrapped = b.gate.wrap(b.rpc);
  await assert.rejects(wrapped.request("triage", { guild: G }));
  assert.deepEqual(b.gw.left, [G]);
  assert.equal(b.gate.isAllowed(G), false);
});

test("Create uses the daemon's cleaned title and summary for the status embed, not the bot's copy", async () => {
  const { b, reply, stored } = await posted({});
  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "clean", title: "Cleaned title", summary: "Cleaned summary" });
  await b.router.onPress(press({ customId: ids(reply!.out)[0], message: stored(reply!) }));
  const status = b.gw.sent.find((s) => s.out.embed?.footer?.startsWith("vibe-ticket"))!;
  assert.equal(status.out.embed!.title, "#5 Cleaned title");
  assert.equal(status.out.embed!.description, "Cleaned summary");
});

test("Add to #N is idempotent by the intake message id (msg + kind message) and says so when the ticket is closed", async () => {
  const { b, reply, stored, m } = await posted({ verdict: "matches", ref: 12 });
  b.channels.set(G, 12, "300000000000000012");
  b.rpc.handlers["event.append"] = () => ({ event: 1 });
  await b.router.onPress(press({ customId: ids(reply!.out)[0], message: stored(reply!) }));
  const a = b.rpc.of("event.append")[0].args;
  assert.equal(a.msg, m.id);
  assert.equal(a.kind, "message");

  b.rpc.handlers["event.append"] = () => fail("ticket_closed");
  const p = press({ customId: ids(reply!.out)[0], message: stored(reply!) });
  await b.router.onPress(p);
  assert.match(p.followUps[0], /closed/);
  assert.equal(b.gw.sent.filter((s) => s.channelId === "300000000000000012").length, 1, "no second copy in the channel");
});

test("two categories with the same name: nothing is created and the presser is told", async () => {
  const { b, reply, stored } = await posted({});
  b.gw.findCategory = async () => {
    throw new AmbiguousCategory("BUGS");
  };
  b.rpc.handlers["ticket.create"] = () => ({ number: 5, slug: "x", title: "T", summary: "" });
  const p = press({ customId: ids(reply!.out)[0], message: stored(reply!) });
  await b.router.onPress(p);
  assert.equal(b.rpc.of("ticket.create").length, 0);
  assert.match(p.followUps[0], /More than one category/);
});
