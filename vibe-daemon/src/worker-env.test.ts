// Parallel execution environment (proposal 78, O1b): port blocks, worker_db clones (fake pg client),
// project settings, heavy-command slots, per-task spend, throughput metrics. No real database.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, type DB } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import { ClaudeSession } from "./claude.js";
import { sessionEnv } from "./gateway.js";
import { Governor, _setGovernorForTest, governor as realGovernor, metrics, taskSpend } from "./governor.js";
import { HeavyHolds } from "./heavy-hook.js";
import { bindSession, reserveTask, insertTask } from "./tasks.js";
import {
  allocatePorts, envNameError, heavyRegexes, isHeavyCommand, releasePorts, swapDatabase, validateHeavyPatterns, validateWorkerDb,
  validateWorkerPorts, workerEnv, DEFAULT_HEAVY_PATTERNS,
} from "./worker-env.js";
import { _setPgConnectForTest, cloneName, createClone, dropClone, sweepOrphans, type PgClient } from "./worker-db.js";
import type { Sources } from "./system.js";

const ROOT = mkdtempSync(join(tmpdir(), "vibe-o1b-"));
process.env.VIBE_PROJECT_ROOTS = ROOT;
const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, stdio: "pipe" }).toString();

function seed(): DB {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", "/tmp", "p", "unknown");
  return db;
}
const addSession = (db: DB, id: string, worktree = true, extra: Record<string, unknown> = {}) =>
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, worktree_path, task_id, total_cost_usd) VALUES (?,?,?,?,?,?,?,?)").run(
    id, "p1", "claude", "live", new Date().toISOString(), worktree ? `/tmp/wt/${id}` : null, extra.task_id ?? null, extra.cost ?? 0,
  );
const setWorkerDb = (db: DB, cfg: unknown = CFG) =>
  db.prepare("INSERT INTO project_settings (project_id, worker_db, updated_at) VALUES ('p1', ?, ?) ON CONFLICT(project_id) DO UPDATE SET worker_db = excluded.worker_db").run(JSON.stringify(cfg), "now");
const CFG = { template: "tmpl_db", admin_url_env: "VIBE_PG_ADMIN_URL_X", vars: { DATABASE_URL: "VIBE_PG_URL_X", DATABASE_POOL_URL: "VIBE_PG_POOL_URL_X" } };
const ENV = {
  VIBE_PG_ADMIN_URL_X: "postgres://admin:s3cret@127.0.0.1:5432/postgres",
  VIBE_PG_URL_X: "postgres://app:pw1@127.0.0.1:5432/template_name",
  VIBE_PG_POOL_URL_X: "postgres://app:pw1@127.0.0.1:6432/template_name?sslmode=disable",
};

function fakePg(opts: { failCreate?: string; failConnect?: boolean } = {}) {
  const sql: string[] = [];
  const urls: string[] = [];
  const connect = async (url: string): Promise<PgClient> => {
    urls.push(url);
    if (opts.failConnect) throw new Error(`connect ECONNREFUSED ${url}`);
    return {
      query: async (s: string) => {
        sql.push(s);
        if (opts.failCreate && s.startsWith("CREATE")) throw new Error(opts.failCreate);
      },
      end: async () => {},
    };
  };
  return { sql, urls, connect };
}

// ---- ports ----------------------------------------------------------------------------------

test("port blocks: no two live workers share one; a freed block is reused", () => {
  const db = seed();
  for (const id of ["s_a", "s_b", "s_c"]) addSession(db, id);
  const env = { VIBE_WORKER_PORT_BASE: "20000", VIBE_WORKER_PORT_BLOCK: "10" };
  const a = allocatePorts(db, "s_a", env)!;
  const b = allocatePorts(db, "s_b", env)!;
  const c = allocatePorts(db, "s_c", env)!;
  assert.deepEqual([a.base, b.base, c.base], [20000, 20010, 20020]);
  assert.deepEqual(allocatePorts(db, "s_a", env), a, "idempotent per session");
  releasePorts(db, "s_b");
  addSession(db, "s_d");
  assert.equal(allocatePorts(db, "s_d", env)!.base, 20010, "reuses the freed block");
  // deleting the session row frees its block too (ON DELETE CASCADE)
  db.prepare("DELETE FROM sessions WHERE id = 's_c'").run();
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM worker_ports").get() as any).n, 2);
  // a changed block size never overlaps what is already out
  addSession(db, "s_e");
  const e = allocatePorts(db, "s_e", { VIBE_WORKER_PORT_BASE: "20000", VIBE_WORKER_PORT_BLOCK: "25" })!;
  assert.ok(e.base >= 20020, String(e.base)); // clear of the two live 10-port blocks at 20000-20019
  const top = { VIBE_WORKER_PORT_BASE: "60000", VIBE_WORKER_PORT_BLOCK: "1000" };
  for (let i = 1; i <= 5; i++) {
    addSession(db, `s_top${i}`);
    assert.equal(allocatePorts(db, `s_top${i}`, top)!.base, 59000 + i * 1000);
  }
  addSession(db, "s_top6");
  assert.equal(allocatePorts(db, "s_top6", top), null, "port space exhausted (a block never runs past 65535)");
});

