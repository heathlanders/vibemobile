// One-time operator script: reconcile a Discord server's layout and permissions for the
// ticket bot (proposal 74, ADR 0034). REST only; it never logs in to the gateway.
// Usage: npx tsx scripts/setup-server.ts --guild <id> --owner <id> [--collaborator <id> ...] [--apply | --verify | --selftest]

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DiscordAPIError, PermissionFlagsBits as P, REST, Routes } from "discord.js";

export const USAGE =
  "usage: setup-server.ts --guild <id> --owner <id> [--collaborator <id> ...] [--apply | --verify | --selftest]\n" +
  "  default is a dry run; --selftest needs only --guild";

export type Mode = "dry" | "apply" | "verify" | "selftest";
export type Args = { guild: string; owner?: string; collaborators: string[]; mode: Mode };
export type Ow = { id: string; type: 0 | 1; allow: bigint; deny: bigint };
export type Chan = { id: string; name: string; type: number; parent_id: string | null; rate_limit_per_user: number; overwrites: Ow[] };
export type Role = { id: string; name: string; permissions: bigint };
export type Snapshot = { guildId: string; botId: string; people: string[]; channels: Chan[]; roles: Role[] };
export type Step =
  | { kind: "create"; name: string; type: 0 | 4; overwrites: Ow[]; rate?: number }
  | { kind: "overwrite"; channelId: string; name: string; old: Ow | undefined; next: Ow }
  | { kind: "slowmode"; channelId: string; name: string; value: number };
export type Plan = { errors: string[]; steps: Step[]; warnings: string[]; notes: string[] };

const SNOWFLAKE = /^\d{17,20}$/;
const CATEGORIES = ["BUGS", "FEATURES", "UPDATES"];
const TOP = ["intake", "ticket-log"];
const FORBIDDEN = ["Administrator", "ManageRoles", "ManageChannels", "ManageMessages", "ManageThreads", "PinMessages"] as const;
const bits = (...b: bigint[]) => b.reduce((a, x) => a | x, 0n);

const EVERYONE_DENY = bits(P.ViewChannel, P.CreatePublicThreads, P.CreatePrivateThreads);
const PERSON_ALLOW = bits(P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks);
const BOT_CATEGORY = bits(P.ViewChannel, P.SendMessages, P.EmbedLinks, P.AttachFiles, P.ReadMessageHistory, P.ManageMessages, P.PinMessages, P.ManageChannels, P.ManageThreads);
const BOT_TOP = bits(P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory);

// ---- pure logic ----

export function parseArgs(argv: string[]): { args: Args } | { error: string } {
  const out: Args = { guild: "", collaborators: [], mode: "dry" };
  const modes: Mode[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply" || a === "--verify" || a === "--selftest") modes.push(a.slice(2) as Mode);
    else if (a === "--guild" || a === "--owner" || a === "--collaborator") {
      const v = argv[++i];
      if (v === undefined || !SNOWFLAKE.test(v)) return { error: `${a} needs a snowflake id` };
      if (a === "--guild") out.guild = v;
      else if (a === "--owner") out.owner = v;
      else out.collaborators.push(v);
    } else return { error: `unknown argument: ${a}` };
  }
  if (modes.length > 1) return { error: "--apply, --verify and --selftest are mutually exclusive" };
  if (modes[0]) out.mode = modes[0];
  if (!out.guild) return { error: "--guild is required" };
  if (out.mode !== "selftest" && !out.owner) return { error: "--owner is required" };
  return { args: out };
}

export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    let v = line.slice(eq + 1).trim();
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.endsWith(v[0])) v = v.slice(1, -1);
    env[line.slice(0, eq).trim()] = v;
  }
  return env;
}

export function tokenFrom(text: string): string {
  const t = parseEnv(text).DISCORD_TOKEN;
  if (!t) throw new Error("DISCORD_TOKEN missing in ~/.config/vibe-discord.env");
  return t;
}

export const permNames = (b: bigint): string =>
  Object.entries(P).filter(([, v]) => (b & v) === v && v !== 0n).map(([k]) => k).join(", ") || "-";

const sameOw = (a: Ow, b: Ow) => a.id === b.id && a.type === b.type && a.allow === b.allow && a.deny === b.deny;

