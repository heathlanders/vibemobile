// Drain mode (proposal 82): owner-only routes, refused automatic starts, fixed-text notices, derived
// per-session state. Real ClaudeSession / NativeSession over fake engines (no SDK, no network), plus a
// hand-driven Fake for the plain state cases. The clock and the ticker are driven by the test.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import { governor } from "./governor.js";
import { kick } from "./merge-queue.js";
import { ClaudeSession } from "./claude.js";
import { NativeSession } from "./native.js";
import { CANCEL_TURN, DRAIN_REASON, DRAIN_TURN, EXPIRE_MS, SAFE_MS, UNCONFIRMED_SAFE_MS, _tick, isDraining, registerDrainRoutes } from "./drain.js";

process.env.VIBE_AUTO_TITLE_LLM = "0";
process.env.VIBE_OLLAMA_URL = "http://127.0.0.1:9/v1";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error("timed out waiting for condition");
}
const fakeWs = () => {
  const frames: any[] = [];
  return { OPEN: 1, readyState: 1, frames, send: (s: string) => frames.push(JSON.parse(s)), on() {}, ping() {}, terminate() {}, close() {} } as any;
};
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

// A hand-driven engine for the plain state cases.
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

function mk() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p','/home/user/x','x','unknown')").run();
  const add = (id: string, kind = "claude") =>
    db.prepare("INSERT INTO sessions (id, project_id, kind, title, status, created_at) VALUES (?,?,?,?,'live','2026-01-01T00:00:00Z')").run(id, "p", kind, `t-${id}`);
  const registry = new Map<string, any>();
  const clock = { t: 1_000_000 };
  const app = Fastify();
  registerDrainRoutes(app, db, registry, { now: () => clock.t, tickMs: 3_600_000 }); // the test ticks by hand
  const call = (method: "GET" | "POST" | "DELETE", payload?: unknown) => app.inject({ method, url: "/drain", payload: payload as any });
  const get = async () => (await call("GET")).json();
  const state = async (id: string) => (await get()).sessions.find((s: any) => s.id === id)?.state;
  const wait = (ms: number) => ((clock.t += ms), _tick());
  return { db, add, registry, clock, call, get, state, wait };
}

test.afterEach(async () => {
  // module state is global: leave no drain behind for the next test
  const t = mk();
  t.registry.clear();
  await t.call("POST");
  await t.call("DELETE");
});

test("auth is required on all three routes; no peer tool or worker path imports the drain module", async () => {
  const db = openDb(":memory:");
  const app = await buildApp(db, undefined, new Map());
  for (const method of ["GET", "POST", "DELETE"] as const) assert.equal((await app.inject({ method, url: "/drain" })).statusCode, 401);
  assert.equal(isDraining(), false);
  for (const f of ["peer-tools.ts", "runs.ts", "verify.ts", "discord-socket.ts", "worker-env.ts"]) {
    assert.ok(!readFileSync(new URL(`./${f}`, import.meta.url), "utf8").includes('"./drain.js"'), f);
  }
});

test("a busy session gets exactly one framed turn, idle none; POST twice and later ticks send no more", async () => {
  const t = mk();
  t.add("busy"); t.add("idle"); t.add("pty", "terminal");
  const busy = new Fake(); busy.isBusy = true;
  const idle = new Fake();
  t.registry.set("busy", busy); t.registry.set("idle", idle);
  assert.equal((await t.call("POST", { timeoutSec: 100 })).json().active, true);
  assert.deepEqual(busy.turns, [DRAIN_TURN]);
  assert.match(DRAIN_TURN, /not typed by the user/);
  assert.deepEqual(idle.turns, []);
  await t.call("POST");
  t.wait(2000);
  assert.equal(busy.turns.length, 1);
  assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='drain.start'").get() as { n: number }).n, 1);
});

test("a session that becomes busy after the POST is notified once by the ticker", async () => {
  const t = mk();
  t.add("a");
  const a = new Fake();
  t.registry.set("a", a);
  await t.call("POST");
  assert.deepEqual(a.turns, []);
  a.isBusy = true; // the user typed something
  t.wait(2000);
  t.wait(2000);
  assert.deepEqual(a.turns, [DRAIN_TURN]);
});

