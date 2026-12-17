// Resource governor (proposal 78 O1): fake Sources + an injected clock, no real box readings.

import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import { notify } from "./inbox.js";
import { ClaudeSession } from "./claude.js";
import { tickContinuations } from "./limit.js";
import { tickSchedules } from "./schedule.js";
import {
  Governor, PRESSURE_REAP_MS, WAIT_NOTE_MS, _setGovernorForTest, governor as realGovernor, memoryReasons, parseCgroupPath,
  parsePsi, readReadings, reapOneIdle, thresholds, type Readings,
} from "./governor.js";
import type { Usage } from "./usage.js";
import type { Sources } from "./system.js";

const GIB = 1024 ** 3;

// A fake /proc: only the files given exist; anything else throws like a missing path.
function fakeSrc(files: Record<string, string>): Sources & { files: Record<string, string> } {
  return {
    files,
    read: (p) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return files[p];
    },
    list: () => [],
    statfs: () => null,
    run: async () => "",
    sleep: async () => {},
  };
}
const meminfo = (availGb: number, swapUsedPct = 0) =>
  `MemTotal: ${32 * 1024 * 1024} kB\nMemAvailable: ${Math.round(availGb * 1024 * 1024)} kB\nSwapTotal: ${1000 * 1024} kB\nSwapFree: ${Math.round(1000 * (100 - swapUsedPct) * 10.24)} kB\n`;
const psi = (v: number) => `some avg10=${v.toFixed(2)} avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n`;
const GOOD = () => ({ "/proc/meminfo": meminfo(10), "/proc/pressure/memory": psi(1), "/proc/pressure/cpu": psi(1) });

function box(files: Record<string, string> = GOOD(), env: NodeJS.ProcessEnv = {}) {
  const src = fakeSrc(files);
  const clock = { t: Date.parse("2026-12-16T12:00:00") };
  const db = openDb(":memory:");
  const plan: { usage: Usage | null } = { usage: null };
  const g = new Governor({ src, now: () => clock.t, env, usage: () => plan.usage });
  g.enable(db);
  return { src, clock, db, g, plan, advance: (ms: number) => void (clock.t += ms) };
}
const events = (db: ReturnType<typeof openDb>, kind: string) => db.prepare("SELECT * FROM events WHERE kind = ?").all(kind) as { detail: string }[];
const openInbox = (db: ReturnType<typeof openDb>, kind: string) => db.prepare("SELECT * FROM inbox WHERE kind = ? AND done_at IS NULL").all(kind) as any[];

// ---- readings + thresholds -------------------------------------------------------------------

test("parsers: PSI some avg10, cgroup v2 path, env thresholds with defaults", () => {
  assert.equal(parsePsi(psi(12.34)), 12.34);
  assert.equal(parsePsi("garbage"), null);
  assert.equal(parseCgroupPath("0::/user.slice/vibe-daemon.service\n"), "/user.slice/vibe-daemon.service");
  assert.equal(parseCgroupPath("12:memory:/old\n"), null);
  assert.deepEqual(thresholds({}), { minAvailGb: 4, maxSwapPct: 50, maxMemPsi: 20, heavySlots: 2, taskUsd: 5, maxPlanPct: 90, minSwapPagesS: 100 });
  const t = thresholds({ VIBE_GOV_MIN_AVAIL_GB: "8", VIBE_GOV_HEAVY_SLOTS: "3", VIBE_GOV_MAX_PLAN_PCT: "oops" });
  assert.equal(t.minAvailGb, 8);
  assert.equal(t.heavySlots, 3);
  assert.equal(t.maxPlanPct, 90, "a bad value falls back to the default");
});

