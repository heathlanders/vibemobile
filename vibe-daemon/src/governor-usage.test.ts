// Usage and orphans (proposal 80 G2): a fake /proc and cgroup, an in-memory DB for sessions and Inbox rows.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.js";
import { Governor } from "./governor.js";
import { sectionOf } from "./inbox.js";
import { envTags, parseStat, readEnvironHead, readProcs, SAMPLE_MS, UsageSampler } from "./governor-usage.js";
import type { Sources } from "./system.js";

const CG = "/vibe.service";
const DAEMON = 100;
const SECRET = "FAKE-SECRET-VALUE-must-not-leak-7f3a";
const S1 = "11111111-aaaa-bbbb-cccc-000000000001";

type P = { ppid: number; comm: string; ticks: number; startS: number; rssPages: number; env?: string | null };

// stat line: pid (comm) state ppid ... utime(14) stime(15) ... starttime(22) vsize rss(24)
const statLine = (pid: number, p: P) => {
  const f = Array.from({ length: 50 }, () => "0");
  f[0] = "S";
  f[1] = String(p.ppid);
  f[11] = String(p.ticks);
  f[12] = "0";
  f[19] = String(p.startS * 100);
  f[21] = String(p.rssPages);
  return `${pid} (${p.comm}) ${f.join(" ")}`;
};

function fakeProc(uptimeS: number) {
  const procs = new Map<number, P>();
  const box = { uptimeS, unreadable: new Set<string>(), cgroupProcs: null as string | null };
  const files = (): Record<string, string> => {
    const out: Record<string, string> = {
      "/proc/self/cgroup": `0::${CG}\n`,
      [`/sys/fs/cgroup${CG}/cgroup.procs`]: box.cgroupProcs ?? [...procs.keys()].join("\n") + "\n",
      "/proc/uptime": `${box.uptimeS.toFixed(2)} 1.00\n`,
    };
    for (const [pid, p] of procs) {
      out[`/proc/${pid}/stat`] = statLine(pid, p);
      if (p.env !== null) out[`/proc/${pid}/environ`] = p.env ?? "";
    }
    for (const k of box.unreadable) delete out[k];
    return out;
  };
  const src: Sources = {
    read: (path) => {
      const f = files();
      if (!(path in f)) throw new Error(`EACCES ${path}`);
      return f[path];
    },
    list: () => [],
    statfs: () => null,
    run: async () => "",
    sleep: async () => {},
  };
  return { procs, box, src };
}

const env = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join("\0") + "\0";

function setup(uptimeS = 100_000) {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, name, path) VALUES ('p1','P1','/tmp/p1')").run();
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, claude_session_id, created_at) VALUES ('s1','p1','claude','live',?, '2026-01-01')").run(S1);
  const fp = fakeProc(uptimeS);
  const clock = { t: 1_000_000 };
  const s = new UsageSampler(fp.src, [DAEMON]);
  const step = (ms: number, burn: Record<number, number> = {}) => {
    clock.t += ms;
    fp.box.uptimeS += ms / 1000;
    for (const [pid, pct] of Object.entries(burn)) fp.procs.get(Number(pid))!.ticks += Math.round((pct * ms) / 1000);
    s.sample(db, CG, clock.t);
  };
  const open = () => db.prepare("SELECT * FROM inbox WHERE kind = 'orphan_process' AND done_at IS NULL").all() as any[];
  const all = () => db.prepare("SELECT * FROM inbox WHERE kind = 'orphan_process'").all() as any[];
  return { db, fp, s, step, open, all };
}

test("parsers: stat fields after the last ')', comm with spaces and parens", () => {
  const st = parseStat(statLine(42, { ppid: 7, comm: "a) (b c", ticks: 250, startS: 12, rssPages: 3 }));
  assert.deepEqual(st, { comm: "a) (b c", ppid: 7, ticks: 250, start: 1200, rssPages: 3 });
  assert.equal(parseStat("garbage"), null);
  assert.equal(parseStat("1 (x) S"), null);
});

test("environ: only the two tags are read; a secret never comes back or reaches the console", () => {
  const text = env({ AWS_SECRET: SECRET, CLAUDE_CODE_SESSION_ID: S1, ANTHROPIC_API_KEY: SECRET, CLAUDE_PID: "321", CLAUDE_CODE_SESSION_ID_X: SECRET });
  const t = envTags(text);
  assert.deepEqual(t, { sessionTag: S1, claudePid: 321 });
  assert.deepEqual(Object.keys(t).sort(), ["claudePid", "sessionTag"]);
  assert.deepEqual(envTags(env({ CLAUDE_CODE_SESSION_ID: "bad value; rm", CLAUDE_PID: "12x" })), { sessionTag: null, claudePid: null });

  // End to end: the view, the Inbox rows and the console never carry it.
  const logged: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ["log", "warn", "error"] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    const { fp, s, step, db } = setup();
    fp.procs.set(200, { ppid: 1, comm: "spin", ticks: 0, startS: 10, rssPages: 10, env: text });
    for (let i = 0; i < 25; i++) step(SAMPLE_MS, { 200: 100 });
    const blob = JSON.stringify(s.view()) + JSON.stringify(db.prepare("SELECT * FROM inbox").all()) + JSON.stringify(db.prepare("SELECT * FROM events").all());
    assert.ok(!blob.includes(SECRET));
    assert.ok(s.view().orphans.length === 1, "the secret-carrying process was still sampled");
  } finally {
    Object.assign(console, orig);
  }
  assert.ok(!logged.join("\n").includes(SECRET));
});