test("timeout is clamped to 60..3600 seconds", async () => {
  const t = mk();
  const span = (r: any) => Date.parse(r.deadline) - Date.parse(r.startedAt);
  assert.equal(span((await t.call("POST", { timeoutSec: 1 })).json()), 60_000);
  await t.call("DELETE");
  assert.equal(span((await t.call("POST", { timeoutSec: 999999 })).json()), 3600_000);
  await t.call("DELETE");
  assert.equal(span((await t.call("POST", {})).json()), 600_000);
});

test("safe only after 30 s continuously idle; busy again resets it; waiting_owner; PTY listed but not blocking", async () => {
  const t = mk();
  t.add("a"); t.add("pty", "terminal");
  const a = new Fake();
  t.registry.set("a", a);
  assert.equal((await t.call("POST")).json().ready, false); // idle, but not for long enough yet
  assert.equal(await t.state("pty"), "terminal");
  t.wait(SAFE_MS - 1000);
  assert.equal(await t.state("a"), "busy");
  t.wait(1000);
  assert.equal(await t.state("a"), "safe");
  const g = await t.get();
  assert.deepEqual([g.ready, g.forced], [true, false]); // the terminal does not block
  a.isBusy = true;
  t.wait(2000);
  assert.equal(await t.state("a"), "busy");
  assert.equal((await t.get()).ready, false);
  a.isBusy = false;
  a.prompts = 1;
  t.wait(2000);
  assert.equal(await t.state("a"), "waiting_owner");
});

test("F2: after a notice, 30 s idle counts only once the session went idle and busy again; else 120 s", async () => {
  const t = mk();
  t.add("absorbed"); t.add("ran");
  const absorbed = new Fake(); absorbed.isBusy = true; // the CLI folds the notice into the running turn
  const ran = new Fake(); ran.isBusy = true;
  t.registry.set("absorbed", absorbed); t.registry.set("ran", ran);
  await t.call("POST");
  absorbed.isBusy = false; ran.isBusy = false;
  t.wait(2000); // both seen idle after the notice
  ran.isBusy = true; // the notice's own turn starts, seen by a tick
  t.wait(2000);
  ran.isBusy = false;
  t.wait(2000);
  t.wait(SAFE_MS);
  assert.equal(await t.state("ran"), "safe");
  assert.equal(await t.state("absorbed"), "busy", "no new turn ever started: stays unconfirmed");
  t.wait(UNCONFIRMED_SAFE_MS - SAFE_MS - 6000);
  assert.equal(await t.state("absorbed"), "busy");
  t.wait(4000);
  assert.equal(await t.state("absorbed"), "safe");
});

test("F3: a worker restarted under the same id is a new engine and is notified once itself; cancel only reaches the notified instance", async () => {
  const t = mk();
  t.add("w");
  const w1 = new Fake(); w1.isBusy = true;
  t.registry.set("w", w1);
  await t.call("POST");
  const w2 = new Fake(); w2.isBusy = true;
  t.registry.set("w", w2);
  t.wait(2000);
  t.wait(2000);
  assert.deepEqual([w1.turns, w2.turns], [[DRAIN_TURN], [DRAIN_TURN]]);
  const w3 = new Fake(); // swapped in after the last tick, never told
  t.registry.set("w", w3);
  await t.call("DELETE");
  assert.deepEqual(w3.turns, []);
  assert.deepEqual(w2.turns, [DRAIN_TURN]);
  t.registry.set("w", w2);
  await t.call("POST");
  t.wait(2000);
  await t.call("DELETE");
  assert.deepEqual(w2.turns.at(-1), CANCEL_TURN);
});

test("deadline: unsafe sessions are timed_out, ready is true but forced", async () => {
  const t = mk();
  t.add("a");
  const a = new Fake(); a.isBusy = true;
  t.registry.set("a", a);
  await t.call("POST", { timeoutSec: 60 });
  let v = await t.get();
  assert.deepEqual([v.ready, v.forced, v.sessions[0].state], [false, false, "busy"]);
  t.wait(61_000);
  v = await t.get();
  assert.deepEqual([v.ready, v.forced, v.sessions[0].state], [true, true, "timed_out"]);
});