test("each signal blocks admission on its own", () => {
  const cg = (cur: number, high: string) => ({
    "/proc/self/cgroup": "0::/vibe.service\n",
    "/sys/fs/cgroup/vibe.service/memory.current": String(cur),
    "/sys/fs/cgroup/vibe.service/memory.high": high,
  });
  const cases: [string, Record<string, string>, RegExp][] = [
    ["available memory", { ...GOOD(), "/proc/meminfo": meminfo(3.9) }, /available memory 3\.9 GB is under 4 GB/],
    ["memory PSI", { ...GOOD(), "/proc/pressure/memory": psi(20) }, /memory pressure 20/],
    ["daemon cgroup", { ...GOOD(), ...cg(9.1 * GIB, String(10 * GIB)) }, /daemon memory at 91% of its limit/],
  ];
  for (const [name, files, re] of cases) {
    const { g } = box(files);
    const a = g.admit("t");
    assert.equal(a.ok, false, name);
    assert.match((a as { reason: string }).reason, re, name);
  }
  assert.equal(box(GOOD()).g.admit("t").ok, true);
  assert.equal(box({ ...GOOD(), ...cg(5 * GIB, String(10 * GIB)) }).g.admit("t").ok, true, "cgroup at 50% is fine");
  assert.equal(box({ ...GOOD(), ...cg(5 * GIB, "max") }).g.admit("t").ok, true, "memory.high=max means no limit");
});

const vmstat = (pages: number) => `pgfault 1\npswpin ${Math.floor(pages / 2)}\npswpout ${pages - Math.floor(pages / 2)}\n`;

test("swap: full but idle does not block; full and moving does; the first sample never blocks", () => {
  const full = { ...GOOD(), "/proc/meminfo": meminfo(10, 80), "/proc/vmstat": vmstat(1000) };
  const { g, src, advance } = box(full);
  assert.equal(g.readings().swapPagesPerS, null, "no previous sample");
  assert.equal(g.admit("t").ok, true, "first sample does not block");
  src.files["/proc/vmstat"] = vmstat(1000); // nothing moved over the next 10 s
  advance(10_000);
  assert.equal(g.readings().swapPagesPerS, 0);
  assert.equal(g.admit("t").ok, true, "swap 80% used but idle");
  src.files["/proc/vmstat"] = vmstat(1000 + 5000); // 500 pages/s over 10 s
  advance(10_000);
  const a = g.admit("t");
  assert.equal(a.ok, false);
  assert.match((a as { reason: string }).reason, /swap 80% used \(limit 50%\) and moving 500 pages\/s \(limit 100\)/);
  src.files["/proc/vmstat"] = vmstat(1000 + 5000 + 100); // calms down: 10 pages/s
  advance(10_000);
  assert.equal(g.admit("t").ok, true);
});

test("swap: activity alone (swap under the limit) or no /proc/vmstat never blocks; VIBE_GOV_MIN_SWAP_PAGES_S is honoured", () => {
  const busy = box({ ...GOOD(), "/proc/meminfo": meminfo(10, 10), "/proc/vmstat": vmstat(0) });
  busy.g.readings();
  busy.src.files["/proc/vmstat"] = vmstat(100_000);
  busy.advance(10_000);
  assert.equal(busy.g.admit("t").ok, true, "swap only 10% used");
  const noVm = box({ ...GOOD(), "/proc/meminfo": meminfo(10, 90) });
  noVm.g.readings();
  noVm.advance(10_000);
  assert.equal(noVm.g.admit("t").ok, true, "no vmstat: unknown never blocks");
  const t = box({ ...GOOD(), "/proc/meminfo": meminfo(10, 90), "/proc/vmstat": vmstat(0) }, { VIBE_GOV_MIN_SWAP_PAGES_S: "5" });
  t.g.readings();
  t.src.files["/proc/vmstat"] = vmstat(100); // 10 pages/s
  t.advance(10_000);
  assert.equal(t.g.admit("t").ok, false);
});