export function overwritesEqual(a: Ow[], b: Ow[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x) => b.some((y) => sameOw(x, y)));
}

export function mergeOw(old: Ow | undefined, want: Ow): Ow {
  const oa = old?.allow ?? 0n, od = old?.deny ?? 0n;
  return { id: want.id, type: want.type, allow: (oa | want.allow) & ~want.deny, deny: (od | want.deny) & ~want.allow };
}

function wanted(name: string, s: Snapshot): Ow[] {
  const isCat = CATEGORIES.includes(name);
  return [
    { id: s.guildId, type: 0, allow: 0n, deny: EVERYONE_DENY },
    { id: s.botId, type: 1, allow: isCat ? BOT_CATEGORY : BOT_TOP, deny: 0n },
    ...s.people.map((id): Ow => ({ id, type: 1, allow: PERSON_ALLOW, deny: 0n })),
  ];
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function computePlan(s: Snapshot): Plan {
  const plan: Plan = { errors: [], steps: [], warnings: [], notes: [] };
  const found = new Map<string, Chan>();
  const targets: [string, 0 | 4][] = [...CATEGORIES.map((n): [string, 0 | 4] => [n, 4]), ...TOP.map((n): [string, 0 | 4] => [n, 0])];
  for (const [name, type] of targets) {
    const hits = s.channels.filter((c) => sameName(c.name, name));
    if (hits.length > 1) plan.errors.push(`more than one channel named "${name}" (${hits.map((h) => h.id).join(", ")})`);
    else if (hits[0] && hits[0].type !== type) plan.errors.push(`"${name}" exists with channel type ${hits[0].type}, expected ${type}`);
    else if (hits[0]) found.set(name, hits[0]);
  }
  if (plan.errors.length) return plan;

  for (const [name, type] of targets) {
    const ch = found.get(name);
    const want = wanted(name, s);
    if (!ch) {
      const rate = name === "intake" ? 30 : undefined;
      plan.steps.push({ kind: "create", name, type, overwrites: want.map((w) => mergeOw(undefined, w)), rate });
      continue;
    }
    for (const w of want) {
      const old = ch.overwrites.find((o) => o.id === w.id && o.type === w.type);
      const next = mergeOw(old, w);
      if (!old || old.allow !== next.allow || old.deny !== next.deny) plan.steps.push({ kind: "overwrite", channelId: ch.id, name, old, next });
    }
    if (name === "intake") {
      if (ch.rate_limit_per_user === 0) plan.steps.push({ kind: "slowmode", channelId: ch.id, name, value: 30 });
      else plan.notes.push(`intake slowmode is already ${ch.rate_limit_per_user}s; left as is`);
    }
  }
  warn(plan, s, found);
  return plan;
}

function warn(plan: Plan, s: Snapshot, found: Map<string, Chan>) {
  for (const r of s.roles) {
    if (r.permissions & P.Administrator) plan.warnings.push(`role "${r.name}" (${r.id}) has Administrator and can see everything`);
  }
  for (const [name, ch] of found) {
    for (const o of ch.overwrites) {
      if (o.type === 0 && o.id !== s.guildId && o.allow & P.ViewChannel) plan.warnings.push(`role overwrite ${o.id} on ${name} allows ViewChannel`);
    }
  }
  for (const name of TOP) {
    const ch = found.get(name);
    if (ch?.parent_id) plan.warnings.push(`${name} sits under category ${ch.parent_id}`);
  }
  for (const cat of CATEGORIES) {
    const parent = found.get(cat);
    if (!parent) continue;
    for (const c of s.channels.filter((x) => x.parent_id === parent.id)) {
      const synced = overwritesEqual(c.overwrites, parent.overwrites);
      plan.warnings.push(`channel #${c.name} (${c.id}) under ${cat}: overwrites ${synced ? "match" : "differ from"} the category${synced ? "" : " (not synced)"}`);
    }
  }
}

/** OR of @everyone and every role the bot holds. */
export function serverPerms(s: Snapshot, botRoleIds: string[]): bigint {
  return s.roles.filter((r) => r.id === s.guildId || botRoleIds.includes(r.id)).reduce((a, r) => a | r.permissions, 0n);
}

export function verify(s: Snapshot, botRoleIds: string[]): { failures: string[]; plan: Plan } {
  const plan = computePlan(s);
  const failures = [...plan.errors];
  const perms = serverPerms(s, botRoleIds);
  const bad = FORBIDDEN.filter((n) => perms & P[n]);
  if (bad.length) failures.push(`bot still has server-wide: ${bad.join(", ")}`);
  for (const step of plan.steps) failures.push(`drift: ${describe(step)}`);
  return { failures, plan };
}

export function describe(step: Step): string {
  if (step.kind === "slowmode") return `set slowmode on #${step.name} to ${step.value}s`;
  if (step.kind === "create") {
    const ows = step.overwrites.map((o) => `    ${o.id}: ${diffText(undefined, o)}`).join("\n");
    return `create ${step.type === 4 ? "category" : "channel"} ${step.name}${step.rate ? ` (slowmode ${step.rate}s)` : ""}\n${ows}`;
  }
  return `overwrite on ${step.name} for ${step.next.id} (${step.next.type ? "user" : "role"}): ${diffText(step.old, step.next)}`;
}

function diffText(old: Ow | undefined, next: Ow): string {
  const oa = old?.allow ?? 0n, od = old?.deny ?? 0n;
  const parts: [string, bigint][] = [
    ["allow +", next.allow & ~oa], ["allow -", oa & ~next.allow], ["deny +", next.deny & ~od], ["deny -", od & ~next.deny],
  ];
  return parts.filter(([, b]) => b).map(([l, b]) => `${l}${permNames(b)}`).join("; ") || "no change";
}

// ---- REST I/O ----

type RawOw = { id: string; type: number; allow: string; deny: string };
const toOw = (o: RawOw): Ow => ({ id: o.id, type: o.type === 1 ? 1 : 0, allow: BigInt(o.allow), deny: BigInt(o.deny) });
const fromOw = (o: Ow) => ({ id: o.id, type: o.type, allow: o.allow.toString(), deny: o.deny.toString() });

type RawChan = { id: string; name: string; type: number; parent_id?: string | null; rate_limit_per_user?: number; permission_overwrites?: RawOw[] };

async function readChannels(rest: REST, guild: string): Promise<Chan[]> {
  const raw = (await rest.get(Routes.guildChannels(guild))) as RawChan[];
  return raw.map((c) => ({
    id: c.id, name: c.name, type: c.type, parent_id: c.parent_id ?? null,
    rate_limit_per_user: c.rate_limit_per_user ?? 0, overwrites: (c.permission_overwrites ?? []).map(toOw),
  }));
}

async function readRoles(rest: REST, guild: string): Promise<Role[]> {
  const raw = (await rest.get(Routes.guildRoles(guild))) as { id: string; name: string; permissions: string }[];
  return raw.map((r) => ({ id: r.id, name: r.name, permissions: BigInt(r.permissions) }));
}

async function readSnapshot(rest: REST, args: Args, botId: string): Promise<Snapshot> {
  const [channels, roles] = await Promise.all([readChannels(rest, args.guild), readRoles(rest, args.guild)]);
  const people = [...new Set([args.owner!, ...args.collaborators])];
  return { guildId: args.guild, botId, people, channels, roles };
}

async function applyStep(rest: REST, guild: string, step: Step) {
  if (step.kind === "create") {
    const body = { name: step.name, type: step.type, permission_overwrites: step.overwrites.map(fromOw), ...(step.rate ? { rate_limit_per_user: step.rate } : {}) };
    await rest.post(Routes.guildChannels(guild), { body });
  } else if (step.kind === "overwrite") {
    const { id, ...body } = fromOw(step.next);
    await rest.put(Routes.channelPermission(step.channelId, id), { body });
  } else await rest.patch(Routes.channel(step.channelId), { body: { rate_limit_per_user: step.value } });
}

const show = (title: string, lines: string[]) => lines.length && console.log(`${title}\n${lines.map((l) => `  - ${l}`).join("\n")}`);

function printPlan(plan: Plan) {
  show("errors:", plan.errors);
  console.log(plan.steps.length ? `plan (${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"}):` : "plan: nothing to do");
  for (const st of plan.steps) console.log(`  - ${describe(st)}`);
  show("notes:", plan.notes);
  show("warnings:", plan.warnings);
}

const errText = (e: unknown) => (e instanceof DiscordAPIError ? `Discord API error ${e.code} (HTTP ${e.status}): ${e.message}` : e instanceof Error ? e.message : String(e));

async function botRoles(rest: REST, guild: string, botId: string): Promise<string[]> {
  const m = (await rest.get(Routes.guildMember(guild, botId))) as { roles: string[] };
  return m.roles;
}

async function runPlan(rest: REST, args: Args, botId: string): Promise<number> {
  const plan = computePlan(await readSnapshot(rest, args, botId));
  printPlan(plan);
  if (plan.errors.length) return 1;
  if (args.mode === "dry") return 0;
  for (const st of plan.steps) {
    await applyStep(rest, args.guild, st);
    console.log(`done: ${describe(st).split("\n")[0]}`);
  }
  console.log("re-reading...");
  const after = computePlan(await readSnapshot(rest, args, botId));
  printPlan(after);
  return after.steps.length || after.errors.length ? 1 : 0;
}

async function runVerify(rest: REST, args: Args, botId: string): Promise<number> {
  const snap = await readSnapshot(rest, args, botId);
  const { failures, plan } = verify(snap, await botRoles(rest, args.guild, botId));
  show("notes:", plan.notes);
  show("warnings:", plan.warnings);
  if (failures.length) {
    show("VERIFY FAILED:", failures);
    return 1;
  }
  console.log("verify ok: bot has no forbidden server-wide permissions and the layout matches");
  return 0;
}

async function runSelftest(rest: REST, args: Args): Promise<number> {
  const channels = await readChannels(rest, args.guild);
  const bugs = channels.find((c) => c.type === 4 && sameName(c.name, "BUGS"));
  if (!bugs) {
    console.log("selftest: BUGS category not found; run --apply first");
    return 1;
  }
  const name = `vibe-selftest-${Math.floor(Date.now() / 1000)}`;
  let id: string | undefined;
  let ok = true;
  try {
    const made = (await rest.post(Routes.guildChannels(args.guild), { body: { name, type: 0, parent_id: bugs.id } })) as RawChan;
    id = made.id;
    console.log(`created #${name} (${id})`);
    const again = (await rest.get(Routes.channel(id))) as RawChan;
    const synced = overwritesEqual((again.permission_overwrites ?? []).map(toOw), bugs.overwrites);
    console.log(`sync check: ${synced ? "pass" : "FAIL"} (overwrites ${synced ? "equal" : "differ from"} BUGS)`);
    ok &&= synced;
    try {
      const msg = (await rest.post(Routes.channelMessages(id), { body: { content: "selftest", allowed_mentions: { parse: [] } } })) as { id: string };
      await rest.put(Routes.channelPin(id, msg.id));
      console.log("pin check: pass");
    } catch (e) {
      console.log(`pin check: FAIL, ${errText(e)} (Discord may require the Pin Messages permission)`);
      ok = false;
    }
  } catch (e) {
    console.log(`selftest failed: ${errText(e)}`);
    ok = false;
  } finally {
    if (id) {
      try {
        await rest.delete(Routes.channel(id));
        console.log("delete check: pass");
      } catch (e) {
        console.error(`!!! COULD NOT DELETE selftest channel #${name} (${id}); remove it by hand. ${errText(e)}`);
        ok = false;
      }
    }
  }
  return ok ? 0 : 1;
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    console.error(`${parsed.error}\n${USAGE}`);
    return 2;
  }
  const { args } = parsed;
  let token: string;
  try {
    token = tokenFrom(readFileSync(join(homedir(), ".config", "vibe-discord.env"), "utf8"));
  } catch {
    console.error("DISCORD_TOKEN missing in ~/.config/vibe-discord.env");
    return 1;
  }
  const rest = new REST({ version: "10" }).setToken(token);
  try {
    const botId = ((await rest.get(Routes.user("@me"))) as { id: string }).id;
    if (args.mode === "selftest") return await runSelftest(rest, args);
    if (args.mode === "verify") return await runVerify(rest, args, botId);
    return await runPlan(rest, args, botId);
  } catch (e) {
    console.error(errText(e));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