test("an engine without busy() is never safe", async () => {
  const t = mk();
  t.add("a");
  t.registry.set("a", { pending: () => ({ permissions: [], dialogs: [] }), pushUser() {} });
  await t.call("POST");
  t.wait(SAFE_MS + 1000);
  assert.equal(await t.state("a"), "busy");
});

test("verifying steps and merge items in motion block ready until the deadline", async () => {
  const t = mk();
  t.db.prepare("INSERT INTO runs (id, project_id, orchestrator_session_id, title, state, created_at, updated_at) VALUES ('r1','p','o','R','running','x','x')").run();
  t.db.prepare("INSERT INTO tasks (id, project_id, title, state, step_state, run_id, created_at, updated_at) VALUES ('t1','p','Step','running','verifying','r1','x','x')").run();
  await t.call("POST", { timeoutSec: 60 });
  t.wait(SAFE_MS + 1000);
  let v = await t.get();
  assert.deepEqual([v.ready, v.work.length, v.work[0].kind, v.work[0].title], [false, 1, "verify", "Step"]);
  t.db.prepare("UPDATE runs SET state = 'cancelled'").run(); // cancel leaves the step marked 'verifying': not work
  assert.deepEqual([(await t.get()).work.length, (await t.get()).ready], [0, true]);
  t.db.prepare("UPDATE runs SET state = 'running'").run();
  assert.equal((await t.get()).ready, false);
  t.db.prepare("UPDATE tasks SET step_state = 'completed'").run();
  assert.equal((await t.get()).ready, true);
  t.db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, created_at, updated_at) VALUES ('m1','p','t1','s','main','testing','x','x')").run();
  v = await t.get();
  assert.deepEqual([v.ready, v.work[0].kind, v.work[0].state], [false, "merge", "testing"]);
  t.wait(60_000);
  v = await t.get();
  assert.deepEqual([v.ready, v.forced], [true, true]);
});

test("a session deleted mid-drain drops out of the list", async () => {
  const t = mk();
  t.add("a");
  const a = new Fake(); a.isBusy = true;
  t.registry.set("a", a);
  await t.call("POST");
  t.db.prepare("DELETE FROM sessions WHERE id='a'").run();
  const v = await t.get();
  assert.deepEqual([v.sessions, v.ready], [[], true]);
  await t.call("DELETE"); // no throw for a vanished session
});

test("a turn-send failure for one session does not stop the others", async () => {
  const t = mk();
  t.add("bad"); t.add("good");
  const bad = new Fake(); bad.isBusy = true; bad.fail = true;
  const good = new Fake(); good.isBusy = true;
  t.registry.set("bad", bad); t.registry.set("good", good);
  await t.call("POST");
  assert.deepEqual(good.turns, [DRAIN_TURN]);
});

test("a budget-held session is skipped: no turn the governor would store for replay", async () => {
  const t = mk();
  t.add("held"); t.add("free");
  const held = new Fake(); held.isBusy = true;
  const free = new Fake(); free.isBusy = true;
  t.registry.set("held", held); t.registry.set("free", free);
  const orig = governor.wouldHold.bind(governor);
  governor.wouldHold = (id: string) => id === "held";
  try {
    await t.call("POST");
    assert.deepEqual(held.turns, []);
    assert.deepEqual(free.turns, [DRAIN_TURN]);
  } finally {
    governor.wouldHold = orig;
  }
});

test("cancel sends one fixed notice to each notified session (not to others); POST/DELETE/POST starts afresh", async () => {
  const t = mk();
  t.add("a"); t.add("idle");
  const a = new Fake(); a.isBusy = true;
  const idle = new Fake();
  t.registry.set("a", a); t.registry.set("idle", idle);
  await t.call("POST");
  a.isBusy = false;
  assert.equal((await t.call("DELETE")).json().active, false);
  assert.deepEqual(a.turns, [DRAIN_TURN, CANCEL_TURN]);
  assert.equal(CANCEL_TURN, "The restart was cancelled. If you stopped only because of the restart notice, continue; otherwise do nothing. (not typed by the user)");
  assert.deepEqual(idle.turns, []);
  assert.equal(isDraining(), false);
  await t.call("DELETE"); // idempotent
  assert.equal(a.turns.length, 2);
  a.isBusy = true;
  await t.call("POST"); // a fresh drain notifies again
  assert.deepEqual(a.turns, [DRAIN_TURN, CANCEL_TURN, DRAIN_TURN]);
  assert.ok(t.db.prepare("SELECT 1 FROM events WHERE kind='drain.cancel'").get());
});