test("missing files never block", () => {
  const { g } = box({});
  const r = g.readings();
  assert.deepEqual(r, { memTotal: null, memAvailable: null, swapUsedPct: null, memPsi: null, cpuPsi: null, cgroup: null, swapPages: null, swapPagesPerS: null });
  assert.equal(g.admit("t").ok, true);
  const half = readReadings(fakeSrc({ "/proc/meminfo": meminfo(10) })); // meminfo but no PSI / cgroup
  assert.equal(memoryReasons(half, thresholds({})).length, 0);
});

test("readings are cached for ~2 s", () => {
  const { g, src, advance } = box();
  assert.equal(g.admit("t").ok, true);
  src.files["/proc/meminfo"] = meminfo(1);
  assert.equal(g.admit("t").ok, true, "still the cached reading");
  advance(2100);
  assert.equal(g.admit("t").ok, false);
});

// ---- queue --------------------------------------------------------------------------------------

test("queue is FIFO, starts one per tick when headroom returns, and admit waits behind it", () => {
  const { g, src, db, advance } = box({ ...GOOD(), "/proc/meminfo": meminfo(1) });
  const order: string[] = [];
  for (const k of ["a", "b", "c"]) assert.equal(g.whenAdmitted(k, { id: k }, () => order.push(k)), "queued");
  g.tick();
  assert.deepEqual(order, [], "no headroom: nothing starts");
  assert.deepEqual(g.view().queue.map((q) => q.kind), ["a", "b", "c"]);
  assert.equal((g.admit("late") as { reason: string }).reason.includes("behind"), true);

  src.files["/proc/meminfo"] = meminfo(10);
  advance(2100); // past the reading cache
  g.tick();
  assert.deepEqual(order, ["a"], "one per tick");
  assert.equal(g.admit("late").ok, false, "still queued work ahead");
  g.tick();
  g.tick();
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.equal(g.admit("late").ok, true);
  assert.equal(events(db, "governor.start_queued").length, 3);
});

test("a started-now item skips the queue when there is headroom", () => {
  const { g } = box();
  let ran = 0;
  assert.equal(g.whenAdmitted("x", {}, () => void ran++), "started");
  assert.equal(ran, 1);
});

test("an item waiting past 5 min raises a feed-only headroom_wait row, resolved once the queue drains", () => {
  const { g, src, db, advance } = box({ ...GOOD(), "/proc/meminfo": meminfo(1) });
  g.whenAdmitted("x", {}, () => {});
  advance(WAIT_NOTE_MS - 1000);
  g.tick();
  assert.equal(openInbox(db, "headroom_wait").length, 0);
  advance(2000);
  g.tick();
  g.tick(); // not stacked
  const rows = openInbox(db, "headroom_wait");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
  src.files["/proc/meminfo"] = meminfo(10);
  advance(3000);
  g.tick();
  assert.equal(openInbox(db, "headroom_wait").length, 0);
});

// ---- heavy slots --------------------------------------------------------------------------------

test("heavy slots: never more than N at once, FIFO, and released on error", async () => {
  const { g } = box(GOOD(), { VIBE_GOV_HEAVY_SLOTS: "2" });
  let running = 0;
  let peak = 0;
  const gates: (() => void)[] = [];
  const job = (fail = false) => () =>
    new Promise<string>((res, rej) => {
      running++;
      peak = Math.max(peak, running);
      gates.push(() => {
        running--;
        fail ? rej(new Error("boom")) : res("ok");
      });
    });
  const tick = () => new Promise((r) => setImmediate(r));
  const p1 = g.heavy(job());
  const p2 = g.heavy(job(true));
  const p3 = g.heavy(job());
  const p4 = g.heavy(job());
  await tick();
  assert.equal(running, 2);
  assert.deepEqual(g.view().heavy, { used: 2, total: 2, waiting: 2 });
  gates.shift()!(); // job 1 ok
  await tick();
  assert.equal(running, 2);
  gates.shift()!(); // job 2 fails: its slot must still free
  await assert.rejects(p2, /boom/);
  await tick();
  assert.equal(running, 2, "job 4 took the slot the failed job released");
  while (gates.length) {
    gates.shift()!();
    await tick();
  }
  assert.deepEqual(await Promise.all([p1, p3, p4]), ["ok", "ok", "ok"]);
  assert.equal(peak, 2);
  assert.deepEqual(g.view().heavy, { used: 0, total: 2, waiting: 0 });
});

