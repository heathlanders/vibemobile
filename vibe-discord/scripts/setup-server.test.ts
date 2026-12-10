import { test } from "node:test";
import assert from "node:assert/strict";
import { PermissionFlagsBits as P } from "discord.js";
import { computePlan, mergeOw, overwritesEqual, parseArgs, parseEnv, tokenFrom, verify, type Chan, type Ow, type Snapshot, type Step } from "./setup-server.js";

const G = "111111111111111111", BOT = "222222222222222222", OWNER = "333333333333333333", COLLAB = "444444444444444444";
const OTHER_ROLE = "555555555555555555", OTHER_USER = "666666666666666666", BOT_ROLE = "777777777777777777";
const bits = (...b: bigint[]) => b.reduce((a, x) => a | x, 0n);
const EVERYONE = { id: G, name: "@everyone", permissions: 0n };
const snap = (channels: Chan[] = [], roles = [EVERYONE]): Snapshot => ({ guildId: G, botId: BOT, people: [OWNER, COLLAB], channels, roles });

const PERSON = bits(P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks);
const DENY = bits(P.ViewChannel, P.CreatePublicThreads, P.CreatePrivateThreads);
const BOT_CAT = bits(P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageMessages, P.PinMessages, P.ManageChannels, P.ManageThreads);
const BOT_TOP = bits(P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory);
const good = (bot: bigint): Ow[] => [
  { id: G, type: 0, allow: 0n, deny: DENY },
  { id: BOT, type: 1, allow: bot, deny: 0n },
  { id: OWNER, type: 1, allow: PERSON, deny: 0n },
  { id: COLLAB, type: 1, allow: PERSON, deny: 0n },
];
let n = 100000000000000000n;
const chan = (name: string, type: number, overwrites: Ow[], extra: Partial<Chan> = {}): Chan =>
  ({ id: String(n++), name, type, parent_id: null, rate_limit_per_user: 0, overwrites, ...extra });
const goodGuild = (rate = 30): Chan[] => [
  chan("BUGS", 4, good(BOT_CAT)), chan("FEATURES", 4, good(BOT_CAT)), chan("UPDATES", 4, good(BOT_CAT)),
  chan("intake", 0, good(BOT_TOP), { rate_limit_per_user: rate }), chan("ticket-log", 0, good(BOT_TOP)),
];

test("parseArgs: ok, modes exclusive, bad id, missing owner, unknown flag", () => {
  assert.deepEqual(parseArgs(["--guild", G, "--owner", OWNER, "--collaborator", COLLAB, "--apply"]), { args: { guild: G, owner: OWNER, collaborators: [COLLAB], mode: "apply" } });
  assert.ok("args" in parseArgs(["--guild", G, "--selftest"]));
  assert.ok("error" in parseArgs(["--guild", G, "--owner", OWNER, "--apply", "--verify"]));
  assert.ok("error" in parseArgs(["--guild", "1", "--owner", "2"]));
  assert.ok("error" in parseArgs(["--guild", G]));
  assert.ok("error" in parseArgs(["--guild", G, "--owner", OWNER, "--nope"]));
});

test("env parse: token, quotes, comments; error never leaks token", () => {
  assert.equal(tokenFrom("# c\nOTHER=x\nDISCORD_TOKEN=abc.def\n"), "abc.def");
  assert.equal(tokenFrom('DISCORD_TOKEN="quoted.tok"'), "quoted.tok");
  assert.equal(parseEnv("#DISCORD_TOKEN=nope").DISCORD_TOKEN, undefined);
  assert.throws(
    () => tokenFrom("OTHER=secret-value-123\n#DISCORD_TOKEN=secret-token"),
    (e: Error) => e.message === "DISCORD_TOKEN missing in ~/.config/vibe-discord.env" && !e.message.includes("secret"),
  );
});

test("plan on empty guild creates 5 channels with exact overwrites", () => {
  const plan = computePlan(snap());
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.steps.length, 5);
  const creates = plan.steps.filter((s): s is Extract<Step, { kind: "create" }> => s.kind === "create");
  assert.deepEqual(creates.map((c) => c.name), ["BUGS", "FEATURES", "UPDATES", "intake", "ticket-log"]);
  for (const c of creates) {
    assert.ok(overwritesEqual(c.overwrites, good(c.type === 4 ? BOT_CAT : BOT_TOP)), c.name);
    assert.equal(c.rate, c.name === "intake" ? 30 : undefined);
  }
});

test("plan on correct guild is empty; non-zero slowmode is kept and reported", () => {
  assert.deepEqual(computePlan(snap(goodGuild())).steps, []);
  const p = computePlan(snap(goodGuild(10)));
  assert.deepEqual(p.steps, []);
  assert.ok(p.notes[0].includes("10"));
});