test("expiry: 30 min after the deadline the drain cancels itself and re-admits, audited", async () => {
  const t = mk();
  t.add("a");
  const a = new Fake(); a.isBusy = true;
  t.registry.set("a", a);
  await t.call("POST", { timeoutSec: 60 });
  assert.equal(governor.admit("schedule").ok, false);
  t.wait(60_000 + EXPIRE_MS - 1000);
  assert.equal(isDraining(), true);
  t.wait(2000);
  assert.equal(isDraining(), false);
  assert.equal(governor.admit("schedule").ok, true);
  assert.ok(t.db.prepare("SELECT 1 FROM events WHERE kind='drain.expired'").get());
  assert.equal(a.turns.at(-1), CANCEL_TURN);
});

test("automatic kinds are refused while draining and admitted after cancel; dispatch is not an automatic kind", async () => {
  const t = mk();
  const kinds = ["run_step", "schedule", "continue"];
  for (const k of kinds) assert.equal(governor.admit(k).ok, true);
  await t.call("POST");
  for (const k of kinds) assert.deepEqual(governor.admit(k), { ok: false, reason: DRAIN_REASON });
  assert.equal(governor.admit("task_dispatch").ok, true); // owner action: allowed, the route adds a warning
  await t.call("DELETE");
  for (const k of kinds) assert.equal(governor.admit(k).ok, true);
});

const ITEM = "11111111-1111-4111-8111-111111111111";
const queued = (t: ReturnType<typeof mk>, state = "queued") =>
  t.db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, created_at, updated_at) VALUES (?,'p','t','gone','main',?,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run(ITEM, state);
const itemState = (t: ReturnType<typeof mk>) => (t.db.prepare("SELECT state FROM merge_queue").get() as { state: string }).state;

test("merge queue: a queued item stays queued while draining and proceeds after cancel", async () => {
  const t = mk();
  queued(t);
  await t.call("POST");
  kick({ db: t.db, registry: t.registry }, "p");
  await sleep(100);
  assert.equal(itemState(t), "queued");
  await t.call("DELETE");
  await waitFor(() => itemState(t) !== "queued"); // picked up (it bounces: its session is gone)
});

test("DELETE while a merge item is mid-flight leaves it alone", async () => {
  const t = mk();
  queued(t, "testing");
  await t.call("POST");
  assert.equal((await t.get()).work[0].kind, "merge");
  await t.call("DELETE");
  assert.equal(itemState(t), "testing");
});

// ---- real engines ------------------------------------------------------------------------------------

function seeded(t: ReturnType<typeof mk>, cwd: string) {
  t.add("s1");
  t.db.prepare("UPDATE sessions SET model = NULL WHERE id = 's1'").run();
  return cwd;
}
const handoffDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "drain-roll-"));
  mkdirSync(join(dir, "docs/handoffs"), { recursive: true });
  writeFileSync(join(dir, "docs/handoffs/2026-12-17-x.md"), "# Handoff");
  return dir;
};