test("a heavy job also waits for box headroom", async () => {
  const { g, src, advance } = box({ ...GOOD(), "/proc/meminfo": meminfo(1) });
  let ran = false;
  const p = g.heavy(async () => void (ran = true));
  await new Promise((r) => setImmediate(r));
  g.tick();
  assert.equal(ran, false);
  src.files["/proc/meminfo"] = meminfo(10);
  advance(2100); // past the reading cache
  g.tick();
  await p;
  assert.equal(ran, true);
});

// ---- pressure -> reap idle ------------------------------------------------------------------------

test("sustained pressure reaps idle sessions only, never one mid-turn", () => {
  const { g, src, db, advance } = box({ ...GOOD(), "/proc/meminfo": meminfo(1) });
  const stopped: string[] = [];
  const mk = (id: string, reapable: boolean) => ({ isReapable: (ms: number) => reapable && ms >= 0, stop: () => void stopped.push(id) });
  const registry = new Map([
    ["busy", mk("busy", false)],
    ["idle", mk("idle", true)],
    ["idle2", mk("idle2", true)],
  ]);
  g.enable(db, () => reapOneIdle(registry, db));
  g.tick();
  advance(PRESSURE_REAP_MS - 1000);
  g.tick();
  assert.deepEqual(stopped, [], "not yet 60 s");
  advance(2000);
  g.tick();
  assert.deepEqual(stopped, ["idle"], "one per tick");
  assert.ok(registry.has("busy") && !registry.has("idle"));
  assert.equal(events(db, "governor.reap").length, 1);
  src.files["/proc/meminfo"] = meminfo(10);
  advance(3000);
  g.tick();
  advance(PRESSURE_REAP_MS + 1000);
  g.tick();
  assert.deepEqual(stopped, ["idle"], "headroom is back: nothing else is reaped");
});

// ---- budgets ---------------------------------------------------------------------------------------

function seedTask(db: ReturnType<typeof openDb>, cost: number, state = "running") {
  const ts = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO projects (id, path, name, type) VALUES ('p','/home/user/p','p','unknown')").run();
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, total_cost_usd) VALUES ('s1','p','claude','live',?,?)").run(ts, cost);
  db.prepare("INSERT INTO tasks (id, project_id, title, body, scope, deps, state, session_id, created_at, updated_at) VALUES ('t1','p','job','','[]','[]',?,'s1',?,?)").run(state, ts, ts);
}

// A usage meter reading: 5-hour session and all-models weekly, each with a reset time after `now`.
const meter = (now: number, five: number | null, weekly: number | null): Usage => ({
  session: five === null ? null : { label: "Session", pct: five, resetsAt: new Date(now + 2 * 3_600_000).toISOString() },
  weekly: weekly === null ? [] : [{ label: "All models", pct: weekly, resetsAt: new Date(now + 3 * 86_400_000).toISOString() }],
});

test("plan gate: blocks at >= 90% on the 5-hour window, with a reason that names the reset", () => {
  const { g, plan, clock } = box();
  plan.usage = meter(clock.t, 89, 10);
  assert.equal(g.admit("t").ok, true);
  plan.usage = meter(clock.t, 93, 10);
  const a = g.admit("t");
  assert.equal(a.ok, false);
  assert.match((a as { reason: string }).reason, /^plan 5-hour window 93% \(resets \d\d:\d\d UTC\)$/);
  assert.equal(g.view().plan.paused, true);
  assert.equal(g.view().plan.fiveHourPct, 93);
});