test("workerEnv: only worktree sessions; VIBE_PORT_BASE plus the mapped vars", () => {
  const db = seed();
  addSession(db, "s_w");
  addSession(db, "s_plain", false);
  assert.deepEqual(workerEnv(db, "s_plain", ENV), {});
  assert.deepEqual(workerEnv(db, "nope", ENV), {});
  db.prepare("INSERT INTO project_settings (project_id, worker_ports, updated_at) VALUES ('p1', ?, 'now')").run(JSON.stringify({ PORT: 0, WEB_PORT: 1 }));
  const e = workerEnv(db, "s_w", ENV);
  const base = Number(e.VIBE_PORT_BASE);
  assert.ok(base >= 1024);
  assert.equal(e.PORT, String(base));
  assert.equal(e.WEB_PORT, String(base + 1));
});

test("env names: pattern + deny list; sessionEnv drops what validation would have refused", () => {
  for (const ok of ["PORT", "WEB_PORT", "DATABASE_URL", "A"]) assert.equal(envNameError(ok), null, ok);
  for (const bad of ["port", "1PORT", "", "A-B", "A".repeat(65), "PATH", "HOME", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "VIBE_PORT_BASE", "GIT_SSH_COMMAND", 5, null]) {
    assert.notEqual(envNameError(bad), null, String(bad));
  }
  const env = sessionEnv({ PORT: "1", PATH: "/evil", LD_PRELOAD: "x", ANTHROPIC_BASE_URL: "http://evil", CLAUDE_CODE_HARBOR_KITE: "1", VIBE_PORT_BASE: "20000" });
  assert.equal(env.PORT, "1");
  assert.equal(env.PATH, process.env.PATH);
  assert.equal(env.LD_PRELOAD, process.env.LD_PRELOAD);
  assert.notEqual(env.ANTHROPIC_BASE_URL, "http://evil");
  assert.equal(env.CLAUDE_CODE_HARBOR_KITE, "0");
  assert.equal(env.VIBE_PORT_BASE, "20000");
});

test("worker_ports and worker_db validation", () => {
  assert.equal(validateWorkerPorts({ PORT: 0, WEB_PORT: 9 }, 10).ok, true);
  for (const bad of [{ PORT: 10 }, { PORT: -1 }, { PORT: 1.5 }, { PORT: "1" }, { PATH: 0 }, { VIBE_X: 0 }, [], "x", null, Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`P${i}`, 0]))]) {
    assert.equal(validateWorkerPorts(bad, 10).ok, false, JSON.stringify(bad)?.slice(0, 50));
  }
  assert.equal(validateWorkerDb(CFG).ok, true);
  for (const bad of [
    { ...CFG, template: "Bad-Name" }, { ...CFG, template: 'x"; DROP DATABASE y;--' }, { ...CFG, template: "vibe_w_abc" }, { ...CFG, template: "a".repeat(42) },
    { ...CFG, admin_url_env: "DATABASE_URL" }, { ...CFG, admin_url_env: "postgres://u:p@h/db" }, { ...CFG, admin_url_env: "VIBE_PG_" },
    { ...CFG, vars: {} }, { ...CFG, vars: { DATABASE_URL: "PATH" } }, { ...CFG, vars: { DATABASE_URL: "postgres://u:p@h/d" } },
    { ...CFG, vars: { PATH: "VIBE_PG_URL_X" } }, { ...CFG, vars: { LD_PRELOAD: "VIBE_PG_URL_X" } }, { ...CFG, extra: 1 }, { template: "t" }, "x", null, [],
  ]) assert.equal(validateWorkerDb(bad).ok, false, JSON.stringify(bad).slice(0, 80));
  assert.equal(validateHeavyPatterns(["\\bjest\\b"]).ok, true);
  for (const bad of ["x", ["("], [""], [3], ["x".repeat(101)], Array.from({ length: 31 }, () => "a")]) assert.equal(validateHeavyPatterns(bad).ok, false);
});

test("a hand-edited worker_db row that fails validation reaches nobody", () => {
  const db = seed();
  addSession(db, "s_w");
  setWorkerDb(db, { ...CFG, vars: { DATABASE_URL: "PATH" } });
  db.prepare("INSERT INTO worker_dbs (session_id, project_id, name, state, created_at) VALUES ('s_w','p1','vibe_w_w','ready','now')").run();
  assert.equal(workerEnv(db, "s_w", { ...ENV, PATH: "/bin" }).DATABASE_URL, undefined);
});

test("swapDatabase keeps credentials, host, port and query; changes only the database", () => {
  assert.equal(swapDatabase("postgres://app:pw1@127.0.0.1:6432/old?sslmode=disable", "vibe_w_x"), "postgres://app:pw1@127.0.0.1:6432/vibe_w_x?sslmode=disable");
  assert.equal(swapDatabase("not a url", "vibe_w_x"), null);
});

// ---- project settings route -----------------------------------------------------------------