// Echoes every turn; `holds` makes a turn wait on a gate before it answers (matched by its text).
function fakeQuery(seen: string[], holds: [RegExp, Promise<void>][] = [], afterResult?: Promise<void>) {
  return (params: { prompt: AsyncIterable<any>; options: any }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "old-id", model: "claude-x" };
      for await (const m of params.prompt) {
        const text = typeof m.message.content === "string" ? m.message.content : "";
        seen.push(text);
        if (text === "/clear") {
          yield { type: "conversation_reset", session_id: "old-id", new_conversation_id: "conv-new", trigger: "clear" };
          yield { type: "system", subtype: "init", session_id: "resumable-id", model: "claude-x" };
          yield { type: "result", subtype: "success", total_cost_usd: 0, num_turns: 0, result: "" };
          continue;
        }
        yield { type: "stream_event", event: { type: "message_start" } }; // the real SDK begins every queued turn like this
        await holds.find(([re]) => re.test(text))?.[1];
        const out = text.startsWith("Write a Handoff") ? "Done. `docs/handoffs/2026-12-17-x.md`" : `ok: ${text.slice(0, 20)}`;
        yield { type: "assistant", message: { content: [{ type: "text", text: out }] } };
        yield { type: "result", subtype: "success", total_cost_usd: 0 };
        if (afterResult && /^work/.test(text)) await afterResult;
      }
    })();
}

test("BUG 1: a drain during a handoff rollover waits for it; the rollover completes and the conversation resumes", async () => {
  const t = mk();
  const dir = seeded(t, handoffDir());
  const seen: string[] = [];
  const handoffGate = gate();
  const resumeGate = gate();
  const ws = fakeWs();
  const s = new ClaudeSession(t.db, "s1", dir, fakeQuery(seen, [[/^Write a Handoff/, handoffGate.p], [/^Read docs/, resumeGate.p]]) as any);
  s.attach(ws);
  s.start();
  t.registry.set("s1", s);
  assert.equal(s.rollover(), "started");
  await waitFor(() => seen.length === 1);
  assert.equal(s.rollingOver(), true);
  await t.call("POST");
  t.wait(2000);
  assert.equal(seen.length, 1, "no notice while rolling over");
  assert.equal(await t.state("s1"), "busy");
  handoffGate.open();
  await waitFor(() => seen.length === 3); // handoff, /clear, resume: nothing in between
  assert.equal(seen[1], "/clear");
  assert.match(seen[2], /^Read docs\/handoffs/);
  assert.ok(!ws.frames.some((f: any) => f.t === "error"), JSON.stringify(ws.frames.filter((f: any) => f.t === "error")));
  assert.equal(s.claudeSessionId, "resumable-id");
  assert.equal(s.rollingOver(), false);
  t.wait(2000); // the resume turn is running: now the ticker sends the notice
  resumeGate.open();
  await waitFor(() => seen.includes(DRAIN_TURN));
  assert.equal(seen.filter((x) => x === DRAIN_TURN).length, 1);
  s.stop();
});

test("BUG 2: ready stays false across the gap between a result and the queued notice", async () => {
  const t = mk();
  seeded(t, "/tmp");
  const seen: string[] = [];
  const turn1 = gate();
  const gap = gate();
  const notice = gate();
  const s = new ClaudeSession(t.db, "s1", "/tmp", fakeQuery(seen, [[/^work/, turn1.p], [/^\[Notice from VibeMobile/, notice.p]], gap.p) as any);
  s.start();
  t.registry.set("s1", s);
  s.pushUser("work");
  await waitFor(() => seen.length === 1);
  await t.call("POST"); // the notice queues behind the running turn
  turn1.open();
  await waitFor(() => !s.busy()); // result arrived; the queued notice has not started
  assert.equal(seen.length, 1);
  t.wait(2000);
  assert.equal(s.busy(), false);
  assert.equal((await t.get()).ready, false);
  t.wait(10_000);
  const g = await t.get();
  assert.deepEqual([g.ready, g.sessions[0].state], [false, "busy"]);
  gap.open();
  await waitFor(() => seen.includes(DRAIN_TURN));
  t.wait(2000); // a tick sees the notice's turn running
  assert.equal((await t.get()).ready, false);
  notice.open();
  await waitFor(() => !s.busy());
  t.wait(2000);
  t.wait(SAFE_MS);
  assert.equal((await t.get()).ready, true);
  s.stop();
});

test("BUG 3: a running native session is busy, not safe; safe once idle long enough", async () => {
  const t = mk();
  t.add("s1");
  const g = gate();
  const stream = () => ({
    fullStream: (async function* () {
      await g.p;
      yield { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 1, outputTokens: 1 } };
    })(),
    response: Promise.resolve({ messages: [{ role: "assistant" as const, content: "reply" }] }),
  });
  const s = new NativeSession(t.db, "s1", "/tmp", "ollama:gpt-4o", stream as any);
  t.registry.set("s1", s);
  assert.equal(s.busy(), false);
  s.pushUser("hi");
  assert.equal(s.busy(), true);
  await t.call("POST");
  assert.equal(await t.state("s1"), "busy");
  assert.deepEqual(s.busy() && (await t.get()).ready, false);
  g.open();
  await waitFor(() => !s.busy());
  t.wait(2000);
  assert.equal(await t.state("s1"), "busy");
  t.wait(UNCONFIRMED_SAFE_MS);
  assert.equal(await t.state("s1"), "safe");
  s.stop();
});