test("plan gate: blocks on the weekly window; both windows are listed", () => {
  const { g, plan, clock } = box();
  plan.usage = meter(clock.t, 10, 91);
  const a = g.admit("t");
  assert.match((a as { reason: string }).reason, /^plan weekly window 91% \(resets (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d UTC\)$/);
  plan.usage = meter(clock.t, 95, 96);
  assert.equal(g.headroom().reasons.length, 2);
});

test("plan gate: unknown usage never blocks; a window past its reset is stale and does not block", () => {
  const { g, plan, clock, advance } = box();
  plan.usage = null;
  assert.equal(g.admit("t").ok, true, "no reading");
  plan.usage = meter(clock.t, null, null);
  assert.equal(g.admit("t").ok, true, "empty reading");
  plan.usage = meter(clock.t, 99, null);
  assert.equal(g.admit("t").ok, false);
  advance(3 * 3_600_000); // the 5-hour window reset 1 h ago; the cached reading has not been refreshed
  assert.equal(g.admit("t").ok, true);
  assert.equal(g.view().plan.fiveHourPct, null);
});

test("plan gate: a queued start resumes when the window resets (percent drops)", () => {
  const { g, plan, clock, advance } = box();
  plan.usage = meter(clock.t, 95, 10);
  let ran = 0;
  assert.equal(g.whenAdmitted("x", {}, () => void ran++), "queued");
  advance(1000);
  g.tick();
  assert.equal(ran, 0);
  plan.usage = meter(clock.t, 4, 10);
  advance(11_000);
  g.tick();
  assert.equal(ran, 1);
});

test("plan gate blocks schedules and the continuer but the owner's own start still warns, not blocks", () => {
  const { g, db, clock, plan } = box();
  plan.usage = meter(clock.t, 97, null);
  // continuer
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p','/home/user/p','p','unknown')").run();
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, continue_after_limit, continue_at) VALUES ('c1','p','claude','live','2026-01-01T00:00:00Z',1,'2000-01-01T00:00:00Z')").run();
  const sent: string[] = [];
  tickContinuations(db, {
    now: () => new Date(clock.t), send: (r) => void sent.push(r.id as string), busy: () => false, external: () => false, push: () => {},
    admit: () => g.admit("continue"),
  });
  assert.deepEqual(sent, []);
  assert.notEqual((db.prepare("SELECT continue_at FROM sessions WHERE id='c1'").get() as any).continue_at, null, "kept for the next tick");
  // schedule
  db.prepare("INSERT INTO schedules (id, project_id, title, prompt, mode, kind, time, enabled, next_run_at, created_at) VALUES ('sc','p','t','do it','ask','daily','09:00',1,?,?)").run(new Date(clock.t - 1000).toISOString(), new Date(clock.t).toISOString());
  const started: unknown[] = [];
  tickSchedules(db, { now: () => new Date(clock.t), start: (r) => void started.push(r), busy: () => false, admit: () => g.admit("schedule") });
  assert.equal(started.length, 0);
  const sc = db.prepare("SELECT last_status, next_run_at FROM schedules WHERE id='sc'").get() as any;
  assert.match(sc.last_status, /^waiting: plan 5-hour window 97%/);
  assert.notEqual(sc.next_run_at, null, "not advanced: retried next tick");
  // owner start: warned (audited), never refused
  const w = g.warnIfLow("dev1", "session.create:claude");
  assert.equal(w?.ok, false);
  assert.equal(events(db, "governor.low_headroom").length, 1);
  g.warnIfLow("dev1", "again");
  assert.equal(events(db, "governor.low_headroom").length, 1, "audit throttled");
});

test("the old budget-day Inbox item is closed when the governor starts", () => {
  const db = openDb(":memory:");
  notify(db, { kind: "budget_paused", projectId: null, target: { kind: "system", id: "budget-day" } });
  assert.equal(openInbox(db, "budget_paused").length, 1);
  new Governor({ src: fakeSrc(GOOD()), usage: () => null }).enable(db);
  assert.equal(openInbox(db, "budget_paused").length, 0);
});