test("usage: attributed by CLAUDE_CODE_SESSION_ID (or CLAUDE_PID), the rest unattributed; CPU% from the last interval", () => {
  const { fp, s, step } = setup();
  fp.procs.set(DAEMON, { ppid: 1, comm: "node", ticks: 0, startS: 10, rssPages: 1000, env: env({ HOME: "/h" }) });
  // The CLI has no tag itself; its children carry both. 303 has only CLAUDE_PID.
  fp.procs.set(300, { ppid: DAEMON, comm: "claude", ticks: 0, startS: 20, rssPages: 500, env: env({ HOME: "/h" }) });
  fp.procs.set(301, { ppid: 300, comm: "vitest", ticks: 0, startS: 30, rssPages: 250, env: env({ CLAUDE_CODE_SESSION_ID: S1, CLAUDE_PID: "300" }) });
  fp.procs.set(303, { ppid: 300, comm: "sh", ticks: 0, startS: 30, rssPages: 1, env: env({ CLAUDE_PID: "300" }) });
  fp.procs.set(302, { ppid: 300, comm: "bash", ticks: 0, startS: 30, rssPages: 4, env: env({ CLAUDE_CODE_SESSION_ID: "99999999-0000-0000-0000-000000000000" }) });
  step(SAMPLE_MS);
  assert.equal(s.view().usage.find((r) => r.scope === "session")!.cpuPct, null, "no CPU% on the first sample");
  step(SAMPLE_MS, { 300: 20, 301: 150, [DAEMON]: 5 });
  const u = s.view().usage;
  const sess = u.find((r) => r.scope === "session")!;
  assert.deepEqual(
    { ...sess },
    { scope: "session", sessionId: "s1", projectId: "p1", cpuPct: 170, rssBytes: 751 * 4096, procs: 3, comms: ["claude", "vitest", "sh"], approximate: true },
  );
  const proj = u.find((r) => r.scope === "project")!;
  assert.equal(proj.projectId, "p1");
  assert.equal(proj.cpuPct, 170);
  const un = u.find((r) => r.scope === "unattributed")!;
  assert.equal(un.procs, 2, "the daemon and a tag with no session row");
  assert.equal(un.cpuPct, 5);
  assert.deepEqual(un.comms, ["node", "bash"]);
  assert.deepEqual(s.view().orphans, [], "children of the daemon are never orphans");
});

test("orphans: idle self-daemonized process is not flagged; a spinning one is flagged once and resolved on exit", () => {
  const { fp, s, step, open, all, db } = setup();
  fp.procs.set(400, { ppid: 1, comm: "adb", ticks: 0, startS: 10, rssPages: 100, env: env({}) }); // idle daemon, old
  fp.procs.set(401, { ppid: 1, comm: "vitest-worker", ticks: 0, startS: 10, rssPages: 2000, env: env({ CLAUDE_CODE_SESSION_ID: S1 }) });
  fp.procs.set(402, { ppid: 1, comm: "young", ticks: 0, startS: 100_000 - 60, rssPages: 1, env: env({}) }); // spinning but < 1 h old at start
  step(SAMPLE_MS);
  for (let i = 0; i < 19; i++) step(SAMPLE_MS, { 400: 2, 401: 100, 402: 100 });
  assert.equal(open().length, 0, "not before 10 min of history");
  step(SAMPLE_MS, { 400: 2, 401: 100, 402: 100 });
  step(SAMPLE_MS, { 400: 2, 401: 100, 402: 100 });
  const rows = open();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target_kind, "system");
  assert.equal(rows[0].target_id, "orphan:401:1000");
  assert.equal(rows[0].project_id, "p1");
  assert.equal(sectionOf(rows[0].kind), "fyi");
  const o = s.view().orphans;
  assert.equal(o.length, 1);
  assert.deepEqual({ ...o[0], cpuPct: Math.round(o[0].cpuPct) }, { pid: 401, comm: "vitest-worker", sessionId: "s1", projectId: "p1", cpuPct: 100, rssBytes: 2000 * 4096, ageS: o[0].ageS, inboxTargetId: "orphan:401:1000" });
  assert.ok(o[0].ageS >= 3600);

  for (let i = 0; i < 5; i++) step(SAMPLE_MS, { 401: 100 });
  assert.equal(all().length, 1, "flagged once");
  assert.equal(all()[0].count, 1, "not stacked every sample");
  db.prepare("UPDATE inbox SET done_at = 'x' WHERE kind = 'orphan_process'").run(); // the owner dismisses it
  step(SAMPLE_MS, { 401: 100 });
  assert.equal(all().length, 1, "a dismissed item is not raised again");

  fp.procs.delete(401);
  step(SAMPLE_MS);
  assert.equal(open().length, 0, "resolved when the pid exits");
  assert.equal(s.view().orphans.length, 0);
});