test("background tasks that outlive a turn keep the session unsafe (checked with a fake SDK message only)", async () => {
  const t = mk();
  seeded(t, "/tmp");
  const bg = gate();
  const q = (params: { prompt: AsyncIterable<any> }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "x", model: "m" };
      yield { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "shell", description: "d" }, { task_id: "a1", task_type: "w", description: "d", ambient: true }] };
      await bg.p;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [] };
      for await (const _ of params.prompt) void _;
    })();
  const s = new ClaudeSession(t.db, "s1", "/tmp", q as any);
  s.start();
  t.registry.set("s1", s);
  await waitFor(() => s.backgroundTasks() === 1); // ambient ones are not counted
  await t.call("POST");
  t.wait(SAFE_MS + 2000);
  assert.equal(await t.state("s1"), "busy");
  bg.open();
  await waitFor(() => s.backgroundTasks() === 0);
  t.wait(2000);
  t.wait(SAFE_MS);
  assert.equal(await t.state("s1"), "safe");
  s.stop();
});

// The notice is confirmed by counting finished turns, so a turn shorter than the ticker interval is not missed.
const resultRows = (t: ReturnType<typeof mk>) => (t.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE role = 'result'").get() as { n: number }).n;

test("two turns ending between ticks (the running one, then the notice's) confirm the notice: safe at 30 s", async () => {
  const t = mk();
  seeded(t, "/tmp");
  const seen: string[] = [];
  const turn1 = gate();
  const s = new ClaudeSession(t.db, "s1", "/tmp", fakeQuery(seen, [[/^work/, turn1.p]]) as any);
  s.start();
  t.registry.set("s1", s);
  s.pushUser("work");
  await waitFor(() => seen.length === 1);
  await t.call("POST"); // the notice queues behind the running turn
  turn1.open();
  await waitFor(() => resultRows(t) === 2); // both ended; no tick ran meanwhile
  t.wait(2000);
  t.wait(SAFE_MS - 1000);
  assert.equal(await t.state("s1"), "busy");
  t.wait(1000);
  assert.equal(await t.state("s1"), "safe");
  s.stop();
});

test("one turn ending after a notice (absorbed into it) stays unconfirmed: safe only at 120 s", async () => {
  const t = mk();
  seeded(t, "/tmp");
  const seen: string[] = [];
  const q = (params: { prompt: AsyncIterable<any> }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "x", model: "m" };
      const input = params.prompt[Symbol.asyncIterator]();
      seen.push((await input.next()).value.message.content);
      yield { type: "stream_event", event: { type: "message_start" } };
      seen.push((await input.next()).value.message.content); // the notice, folded into the running turn
      yield { type: "result", subtype: "success", total_cost_usd: 0 };
      await input.next();
    })();
  const s = new ClaudeSession(t.db, "s1", "/tmp", q as any);
  s.start();
  t.registry.set("s1", s);
  s.pushUser("work");
  await waitFor(() => seen.length === 1);
  await t.call("POST");
  await waitFor(() => resultRows(t) === 1);
  assert.deepEqual(seen, ["work", DRAIN_TURN]);
  t.wait(2000);
  t.wait(UNCONFIRMED_SAFE_MS - 1000);
  assert.equal(await t.state("s1"), "busy");
  t.wait(1000);
  assert.equal(await t.state("s1"), "safe");
  s.stop();
});