test("task cap holds automatic input, the owner's input passes, a raise replays and resolves the Inbox item", () => {
  const { g, db } = box();
  seedTask(db, 5.2); // default cap $5
  const replayed: string[] = [];
  assert.equal(g.holdTurn("s1", () => replayed.push("one")), true);
  assert.equal(g.holdTurn("s1", () => replayed.push("two")), true);
  assert.equal(g.hasHeld("s1"), true);
  assert.equal(g.holdTurn("other", () => {}), false, "a session with no task is never held");
  const rows = openInbox(db, "budget_paused");
  assert.equal(rows.length, 1, "one item per task");
  assert.equal(rows[0].target_kind, "task");
  assert.equal(g.view().spend.pausedTasks[0].taskId, "t1");

  assert.equal(g.raise({ taskId: "t1", usd: 5 }, "d").ok, false, "must be above the current cap");
  const r = g.raise({ taskId: "t1", usd: 8 }, "dev1");
  assert.deepEqual(r, { ok: true, scope: "task", capUsd: 8, spentUsd: 5.2, paused: false });
  assert.deepEqual(replayed, ["one", "two"], "held input resumed in order");
  assert.equal(g.hasHeld("s1"), false);
  assert.equal(openInbox(db, "budget_paused").length, 0);
  assert.equal((db.prepare("SELECT budget_usd FROM tasks WHERE id='t1'").get() as any).budget_usd, 8);
  assert.equal(events(db, "governor.budget_raise")[0].detail, "task:t1:8");
});

test("a raise below what is already spent leaves the task paused", () => {
  const { g, db } = box();
  seedTask(db, 9);
  g.holdTurn("s1", () => {});
  const r = g.raise({ taskId: "t1", usd: 6 }, "d");
  assert.equal(r.ok && r.paused, true);
  assert.equal(g.hasHeld("s1"), true);
  assert.equal(openInbox(db, "budget_paused").length, 1);
});

test("afterTurn raises the item when a turn crosses the cap and never throws", () => {
  const { g, db } = box();
  seedTask(db, 4);
  g.afterTurn("s1");
  assert.equal(openInbox(db, "budget_paused").length, 0);
  db.prepare("UPDATE sessions SET total_cost_usd = 5.5 WHERE id='s1'").run();
  g.afterTurn("s1");
  g.afterTurn("s1");
  assert.equal(openInbox(db, "budget_paused").length, 1);
  assert.doesNotThrow(() => g.afterTurn("nope"));
});

test("a ClaudeSession holds automatic input for a capped task; the owner's input goes through; a raise replays", () => {
  const { g, db } = box();
  seedTask(db, 6);
  _setGovernorForTest(g);
  try {
    const s = new ClaudeSession(db, "s1", "/tmp", (() => (async function* () {})()) as any);
    const userRows = () => (db.prepare("SELECT content FROM messages WHERE session_id='s1' AND role='user' ORDER BY rowid").all() as any[]).map((r) => r.content);
    s.pushUser("auto note");
    assert.deepEqual(userRows(), [], "held");
    assert.equal(s.isReapable(0), false, "held input keeps the session alive");
    s.pushUser("owner says", [], { send() {}, on() {} } as any);
    assert.deepEqual(userRows(), ["owner says"]);
    g.raise({ taskId: "t1", usd: 20 }, "d");
    assert.deepEqual(userRows(), ["owner says", "auto note"]);
  } finally {
    _setGovernorForTest(realGovernor);
  }
});

// ---- routes ------------------------------------------------------------------------------------------

async function appWith(g: Governor, db = openDb(":memory:")) {
  g.enable(db);
  const app = await buildApp(db, { hasSession: async () => true, createSession: async () => {}, killSession: async () => {} } as any, new Map());
  const { token } = (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })).json();
  return { app, db, auth: { authorization: `Bearer ${token}` } };
}