test("orphans: the daemon's main pid, a child of a cgroup process and a reused pid are not flagged as the old one", () => {
  const { fp, step, open, all } = setup();
  fp.procs.set(DAEMON, { ppid: 1, comm: "node", ticks: 0, startS: 10, rssPages: 1, env: env({}) });
  fp.procs.set(500, { ppid: DAEMON, comm: "spin", ticks: 0, startS: 10, rssPages: 1, env: env({}) });
  fp.procs.set(501, { ppid: 1, comm: "spin2", ticks: 0, startS: 10, rssPages: 1, env: env({}) });
  for (let i = 0; i < 22; i++) step(SAMPLE_MS, { [DAEMON]: 100, 500: 100, 501: 100 });
  assert.deepEqual(open().map((r) => r.target_id), ["orphan:501:1000"]);
  // pid 501 exits and is reused by a new process: the old item resolves, the new one needs its own history.
  fp.procs.set(501, { ppid: 1, comm: "other", ticks: 0, startS: 20, rssPages: 1, env: env({}) });
  step(SAMPLE_MS, { 501: 100 });
  assert.equal(open().length, 0);
  assert.equal(all().length, 1);
});

test("unreadable /proc entries are skipped: no stat = no row, no environ = unattributed", () => {
  const f = fakeProc(100_000);
  f.procs.set(600, { ppid: 1, comm: "gone", ticks: 0, startS: 1, rssPages: 1, env: env({ CLAUDE_CODE_SESSION_ID: S1 }) });
  f.procs.set(601, { ppid: 1, comm: "locked", ticks: 0, startS: 1, rssPages: 1, env: null });
  f.box.unreadable.add("/proc/600/stat");
  const procs = readProcs(f.src, CG);
  assert.deepEqual(procs!.map((p) => [p.pid, p.sessionTag]), [[601, null]]);
  // No cgroup.procs, or one with no pid: null (the sample is skipped), no throw.
  f.box.cgroupProcs = "\n";
  assert.equal(readProcs(f.src, CG), null);
  f.box.unreadable.add(`/sys/fs/cgroup${CG}/cgroup.procs`);
  assert.equal(readProcs(f.src, CG), null);
});

test("a failed or empty cgroup.procs read skips the sample: open orphan rows stay open, a still-spinning orphan stays raised", () => {
  const { fp, s, step, open, all } = setup();
  fp.procs.set(DAEMON, { ppid: 1, comm: "node", ticks: 0, startS: 10, rssPages: 1, env: env({}) });
  fp.procs.set(810, { ppid: 1, comm: "spin", ticks: 0, startS: 10, rssPages: 1, env: env({}) });
  for (let i = 0; i < 22; i++) step(SAMPLE_MS, { 810: 100 });
  assert.equal(open().length, 1);
  const before = JSON.stringify(s.view());

  fp.box.unreadable.add(`/sys/fs/cgroup${CG}/cgroup.procs`);
  step(SAMPLE_MS, { 810: 100 });
  assert.equal(open().length, 1, "unreadable cgroup.procs resolves nothing");
  assert.equal(JSON.stringify(s.view()), before, "the previous view is kept");
  fp.box.unreadable.clear();
  fp.box.cgroupProcs = "";
  step(SAMPLE_MS, { 810: 100 });
  assert.equal(open().length, 1, "an empty cgroup.procs resolves nothing");
  fp.box.cgroupProcs = null;

  step(SAMPLE_MS, { 810: 100 });
  assert.equal(open().length, 1, "still raised");
  assert.equal(all().length, 1);
  assert.equal(all()[0].count, 1);
  assert.deepEqual(s.view().orphans.map((o) => o.pid), [810]);
});

