// Drain mode (proposal 82): owner-only routes, refused automatic starts, one framed turn per busy
// session, derived per-session state. Fake engine sessions; no SDK, no network.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import { governor } from "./governor.js";
import { kick } from "./merge-queue.js";
import { DRAIN_REASON, DRAIN_TURN, isDraining } from "./drain.js";

class Fake {
  turns: string[] = [];
  isBusy = false;
  prompts = 0;
  fail = false;
  busy() { return this.isBusy; }
  pending() { return { permissions: this.prompts ? [{}] : [], dialogs: [] }; }
  pushUser(t: string) {
    if (this.fail) throw new Error("boom");
    this.turns.push(t);
    this.isBusy = true;
  }
}

async function setup() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p','/home/user/x','x','unknown')").run();
  const add = (id: string, kind = "claude") =>
    db.prepare("INSERT INTO sessions (id, project_id, kind, title, status, created_at) VALUES (?,?,?,?,'live','2026-01-01T00:00:00Z')").run(id, "p", kind, `t-${id}`);
  const registry = new Map<string, Fake>();
  const app = await buildApp(db, undefined, registry as any);
  const code = createPairingCode(db);
  const headers = { authorization: `Bearer ${(await app.inject({ method: "POST", url: "/pair", payload: { code, device_name: "t" } })).json().token}` };
  const call = (method: "GET" | "POST" | "DELETE", payload?: unknown) => app.inject({ method, url: "/drain", headers, payload: payload as any });
  const state = async (id: string) => (await call("GET")).json().sessions.find((s: any) => s.id === id)?.state;
  return { db, app, registry, add, call, state };
}

test.afterEach(async () => {
  // module state is global: leave no drain behind for the next test
  const t = await setup();
  await t.call("DELETE");
});

test("auth is required on all three routes; no peer tool or worker path imports drain", async () => {
  const { app } = await setup();
  for (const method of ["GET", "POST", "DELETE"] as const) assert.equal((await app.inject({ method, url: "/drain" })).statusCode, 401);
  assert.equal(isDraining(), false);
  for (const f of ["peer-tools.ts", "runs.ts", "verify.ts", "discord-socket.ts", "worker-env.ts"]) {
    assert.ok(!readFileSync(new URL(`./${f}`, import.meta.url), "utf8").includes("drain.js"), f);
  }
});

test("busy session gets exactly one framed turn, idle none; POST twice sends no second turn", async () => {
  const { registry, add, call, db } = await setup();
  add("busy"); add("idle"); add("pty", "terminal");
  const busy = new Fake(); busy.isBusy = true;
  const idle = new Fake();
  registry.set("busy", busy); registry.set("idle", idle);
  const r = await call("POST", { timeoutSec: 10 });
  assert.equal(r.json().active, true);
  assert.deepEqual(busy.turns, [DRAIN_TURN]);
  assert.match(DRAIN_TURN, /not typed by the user/);
  assert.deepEqual(idle.turns, []);
  await call("POST");
  assert.equal(busy.turns.length, 1);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind='drain.start'").get());
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='drain.start'").get() as { n: number }).n, 1);
});

test("timeout is clamped to 60..3600 seconds", async () => {
  const { call } = await setup();
  const r = (await call("POST", { timeoutSec: 1 })).json();
  assert.equal(Date.parse(r.deadline) - Date.parse(r.startedAt), 60_000);
  await call("DELETE");
  const r2 = (await call("POST", { timeoutSec: 999999 })).json();
  assert.equal(Date.parse(r2.deadline) - Date.parse(r2.startedAt), 3600_000);
  await call("DELETE");
  const r3 = (await call("POST", {})).json();
  assert.equal(Date.parse(r3.deadline) - Date.parse(r3.startedAt), 600_000);
});