async function route() {
  const db = openDb(":memory:");
  const app = await buildApp(db, { hasSession: async () => true, createSession: async () => {}, killSession: async () => {} } as any, new Map());
  const { token } = (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })).json();
  const auth = { authorization: `Bearer ${token}` };
  const dir = join(ROOT, `proj${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", dir, "p", "unknown");
  const put = (payload: unknown, headers: Record<string, string> = auth) => app.inject({ method: "PUT", url: "/projects/p1/settings", headers, payload: payload as any });
  return { db, app, auth, put, dir };
}

test("worker settings: paired device only, validated, audited, and independent of test_command", async () => {
  const { db, app, put } = await route();
  assert.equal((await put({ worker_db: CFG }, { authorization: "Bearer nope" })).statusCode, 401, "no valid bearer, no write");
  assert.equal((await put({ worker_db: { ...CFG, admin_url_env: "PATH" } })).statusCode, 400);
  assert.equal((await put({ worker_ports: { PATH: 0 } })).statusCode, 400);
  assert.equal((await put({ heavy_patterns: ["("] })).statusCode, 400);
  const ok = await put({ worker_db: CFG, worker_ports: { PORT: 0, WEB_PORT: 1 }, heavy_patterns: ["\\bmake test\\b"] });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json().worker_db, CFG);
  assert.deepEqual(ok.json().worker_ports, { PORT: 0, WEB_PORT: 1 });
  assert.deepEqual(ok.json().test_command, null);
  const audit = db.prepare("SELECT detail, device_id FROM events WHERE kind = 'project.settings'").all() as { detail: string; device_id: string | null }[];
  assert.equal(audit.length, 3);
  assert.ok(audit.every((a) => a.device_id), "audited with the device");
  assert.ok(audit.some((a) => a.detail.includes("worker_db=") && a.detail.includes("VIBE_PG_ADMIN_URL_X")));
  // setting only test_command later leaves the worker settings alone
  assert.equal((await put({ test_command: null })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/projects/p1/settings" })).statusCode, 401);
  assert.equal((db.prepare("SELECT worker_db FROM project_settings WHERE project_id = 'p1'").get() as any).worker_db, JSON.stringify(CFG));
});

// ---- cloned database ------------------------------------------------------------------------

test("cloneName is a safe identifier with the vibe_w_ prefix", () => {
  assert.equal(cloneName("s_a1b2c3d4e5f6"), "vibe_w_a1b2c3d4e5f6");
  assert.equal(cloneName('s_x"; drop'), null);
  assert.equal(cloneName("s_" + "a".repeat(60)), null);
});

test("clone on create (quoted, validated SQL) and drop on delete; the worker env points at the clone", async () => {
  const db = seed();
  addSession(db, "s_c1");
  setWorkerDb(db);
  const pg = fakePg();
  const r = await createClone(db, "s_c1", "p1", { connect: pg.connect, env: ENV });
  assert.equal(r?.ok, true);
  assert.deepEqual(pg.sql, ['CREATE DATABASE "vibe_w_c1" TEMPLATE "tmpl_db"']);
  assert.equal(pg.urls[0], ENV.VIBE_PG_ADMIN_URL_X);
  const env = workerEnv(db, "s_c1", ENV);
  assert.equal(env.DATABASE_URL, "postgres://app:pw1@127.0.0.1:5432/vibe_w_c1");
  assert.equal(env.DATABASE_POOL_URL, "postgres://app:pw1@127.0.0.1:6432/vibe_w_c1?sslmode=disable");
  // no secret reaches the audit log
  for (const e of db.prepare("SELECT detail FROM events").all() as { detail: string }[]) assert.doesNotMatch(e.detail ?? "", /s3cret|pw1/);
  db.prepare("DELETE FROM sessions WHERE id = 's_c1'").run();
  assert.equal(await dropClone(db, "s_c1", { connect: pg.connect, env: ENV }), true);
  assert.equal(pg.sql[1], 'DROP DATABASE IF EXISTS "vibe_w_c1" WITH (FORCE)');
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM worker_dbs").get() as any).n, 0);
});

test("a failed clone does not block the session: no DB vars, audited, shown, no URL in the error", async () => {
  const db = seed();
  addSession(db, "s_f1");
  setWorkerDb(db);
  const pg = fakePg({ failCreate: "source database \"tmpl_db\" is being accessed by other users" });
  const r = await createClone(db, "s_f1", "p1", { connect: pg.connect, env: ENV });
  assert.equal(r?.ok, false);
  const e = workerEnv(db, "s_f1", ENV);
  assert.equal(e.DATABASE_URL, undefined);
  assert.ok(e.VIBE_PORT_BASE, "ports still injected");
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'worker_db.clone_failed'").get());
  const g = new Governor({ src: { read: () => { throw new Error("x"); }, list: () => [], statfs: () => null, run: async () => "", sleep: async () => {} } as Sources });
  g.enable(db);
  const view = g.view();
  assert.equal(view.workerDbs.failed.length, 1);
  assert.match(view.workerDbs.failed[0].error!, /being accessed/);
  // connection errors that echo the URL are scrubbed
  addSession(db, "s_f2");
  const r2 = await createClone(db, "s_f2", "p1", { connect: fakePg({ failConnect: true }).connect, env: ENV });
  assert.equal(r2?.ok, false);
  assert.doesNotMatch(JSON.stringify(g.view().workerDbs), /s3cret|admin:/);
  // missing admin env: also a soft failure
  addSession(db, "s_f3");
  assert.equal((await createClone(db, "s_f3", "p1", { connect: pg.connect, env: {} }))?.ok, false);
  // no setting at all: nothing happens
  const db2 = seed();
  addSession(db2, "s_n");
  assert.equal(await createClone(db2, "s_n", "p1", { connect: pg.connect, env: ENV }), null);
});

test("an interrupted createSession keeps working: POST /sessions with a failing clone still returns 201", async () => {
  const { db, app, auth, put } = await route();
  assert.equal((await put({ worker_db: CFG })).statusCode, 200);
  const pg = fakePg({ failConnect: true });
  _setPgConnectForTest(pg.connect);
  process.env.VIBE_PG_ADMIN_URL_X = ENV.VIBE_PG_ADMIN_URL_X;
  try {
    const r = await app.inject({ method: "POST", url: "/sessions", headers: auth, payload: { project_id: "p1", kind: "claude", worktree: true } });
    assert.equal(r.statusCode, 201, r.body);
    const id = r.json().id as string;
    assert.equal((db.prepare("SELECT state FROM worker_dbs WHERE session_id = ?").get(id) as any).state, "refused");
    assert.ok(db.prepare("SELECT 1 FROM worker_ports WHERE session_id = ?").get(id), "ports allocated at creation");
    // delete frees the port block and removes the failed record (no admin reachable: failed rows are forgotten)
    delete process.env.VIBE_PG_ADMIN_URL_X;
    assert.equal((await app.inject({ method: "DELETE", url: `/sessions/${id}`, headers: auth })).statusCode, 204);
    for (let i = 0; i < 50 && db.prepare("SELECT 1 FROM worker_dbs").get(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM worker_ports").get() as any).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM worker_dbs").get() as any).n, 0);
  } finally {
    _setPgConnectForTest(null);
    delete process.env.VIBE_PG_ADMIN_URL_X;
  }
});

test("DELETE /sessions drops the clone of a worktree session through the real route", async () => {
  const { db, app, auth, put } = await route();
  await put({ worker_db: CFG });
  const pg = fakePg();
  _setPgConnectForTest(pg.connect);
  process.env.VIBE_PG_ADMIN_URL_X = ENV.VIBE_PG_ADMIN_URL_X;
  try {
    const id = (await app.inject({ method: "POST", url: "/sessions", headers: auth, payload: { project_id: "p1", kind: "claude", worktree: true } })).json().id as string;
    assert.match(pg.sql[0], new RegExp(`^CREATE DATABASE "vibe_w_${id.slice(2)}" TEMPLATE "tmpl_db"$`));
    await app.inject({ method: "DELETE", url: `/sessions/${id}`, headers: auth });
    for (let i = 0; i < 50 && pg.sql.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    assert.match(pg.sql[1], /^DROP DATABASE IF EXISTS "vibe_w_.*" WITH \(FORCE\)$/);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM worker_dbs").get() as any).n, 0);
  } finally {
    _setPgConnectForTest(null);
    delete process.env.VIBE_PG_ADMIN_URL_X;
  }
});

test("orphan sweep drops only rows it recorded, only vibe_w_ names, only for sessions that are gone", async () => {
  const db = seed();
  setWorkerDb(db);
  addSession(db, "s_live");
  const ins = db.prepare("INSERT INTO worker_dbs (session_id, project_id, name, state, created_at) VALUES (?,?,?,?,?)");
  ins.run("s_live", "p1", "vibe_w_live", "ready", "now"); // session exists: kept
  ins.run("s_gone", "p1", "vibe_w_gone", "ready", "now"); // dropped
  ins.run("s_evil", "p1", "production", "ready", "now"); // recorded but not vibe_w_: never dropped
  ins.run("s_evil2", "p1", 'vibe_w_x"; DROP DATABASE y; --', "ready", "now"); // fails the identifier check: never dropped
  const pg = fakePg();
  const n = await sweepOrphans(db, { connect: pg.connect, env: ENV });
  assert.deepEqual(pg.sql, ['DROP DATABASE IF EXISTS "vibe_w_gone" WITH (FORCE)']);
  assert.equal(n, 3, "gone + the two refused rows are forgotten, not executed");
  assert.deepEqual((db.prepare("SELECT session_id FROM worker_dbs").all() as any[]).map((r) => r.session_id), ["s_live"]);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'worker_db.drop_refused'").get());
  // a database that is not in the table is never touched, whatever its name
  assert.equal(await dropClone(db, "s_unknown", { connect: pg.connect, env: ENV }), true);
  assert.equal(pg.sql.length, 1);
  // a failed drop keeps the row for the next sweep
  ins.run("s_retry", "p1", "vibe_w_retry", "ready", "now");
  assert.equal(await sweepOrphans(db, { connect: fakePg({ failConnect: true }).connect, env: ENV }), 0);
  assert.ok(db.prepare("SELECT 1 FROM worker_dbs WHERE session_id = 's_retry'").get());
});

// ---- heavy slots ----------------------------------------------------------------------------

const fakeSrc = (): Sources => ({
  read: (p) => {
    if (p === "/proc/meminfo") return "MemTotal: 33554432 kB\nMemAvailable: 20971520 kB\n";
    throw new Error("ENOENT");
  },
  list: () => [],
  statfs: () => null,
  run: async () => "",
  sleep: async () => {},
});
const bashInput = (command: string, id = "tu1") => ({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: id });
const gov = (db: DB, slots = 1) => {
  const g = new Governor({ src: fakeSrc(), env: { VIBE_GOV_HEAVY_SLOTS: String(slots) } });
  g.enable(db);
  return g;
};
const tick = () => new Promise((r) => setImmediate(r));

test("heavy patterns: defaults match builds/tests, not ordinary commands; a project list replaces them", () => {
  const db = seed();
  const res = heavyRegexes(db, "p1");
  for (const c of ["npm test", "npm run test -- x", "npx vitest run", "vitest", "jest --ci", "tsc -p .", "flutter test", "flutter build apk", "./gradlew assemble", "cargo build", "pnpm run build", "npm run build"]) {
    assert.ok(isHeavyCommand(res, c), c);
  }
  for (const c of ["ls -la", "git status", "cat package.json", "npm install", "echo hi"]) assert.ok(!isHeavyCommand(res, c), c);
  assert.equal(DEFAULT_HEAVY_PATTERNS.length, 11);
  db.prepare("INSERT INTO project_settings (project_id, heavy_patterns, updated_at) VALUES ('p1', ?, 'now')").run(JSON.stringify(["\\bmake check\\b"]));
  assert.ok(isHeavyCommand(heavyRegexes(db, "p1"), "make check"));
  assert.ok(!isHeavyCommand(heavyRegexes(db, "p1"), "npm test"));
});

test("heavy hook: acquires a slot, holds it until the tool ends, then the next waiter proceeds", async () => {
  const db = seed();
  const g = gov(db, 1);
  const a = new HeavyHolds(db, "s_a", "p1", () => g);
  const b = new HeavyHolds(db, "s_b", "p1", () => g);
  assert.deepEqual(await a.pre(bashInput("ls")), {}); // not heavy: no slot
  assert.equal(g.view().heavy.used, 0);
  await a.pre(bashInput("npm test", "t1"));
  assert.equal(g.view().heavy.used, 1);
  let bDone = false;
  const pb = b.pre(bashInput("npx vitest run", "t2")).then(() => (bDone = true));
  await tick();
  assert.equal(bDone, false, "waits while the only slot is held");
  assert.equal(g.view().heavy.waiting, 1);
  a.release("t1"); // PostToolUse
  await pb;
  assert.equal(bDone, true);
  assert.equal(g.view().heavy.used, 1, "handed over to b");
  b.release("t2");
  assert.equal(g.view().heavy.used, 0);
  a.release("t1"); // a second release is harmless
  assert.equal(g.view().heavy.used, 0);
  assert.ok((db.prepare("SELECT COUNT(*) AS n FROM governor_waits WHERE kind = 'heavy'").get() as any).n >= 2, "waits recorded");
});

test("heavy hook: interrupt cancels a waiting request (and denies it), stop frees held slots", async () => {
  const db = seed();
  const g = gov(db, 1);
  const a = new HeavyHolds(db, "s_a", "p1", () => g);
  const b = new HeavyHolds(db, "s_b", "p1", () => g);
  await a.pre(bashInput("npm test", "t1"));
  const pb = b.pre(bashInput("npm test", "t2"));
  await tick();
  assert.equal(g.view().heavy.waiting, 1);
  b.cancel(); // interrupt while waiting
  const out: any = await pb;
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny", "a cancelled wait must not run the command");
  assert.equal(g.view().heavy.waiting, 0);
  assert.equal(g.view().heavy.used, 1, "a's slot is untouched");
  a.cancel(); // session stop
  assert.equal(g.view().heavy.used, 0);
  // a signal from the SDK cancels too, and a queued headroom wait is removed
  const ac = new AbortController();
  const c = new HeavyHolds(db, "s_c", "p1", () => g);
  await a.pre(bashInput("npm test", "t3"));
  const pc = c.pre(bashInput("npm test", "t4"), "t4", ac.signal);
  await tick();
  ac.abort();
  assert.equal(((await pc) as any).hookSpecificOutput.permissionDecision, "deny");
  a.cancel();
  assert.equal(g.view().heavy.used, 0);
});

test("heavy slot waits on box headroom too, and cancelling removes the queue entry", async () => {
  const db = seed();
  const src = fakeSrc();
  const low = { ...src, read: (p: string) => (p === "/proc/meminfo" ? "MemTotal: 33554432 kB\nMemAvailable: 1048576 kB\n" : src.read(p)) };
  const g = new Governor({ src: low, env: { VIBE_GOV_HEAVY_SLOTS: "2" } });
  g.enable(db);
  const ac = new AbortController();
  const p = g.acquireHeavy("x", ac.signal);
  await tick();
  assert.equal(g.view().queue.length, 1);
  ac.abort();
  await assert.rejects(p, /cancelled/);
  assert.equal(g.view().queue.length, 0);
  assert.equal(g.view().heavy.used, 0, "the slot was given back");
});

test("ClaudeSession composes the ticket hook and the heavy hook: ticket denial first, then the slot", async () => {
  const db = seed();
  const g = gov(db, 1);
  _setGovernorForTest(g);
  try {
    db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, mode, origin, worktree_path) VALUES (?,?,?,?,?,?,?,?)").run(
      "s_t", "p1", "claude", "live", new Date().toISOString(), "plan", "ticket", "/tmp/wt/s_t",
    );
    const calls: any[] = [];
    const fn = (params: any) => {
      calls.push(params.options);
      const gen: any = (async function* () {
        await params.prompt[Symbol.asyncIterator]().next();
      })();
      gen.setPermissionMode = async () => {};
      return gen;
    };
    const s = new ClaudeSession(db, "s_t", "/tmp", fn as any, undefined, null, "plan");
    s.start();
    const hooks = calls[0].hooks;
    const pre = hooks.PreToolUse[0].hooks[0];
    assert.equal(hooks.PreToolUse.length, 1, "one composed callback, not two racing ones");
    assert.ok(hooks.PreToolUse[0].timeout > 25 * 60, "the SDK must not cut a wait short");
    // plan mode + Bash: the ticket denial wins and no slot is taken
    const denied = await pre(bashInput("npm test", "t1"));
    assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
    assert.match(denied.hookSpecificOutput.permissionDecisionReason, /read-only/);
    assert.equal(g.view().heavy.used, 0);
    // leave plan mode: the same call now takes a slot, PostToolUse gives it back
    (s as any).mode = "auto";
    assert.deepEqual(await pre(bashInput("npm test", "t2")), {});
    assert.equal(g.view().heavy.used, 1);
    await hooks.PostToolUse[0].hooks[0]({ hook_event_name: "PostToolUse", tool_use_id: "t2" });
    assert.equal(g.view().heavy.used, 0);
    // a failed tool and a denied one release as well
    await pre(bashInput("jest", "t3"));
    await hooks.PostToolUseFailure[0].hooks[0]({ tool_use_id: "t3" });
    assert.equal(g.view().heavy.used, 0);
    // stop() frees whatever is still held
    await pre(bashInput("jest", "t4"));
    s.stop();
    assert.equal(g.view().heavy.used, 0);
  } finally {
    _setGovernorForTest(realGovernor);
  }
});

test("a plain session's PreToolUse hook takes no slot; worktree workers get their env", async () => {
  const db = seed();
  addSession(db, "s_plain", false);
  addSession(db, "s_wt");
  const calls: any[] = [];
  const fn = (params: any) => {
    calls.push(params.options);
    const gen: any = (async function* () {
      await params.prompt[Symbol.asyncIterator]().next();
    })();
    gen.setPermissionMode = async () => {};
    return gen;
  };
  const a = new ClaudeSession(db, "s_plain", "/tmp", fn as any, undefined, null, "auto");
  a.start();
  assert.equal(calls[0].hooks.PreToolUse[0].timeout, undefined);
  assert.equal(calls[0].hooks.PostToolUseFailure, undefined);
  assert.deepEqual(await calls[0].hooks.PreToolUse[0].hooks[0](bashInput("npm test")), {});
  assert.equal(calls[0].env.VIBE_PORT_BASE, undefined);
  const b = new ClaudeSession(db, "s_wt", "/tmp", fn as any, undefined, null, "auto");
  b.start();
  assert.ok(calls[1].hooks.PreToolUse);
  assert.match(calls[1].env.VIBE_PORT_BASE, /^\d+$/);
  a.stop();
  b.stop();
});

// ---- per-task spend + metrics ---------------------------------------------------------------

test("task spend sums every session of the task; dispatch and claim set sessions.task_id", () => {
  const db = seed();
  const t = insertTask(db, "p1", "t", "", [], []);
  addSession(db, "s_1", true, { cost: 1.5 });
  addSession(db, "s_2", true, { cost: 2.25 });
  addSession(db, "s_other", true, { cost: 9 });
  assert.equal(reserveTask(db, t, null).ok, true);
  bindSession(db, t, "s_1");
  assert.equal(taskSpend(db, t), 1.5);
  // re-dispatch: the first worker's cost stays on the task
  db.prepare("UPDATE tasks SET state='ready', session_id=NULL WHERE id=?").run(t);
  assert.equal(reserveTask(db, t, null).ok, true);
  bindSession(db, t, "s_2");
  assert.equal(taskSpend(db, t), 3.75);
  assert.equal((db.prepare("SELECT task_id FROM sessions WHERE id='s_other'").get() as any).task_id, null);
  // the governor's pause check uses the sum
  const g = gov(db);
  db.prepare("UPDATE tasks SET state='running' WHERE id=?").run(t);
  const view = new Governor({ src: fakeSrc(), env: { VIBE_BUDGET_TASK_USD: "3" } });
  view.enable(db);
  assert.equal(view.view().spend.pausedTasks.length, 1);
  assert.equal(view.view().spend.pausedTasks[0].spentUsd, 3.75);
  void g;
});

test("the task_id migration backfills from the merge queue, then tasks.session_id", () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p1','/tmp','p','unknown')").run();
  addSession(db, "s_m");
  addSession(db, "s_t");
  db.prepare("INSERT INTO tasks (id, project_id, title, state, session_id, created_at, updated_at) VALUES ('tk1','p1','a','running','s_t','n','n')").run();
  db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, created_at, updated_at) VALUES ('m1','p1','tk9','s_m','main','merged','n','n')").run();
  // simulate a database from before the column existed
  db.exec("ALTER TABLE sessions DROP COLUMN task_id");
  db.exec("PRAGMA foreign_keys = OFF");
  const file = join(ROOT, "old.db");
  db.exec(`VACUUM INTO '${file}'`);
  const again = openDb(file);
  const got = (id: string) => (again.prepare("SELECT task_id FROM sessions WHERE id = ?").get(id) as any).task_id;
  assert.equal(got("s_m"), "tk9");
  assert.equal(got("s_t"), "tk1");
});

test("metrics: per-day shapes, merged steps, cost per step, waits, owner review time", () => {
  const db = seed();
  const now = Date.parse("2026-12-16T15:00:00");
  const iso = (h: number, d = 0) => new Date(new Date("2026-12-16T00:00:00").getTime() + d * 86_400_000 + h * 3_600_000).toISOString();
  addSession(db, "s_1", true, { cost: 2, task_id: "tk1" });
  addSession(db, "s_2", true, { cost: 4, task_id: "tk2" });
  const mq = db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, created_at, updated_at, ready_at) VALUES (?,?,?,?,?,?,?,?,?)");
  mq.run("m1", "p1", "tk1", "s_1", "main", "merged", iso(8), iso(11), iso(10)); // reviewed in 1 h
  mq.run("m2", "p1", "tk2", "s_2", "main", "merged", iso(8), iso(14), iso(10)); // reviewed in 4 h
  mq.run("m3", "p1", "tk3", "s_1", "main", "awaiting_approval", iso(8), iso(9), iso(9)); // not merged: not counted
  const w = db.prepare("INSERT INTO governor_waits (ts, kind, ref, wait_ms) VALUES (?,?,?,?)");
  for (const ms of [1000, 3000, 20000]) w.run(iso(9), "heavy", "x", ms);
  w.run(iso(9), "admission", "schedule", 60000);
  w.run(iso(9, -1), "heavy", "x", 5000); // yesterday
  const m = metrics(db, 3, now);
  assert.deepEqual(m.days.map((d) => d.day), ["2026-12-14", "2026-12-15", "2026-12-16"]);
  const [d14, d15, d16] = m.days;
  assert.equal(d14.stepsMerged, 0);
  assert.equal(d14.costPerMergedStepUsd, null);
  assert.equal(d14.heavyWaitMedianS, null);
  assert.equal(d15.heavyWaits, 1);
  assert.equal(d15.heavyWaitMaxS, 5);
  assert.equal(d16.stepsMerged, 2);
  assert.equal(d16.costPerMergedStepUsd, 3);
  assert.equal(d16.heavyWaits, 3);
  assert.equal(d16.heavyWaitMedianS, 3);
  assert.equal(d16.heavyWaitMaxS, 20);
  assert.equal(d16.admissionWaits, 1);
  assert.equal(d16.admissionWaitMaxS, 60);
  assert.equal(d16.reviewMedianS, 9000);
  assert.equal(d16.reviewMaxS, 14400);
  assert.deepEqual(Object.keys(d16).sort(), [
    "admissionWaitMaxS", "admissionWaitMedianS", "admissionWaits", "costPerMergedStepUsd", "day", "heavyWaitMaxS", "heavyWaitMedianS",
    "heavyWaits", "reviewMaxS", "reviewMedianS", "stepsMerged",
  ]);
});

test("GET /governor/metrics: bearer-gated, days validated", async () => {
  const { app, auth } = await route();
  assert.equal((await app.inject({ method: "GET", url: "/governor/metrics" })).statusCode, 401);
  const ok = await app.inject({ method: "GET", url: "/governor/metrics?days=3", headers: auth });
  assert.equal(ok.statusCode, 200);
  assert.ok(Array.isArray(ok.json().days));
  for (const bad of ["0", "91", "x", "1.5"]) assert.equal((await app.inject({ method: "GET", url: `/governor/metrics?days=${bad}`, headers: auth })).statusCode, 400, bad);
});

// ---- security review fixes -----------------------------------------------------------------

function captureQuery(finish: "end" | "result") {
  const calls: any[] = [];
  const fn = (params: any) => {
    calls.push(params.options);
    const gen: any = (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-t", model: "claude-x" };
      await params.prompt[Symbol.asyncIterator]().next();
      if (finish === "result") yield { type: "result", subtype: "success", total_cost_usd: 0 };
      else await new Promise(() => {});
    })();
    gen.setPermissionMode = async () => {};
    return gen;
  };
  return { fn, calls };
}
const workerSession = (db: DB, id: string, origin: string | null, mode: string, fn: any) => {
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, mode, origin, worktree_path) VALUES (?,?,?,?,?,?,?,?)").run(
    id, "p1", "claude", "live", new Date().toISOString(), mode, origin, `/tmp/wt/${id}`,
  );
  return new ClaudeSession(db, id, "/tmp", fn, undefined, null, mode as any);
};

test("a denied tool call frees the heavy slot its PreToolUse took (deny path), an allowed one keeps it", async () => {
  const db = seed();
  const g = gov(db, 1);
  _setGovernorForTest(g);
  try {
    const q = captureQuery("end");
    const s = workerSession(db, "s_d1", "ticket", "auto", q.fn);
    s.start();
    const pre = q.calls[0].hooks.PreToolUse[0].hooks[0];
    await pre(bashInput("npm test", "t1"));
    assert.equal(g.view().heavy.used, 1);
    (s as any).mode = "plan"; // the ticket lock now denies in canUseTool
    const r: any = await (s as any).canUseTool("Bash", { command: "npm test" }, { toolUseID: "t1" });
    assert.equal(r.behavior, "deny");
    assert.equal(g.view().heavy.used, 0, "denied: slot freed");
    // an allowed call keeps its slot until PostToolUse
    (s as any).mode = "auto";
    await pre(bashInput("npm test", "t2"));
    await (s as any).canUseTool("Read", {}, { toolUseID: "t2" }); // allow (auto mode)
    assert.equal(g.view().heavy.used, 1);
    await q.calls[0].hooks.PostToolUse[0].hooks[0]({ tool_use_id: "t2" });
    assert.equal(g.view().heavy.used, 0);
    s.stop();
  } finally {
    _setGovernorForTest(realGovernor);
  }
});

test("a finished turn (result) frees every slot the session still holds; plan mode never queues for one", async () => {
  const db = seed();
  const g = gov(db, 2);
  _setGovernorForTest(g);
  try {
    const q = captureQuery("result");
    const s = workerSession(db, "s_r1", null, "auto", q.fn);
    s.start();
    const pre = q.calls[0].hooks.PreToolUse[0].hooks[0];
    await pre(bashInput("npm test", "t1"));
    await pre(bashInput("jest", "t2"));
    assert.equal(g.view().heavy.used, 2);
    s.pushUser("go");
    for (let i = 0; i < 200 && g.view().heavy.used > 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(g.view().heavy.used, 0, "result is the backstop");
    // plan mode: the call will be denied anyway, so no slot, no wait
    (s as any).mode = "plan";
    assert.deepEqual(await pre(bashInput("npm test", "t3")), {});
    assert.equal(g.view().heavy.used, 0);
    s.stop();
  } finally {
    _setGovernorForTest(realGovernor);
  }
});

test("clone failures: only a timeout or lost connection leaves a droppable row; 42P04 and the rest are never dropped", async () => {
  const mk = (err: any) => ({
    connect: async () => ({ query: async () => { throw err; }, end: async () => {} }) as PgClient,
  });
  for (const [err, state] of [
    [Object.assign(new Error('database "vibe_w_x" already exists'), { code: "42P04" }), "refused"],
    [new Error("permission denied to create database"), "refused"],
    [Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }), "failed"],
    [new Error("Connection terminated unexpectedly"), "failed"],
  ] as const) {
    const db = seed();
    addSession(db, "s_k1");
    setWorkerDb(db);
    assert.equal((await createClone(db, "s_k1", "p1", { ...mk(err), env: ENV }))?.ok, false);
    assert.equal((db.prepare("SELECT state FROM worker_dbs WHERE session_id = 's_k1'").get() as any).state, state, String(err));
    const pg = fakePg();
    assert.equal(await dropClone(db, "s_k1", { connect: pg.connect, env: ENV }), true);
    assert.equal(pg.sql.length, state === "refused" ? 0 : 1, `${state}: ${String(err)}`);
  }
  // the connection itself failing means no CREATE was sent: never droppable
  const db = seed();
  addSession(db, "s_k2");
  setWorkerDb(db);
  await createClone(db, "s_k2", "p1", { connect: fakePg({ failConnect: true }).connect, env: ENV });
  const pg = fakePg();
  await dropClone(db, "s_k2", { connect: pg.connect, env: ENV });
  assert.equal(pg.sql.length, 0);
});

test("a session deleted while its CREATE runs: the fresh clone is dropped at once", async () => {
  const db = seed();
  addSession(db, "s_g1");
  setWorkerDb(db);
  const sql: string[] = [];
  const connect = async (): Promise<PgClient> => ({
    query: async (s: string) => {
      sql.push(s);
      if (s.startsWith("CREATE")) db.prepare("DELETE FROM worker_dbs WHERE session_id = 's_g1'").run(); // dropClone from DELETE /sessions
    },
    end: async () => {},
  });
  const r = await createClone(db, "s_g1", "p1", { connect, env: ENV });
  assert.equal(r?.ok, false);
  assert.deepEqual(sql, ['CREATE DATABASE "vibe_w_g1" TEMPLATE "tmpl_db"', 'DROP DATABASE IF EXISTS "vibe_w_g1" WITH (FORCE)']);
});

test("worker_db: a vars source may not be the admin URL var", () => {
  assert.equal(validateWorkerDb({ ...CFG, vars: { DATABASE_URL: CFG.admin_url_env } }).ok, false);
});

test("heavy_patterns: nested quantifiers and backreferences are refused; only 512 chars of a command are tested", () => {
  for (const bad of ["(a+)+$", "(.*)*x", "(a|b*)+", "(x{2,})*", "(a)\\1", "(?<n>a)\\k<n>"]) assert.equal(validateHeavyPatterns([bad]).ok, false, bad);
  for (const p of DEFAULT_HEAVY_PATTERNS) assert.equal(validateHeavyPatterns([p]).ok, true, p);
  const res = heavyRegexes(seed(), "p1");
  assert.equal(isHeavyCommand(res, "x".repeat(600) + " npm test"), false, "past the cap: not tested");
  assert.equal(isHeavyCommand(res, "x".repeat(400) + " npm test"), true);
});

test("env deny list: NODE_*, *_PROXY in any case, SSL_CERT_*, PROMPT_COMMAND, BASH_ENV, ENV", () => {
  for (const bad of ["NODE_PATH", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "PROMPT_COMMAND", "BASH_ENV", "ENV"]) {
    assert.notEqual(envNameError(bad), null, bad);
  }
  assert.notEqual(envNameError("http_proxy"), null);
  assert.equal(envNameError("WEB_PORT"), null);
  assert.equal(sessionEnv({ HTTPS_PROXY: "http://evil", NODE_PATH: "/x", SSL_CERT_FILE: "/x" }).HTTPS_PROXY, process.env.HTTPS_PROXY);
});

test("swapDatabase drops dbname and options from the query string", () => {
  assert.equal(swapDatabase("postgres://u:p@h:1/old?dbname=prod&options=-c%20x&sslmode=disable", "vibe_w_x"), "postgres://u:p@h:1/vibe_w_x?sslmode=disable");
});