test("GET /governor and POST /governor/budget are bearer-gated; a raise is audited and resolves the item", async () => {
  const { g, db } = box();
  seedTask(db, 6);
  g.holdTurn("s1", () => {});
  _setGovernorForTest(g);
  try {
    const { auth, app } = await appWith(g, db);
    assert.equal((await app.inject({ method: "GET", url: "/governor" })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/governor/budget", payload: { scope: "task", taskId: "t1", usd: 9 } })).statusCode, 401);
    assert.equal(openInbox(db, "budget_paused").length, 1, "an unauthenticated call changed nothing");

    const view = (await app.inject({ method: "GET", url: "/governor", headers: auth })).json();
    assert.equal(view.enabled, true);
    assert.equal(view.headroom.ok, true);
    assert.deepEqual(view.heavy, { used: 0, total: 2, waiting: 0 });
    assert.equal(view.thresholds.minAvailGb, 4);
    assert.equal(view.spend.pausedTasks.length, 1);
    assert.equal(view.readings.memAvailable, 10 * GIB);
    assert.equal(JSON.stringify(view).includes("prompt"), false);

    const bad = (b: unknown) => app.inject({ method: "POST", url: "/governor/budget", headers: auth, payload: b as object });
    assert.equal((await bad({ scope: "x", usd: 5 })).statusCode, 400);
    assert.equal((await bad({ scope: "task", taskId: "t1", usd: "5" })).statusCode, 400);
    assert.equal((await bad({ scope: "task", usd: 9 })).statusCode, 400);
    assert.equal((await bad({ scope: "task", taskId: "nope", usd: 9 })).statusCode, 404);
    const day = await bad({ scope: "day", usd: 100 });
    assert.equal(day.statusCode, 400);
    assert.match(day.json().error, /replaced by the plan's own limits/);

    const ok = await bad({ scope: "task", taskId: "t1", usd: 9 });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(openInbox(db, "budget_paused").length, 0);
    const ev = events(db, "governor.budget_raise");
    assert.equal(ev.length, 1);
    assert.equal((db.prepare("SELECT device_id FROM events WHERE kind='governor.budget_raise'").get() as any).device_id !== null, true, "audited with the device");
  } finally {
    _setGovernorForTest(realGovernor);
  }
});

test("POST /tasks/:id/dispatch is refused with 503 + reason when there is no headroom", async () => {
  const { g } = box({ ...GOOD(), "/proc/meminfo": meminfo(1) });
  _setGovernorForTest(g);
  try {
    const { app, db, auth } = await appWith(g);
    db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p1', '/nonexistent/vibe-gov', 'p', 'unknown')").run();
    const ts = new Date().toISOString();
    db.prepare("INSERT INTO tasks (id, project_id, title, body, scope, deps, state, created_at, updated_at) VALUES ('t1','p1','job','','[]','[]','ready',?,?)").run(ts, ts);
    const r = await app.inject({ method: "POST", url: "/tasks/t1/dispatch", headers: auth });
    assert.equal(r.statusCode, 503);
    assert.match(r.json().error, /no headroom/);
    assert.equal(r.headers["retry-after"], "30");
    assert.equal((db.prepare("SELECT state FROM tasks WHERE id='t1'").get() as any).state, "ready", "nothing was reserved");
  } finally {
    _setGovernorForTest(realGovernor);
  }
});

test("inactive governor (tests, tools) never gates", () => {
  const g = new Governor({ src: fakeSrc({ "/proc/meminfo": meminfo(0.1) }) });
  assert.equal(g.admit("t").ok, true);
  assert.equal(g.holdTurn("s", () => {}), false);
  assert.equal(g.whenAdmitted("t", {}, () => {}), "started");
});

test("memoryReasons ignores nulls individually", () => {
  const r: Readings = { memTotal: null, memAvailable: 1 * GIB, swapUsedPct: null, swapPages: null, swapPagesPerS: null, memPsi: null, cpuPsi: 99, cgroup: null };
  assert.equal(memoryReasons(r, thresholds({})).length, 1, "only the memory reading speaks; CPU PSI is reported, not gating");
});