test("states: busy -> safe -> ready; busy again; waiting_owner; PTY listed but not blocking", async () => {
  const { registry, add, call, state } = await setup();
  add("a"); add("pty", "terminal");
  const a = new Fake(); a.isBusy = true;
  registry.set("a", a);
  const g = (await call("POST")).json();
  assert.equal(g.ready, false);
  assert.equal(await state("a"), "busy");
  assert.equal(await state("pty"), "terminal");
  a.isBusy = false;
  assert.equal(await state("a"), "safe");
  assert.equal((await call("GET")).json().ready, true); // terminal does not block
  a.isBusy = true;
  assert.equal(await state("a"), "busy");
  assert.equal((await call("GET")).json().ready, false);
  a.prompts = 1;
  assert.equal(await state("a"), "waiting_owner");
});

test("deadline: unsafe sessions become timed_out and the drain is ready", async () => {
  let now = 1_000_000;
  const { registerDrainRoutes } = await import("./drain.js");
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p','/home/user/x','x','unknown')").run();
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at) VALUES ('a','p','claude','live','2026-01-01T00:00:00Z')").run();
  const Fastify = (await import("fastify")).default;
  const app = Fastify();
  const reg = new Map<string, Fake>([["a", Object.assign(new Fake(), { isBusy: true })]]);
  registerDrainRoutes(app, db, reg as any, () => now);
  await app.inject({ method: "POST", url: "/drain", payload: { timeoutSec: 60 } });
  let v = (await app.inject({ method: "GET", url: "/drain" })).json();
  assert.deepEqual([v.ready, v.sessions[0].state], [false, "busy"]);
  now += 61_000;
  v = (await app.inject({ method: "GET", url: "/drain" })).json();
  assert.deepEqual([v.ready, v.sessions[0].state], [true, "timed_out"]);
  await app.inject({ method: "DELETE", url: "/drain" });
});

test("a session deleted mid-drain drops out of the list", async () => {
  const { registry, add, call, db } = await setup();
  add("a");
  const a = new Fake(); a.isBusy = true;
  registry.set("a", a);
  await call("POST");
  db.prepare("DELETE FROM sessions WHERE id='a'").run();
  const v = (await call("GET")).json();
  assert.deepEqual(v.sessions, []);
  assert.equal(v.ready, true);
});

test("a turn-send failure for one session does not stop the others", async () => {
  const { registry, add, call } = await setup();
  add("bad"); add("good");
  const bad = new Fake(); bad.isBusy = true; bad.fail = true;
  const good = new Fake(); good.isBusy = true;
  registry.set("bad", bad); registry.set("good", good);
  await call("POST");
  assert.deepEqual(good.turns, [DRAIN_TURN]);
});

test("automatic kinds are refused while draining and admitted after cancel; dispatch is not an automatic kind", async () => {
  const { call } = await setup();
  const kinds = ["run_step", "schedule", "continue"];
  for (const k of kinds) assert.equal(governor.admit(k).ok, true);
  await call("POST");
  for (const k of kinds) assert.deepEqual(governor.admit(k), { ok: false, reason: DRAIN_REASON });
  assert.equal(governor.admit("task_dispatch").ok, true); // owner action: allowed, the route adds a warning
  await call("DELETE");
  assert.equal(isDraining(), false);
  for (const k of kinds) assert.equal(governor.admit(k).ok, true);
});

test("merge queue: a queued item stays queued while draining and proceeds after cancel", async () => {
  const { db, registry, call } = await setup();
  db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, created_at, updated_at) VALUES ('11111111-1111-4111-8111-111111111111','p','t','gone','main','queued','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
  const st = () => (db.prepare("SELECT state FROM merge_queue").get() as { state: string }).state;
  await call("POST");
  kick({ db, registry: registry as any }, "p");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(st(), "queued");
  await call("DELETE");
  const t0 = Date.now();
  while (st() === "queued" && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
  assert.notEqual(st(), "queued"); // picked up (it bounces: its session is gone)
});