test("zero slowmode on existing intake plans 30", () => {
  assert.deepEqual(computePlan(snap(goodGuild(0))).steps.map((s) => s.kind), ["slowmode"]);
});

test("merge keeps unrelated bits and ignores foreign overwrites", () => {
  const m = mergeOw({ id: BOT, type: 1, allow: bits(P.Speak), deny: bits(P.SendMessages, P.Connect) }, { id: BOT, type: 1, allow: bits(P.SendMessages), deny: 0n });
  assert.equal(m.allow, bits(P.Speak, P.SendMessages));
  assert.equal(m.deny, bits(P.Connect));
  const g = goodGuild();
  g[0].overwrites = [
    { id: OTHER_ROLE, type: 0, allow: bits(P.ManageChannels), deny: 0n },
    { id: OTHER_USER, type: 1, allow: 0n, deny: bits(P.ViewChannel) },
  ];
  const steps = computePlan(snap(g)).steps;
  assert.ok(steps.length > 0);
  for (const s of steps) if (s.kind === "overwrite") assert.ok(![OTHER_ROLE, OTHER_USER].includes(s.next.id));
});

test("duplicate name and wrong type are errors", () => {
  assert.equal(computePlan(snap([...goodGuild(), chan("Intake", 0, [])])).errors.length, 1);
  const wrong = computePlan(snap([chan("bugs", 0, [])]));
  assert.equal(wrong.errors.length, 1);
  assert.deepEqual(wrong.steps, []);
});

test("verify: each forbidden server-wide perm fails, via @everyone and via bot role", () => {
  for (const name of ["Administrator", "ManageRoles", "ManageChannels", "ManageMessages", "ManageThreads", "PinMessages"] as const) {
    const viaEveryone = verify(snap(goodGuild(), [{ ...EVERYONE, permissions: P[name] }]), []);
    assert.ok(viaEveryone.failures.some((f) => f.includes(name)), name);
    const roles = [EVERYONE, { id: BOT_ROLE, name: "bot", permissions: P[name] }];
    assert.ok(verify(snap(goodGuild(), roles), [BOT_ROLE]).failures.some((f) => f.includes(name)), name);
  }
});

test("verify: clean passes; drift fails; admin role warns", () => {
  const roles = [
    { ...EVERYONE, permissions: bits(P.ViewChannel) },
    { id: OTHER_ROLE, name: "mods", permissions: P.ManageMessages },
    { id: BOT_ROLE, name: "bot", permissions: bits(P.SendMessages) },
  ];
  assert.deepEqual(verify(snap(goodGuild(), roles), [BOT_ROLE]).failures, []);
  const g = goodGuild();
  g[1].overwrites = [];
  assert.ok(verify(snap(g, roles), [BOT_ROLE]).failures.some((f) => f.startsWith("drift")));
  const adm = [...roles, { id: "888888888888888888", name: "boss", permissions: P.Administrator }];
  assert.ok(verify(snap(goodGuild(), adm), [BOT_ROLE]).plan.warnings.some((w) => w.includes("Administrator")));
});

test("warnings: role view overwrite, child channels, top-level under category", () => {
  const g = goodGuild();
  g[0].overwrites = [...g[0].overwrites, { id: OTHER_ROLE, type: 0, allow: bits(P.ViewChannel), deny: 0n }];
  g.push(chan("ticket-1", 0, [], { parent_id: g[0].id }));
  g[4].parent_id = g[1].id;
  const w = computePlan(snap(g)).warnings.join("\n");
  assert.ok(w.includes(`role overwrite ${OTHER_ROLE}`));
  assert.ok(w.includes("ticket-1") && w.includes("not synced"));
  assert.ok(w.includes("ticket-log sits under"));
});

test("warnings: @everyone view overwrite is fixed by the plan, not warned", () => {
  const g = goodGuild();
  g[0].overwrites = g[0].overwrites.map((o) => (o.id === G ? { ...o, allow: P.ViewChannel, deny: 0n } : o));
  const plan = computePlan(snap(g));
  assert.ok(!plan.warnings.some((w) => w.includes("role overwrite")));
  assert.ok(plan.steps.some((s) => s.kind === "overwrite" && s.next.id === G && (s.next.deny & P.ViewChannel) !== 0n));
});

test("overwritesEqual is order independent", () => {
  const a = good(BOT_CAT);
  assert.ok(overwritesEqual(a, [...a].reverse()));
  assert.ok(!overwritesEqual(a, a.slice(1)));
  assert.ok(!overwritesEqual(a, [{ ...a[0], deny: 0n }, ...a.slice(1)]));
});