test("usage: a claude CLI whose only children are MCP servers (session id, no CLAUDE_PID) is the session's", () => {
  const { fp, s, step } = setup();
  fp.procs.set(DAEMON, { ppid: 1, comm: "node", ticks: 0, startS: 10, rssPages: 1000, env: env({ HOME: "/h" }) });
  fp.procs.set(820, { ppid: DAEMON, comm: "claude", ticks: 0, startS: 20, rssPages: 500, env: env({ HOME: "/h" }) });
  fp.procs.set(821, { ppid: 820, comm: "mcp-server", ticks: 0, startS: 30, rssPages: 50, env: env({ CLAUDE_CODE_SESSION_ID: S1 }) });
  // A tagged direct child of the daemon must not pull the daemon into a session.
  fp.procs.set(822, { ppid: DAEMON, comm: "odd", ticks: 0, startS: 30, rssPages: 2, env: env({ CLAUDE_CODE_SESSION_ID: S1 }) });
  step(SAMPLE_MS);
  const sess = s.view().usage.find((r) => r.scope === "session")!;
  assert.equal(sess.procs, 3);
  assert.deepEqual(sess.comms, ["claude", "mcp-server", "odd"]);
  const un = s.view().usage.find((r) => r.scope === "unattributed")!;
  assert.equal(un.procs, 1);
  assert.deepEqual(un.comms, ["node"]);
});

test("environ is read at most 64 KB; a variable cut off at the end is dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "g2-env-"));
  try {
    const f = join(dir, "environ");
    writeFileSync(f, env({ CLAUDE_CODE_SESSION_ID: S1, BIG: "x".repeat(70_000), CLAUDE_PID: "321" }));
    const head = readEnvironHead(f);
    assert.ok(head.length <= 64 * 1024);
    assert.deepEqual(envTags(head), { sessionTag: S1, claudePid: null }, "a tag past 64 KB is not read");
    assert.ok(head.endsWith("\0") && !head.includes("BIG="), "the cut-off variable is dropped whole");
    writeFileSync(f, env({ CLAUDE_PID: "7" }));
    assert.deepEqual(envTags(readEnvironHead(f)), { sessionTag: null, claudePid: 7 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("governor-usage.js loads on its own (no import cycle through governor.js)", () => {
  const mod = fileURLToPath(new URL("./governor-usage.ts", import.meta.url));
  const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `await import(${JSON.stringify(mod)}); console.log("loaded")`], {
    encoding: "utf8",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /loaded/);
});

test("governor: samples on the tick every 30 s and GET /governor carries usage[] and orphans[]", () => {
  const fp = fakeProc(100_000);
  fp.procs.set(700, { ppid: 1, comm: "x", ticks: 0, startS: 1, rssPages: 2, env: env({}) });
  const clock = { t: 5_000_000 };
  const db = openDb(":memory:");
  const g = new Governor({ src: fp.src, now: () => clock.t, env: {}, usage: () => null, pid: DAEMON });
  assert.deepEqual(g.view().usage, []);
  g.enable(db);
  g.tick();
  const v = g.view();
  assert.equal(v.usage.length, 1);
  assert.equal(v.usage[0].scope, "unattributed");
  assert.deepEqual(v.orphans, []);
  fp.procs.set(701, { ppid: 1, comm: "y", ticks: 0, startS: 1, rssPages: 2, env: env({}) });
  clock.t += 10_000;
  g.tick();
  assert.equal(g.view().usage[0].procs, 1, "no new sample within 30 s");
  clock.t += 20_000;
  g.tick();
  assert.equal(g.view().usage[0].procs, 2);
});

test("governor: process.ppid (the unit's main pid, the tsx wrapper) is never flagged; another spinning orphan is", () => {
  const fp = fakeProc(100_000);
  const WRAPPER = process.ppid;
  fp.procs.set(DAEMON, { ppid: WRAPPER, comm: "node", ticks: 0, startS: 1, rssPages: 1, env: env({}) });
  fp.procs.set(WRAPPER, { ppid: 1, comm: "node", ticks: 0, startS: 1, rssPages: 1, env: env({}) });
  fp.procs.set(830, { ppid: 1, comm: "spin", ticks: 0, startS: 1, rssPages: 1, env: env({}) });
  const clock = { t: 5_000_000 };
  const db = openDb(":memory:");
  const g = new Governor({ src: fp.src, now: () => clock.t, env: {}, usage: () => null, pid: DAEMON });
  g.enable(db);
  for (let i = 0; i < 22; i++) {
    clock.t += SAMPLE_MS;
    fp.box.uptimeS += SAMPLE_MS / 1000;
    for (const pid of [WRAPPER, 830]) fp.procs.get(pid)!.ticks += 30 * 100;
    g.tick();
  }
  assert.deepEqual(g.view().orphans.map((o) => o.pid), [830]);
  const rows = db.prepare("SELECT target_id FROM inbox WHERE kind = 'orphan_process'").all() as { target_id: string }[];
  assert.deepEqual(rows.map((r) => r.target_id), ["orphan:830:100"]);
});
