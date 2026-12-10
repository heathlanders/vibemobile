import { test } from "node:test";
import assert from "node:assert/strict";
import { fail } from "./fakes.js";
import { G, build } from "./harness.js";
import { toPayload, DiscordGateway } from "./discord.js";

test("server.lookup unknown: the bot leaves the guild; mapped: it stays", async () => {
  const b = build();
  b.rpc.handlers["server.lookup"] = (a) => (a.guild === G ? { unknown: true } : { project: { id: "p", name: "P" } });
  assert.equal(await b.gate.check(G), false);
  assert.deepEqual(b.gw.left, [G]);
  assert.equal(await b.gate.check("100000000000000002"), true);
  assert.equal(b.gate.isAllowed("100000000000000002"), true);
  assert.deepEqual(b.gw.left, [G]);
});

test("any op answering unknown_guild makes the bot leave", async () => {
  const b = build();
  await b.gate.check(G);
  b.rpc.handlers["ticket.search"] = () => fail("unknown_guild");
  await assert.rejects(b.gate.wrap(b.rpc).request("ticket.search", { guild: G }));
  assert.deepEqual(b.gw.left, [G]);
  assert.equal(b.gate.isAllowed(G), false);
});

test("messages from a guild that is not allowed are ignored by the router", async () => {
  const b = build();
  b.channels.set(G, 5, "300000000000000005");
  const { msg } = await import("./fakes.js");
  await b.router.onMessage(msg({ channelId: "300000000000000005", channelName: "5-x" }));
  await b.mirror.submit({ guild: G, number: 5, author: "1", text: "", msg: null, attachments: [] });
  assert.equal(b.mirrorRpc.of("event.append").length, 1, "only the flush call");
});

test("discord adapter: ticket channel is created with name, type and parent only (no permissionOverwrites)", async () => {
  let opts: Record<string, unknown> | undefined;
  const guild = { channels: { create: async (o: Record<string, unknown>) => ((opts = o), { id: "300000000000000042", permissionsLocked: true }) } };
  const client = { guilds: { cache: new Map([[G, guild]]) } };
  const gw = new DiscordGateway(client as never);
  assert.deepEqual(await gw.createTicketChannel(G, "5-x", "900000000000000001"), { id: "300000000000000042", locked: true });
  assert.deepEqual(Object.keys(opts!).sort(), ["name", "parent", "type"]);
  assert.equal(opts!.parent, "900000000000000001");
});

test("toPayload turns components into rows and never allows mentions", () => {
  const p = toPayload({ embed: { title: "t" }, rows: [[{ kind: "button", id: "a", label: "A", style: "primary" }]] });
  assert.equal(p.components!.length, 1);
  assert.deepEqual(p.allowedMentions.parse, []);
});
