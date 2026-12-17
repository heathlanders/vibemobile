// PUT/DELETE /tasks/:id on a run's tasks: the owner may finish or clear a step the run no longer
// owns; the run keeps the ones it still drives. Runs and steps are inserted directly (no workers).

import test from "node:test";
import assert from "node:assert/strict";

process.env.VIBE_CLAUDE_PROJECTS_DIR = "/nonexistent/vibe-test-claude-projects";

import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import type { ClaudeRegistry } from "./claude.js";

async function setup() {
  const db = openDb(":memory:");
  const registry: ClaudeRegistry = new Map();
  const tmux: any = { hasSession: async () => true, createSession: async () => {}, killSession: async () => {} };
  const app = await buildApp(db, tmux, registry, (() => (async function* () {})()) as any);
  const { token } = (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })).json();
  const auth = { authorization: `Bearer ${token}` };
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p1','/tmp/none','p','unknown')").run();
  const run = (id: string, state: string) =>
    db.prepare("INSERT INTO runs (id, project_id, orchestrator_session_id, title, state, created_at, updated_at) VALUES (?, 'p1', 'orch', 'R', ?, 'x', 'x')").run(id, state);
  const stepTask = (id: string, runId: string, stepState: string, state: string, deps: string[] = []) =>
    db
      .prepare("INSERT INTO tasks (id, project_id, title, state, deps, run_id, step_key, step_state, created_at, updated_at) VALUES (?, 'p1', ?, ?, ?, ?, ?, ?, 'x', 'x')")
      .run(id, `step ${id}`, state, JSON.stringify(deps), runId, id, stepState);
  const put = (id: string, payload: object) => app.inject({ method: "PUT", url: `/tasks/${id}`, headers: auth, payload });
  const del = (id: string) => app.inject({ method: "DELETE", url: `/tasks/${id}`, headers: auth });
  const row = (id: string) => db.prepare("SELECT state, step_state FROM tasks WHERE id = ?").get(id) as { state: string; step_state: string } | undefined;
  const audit = (action: string) => db.prepare("SELECT detail FROM events WHERE kind = ?").all(action).map((r: any) => r.detail);
  return { db, run, stepTask, put, del, row, audit };
}

test("a completed run step in review can be marked done; the step stays completed", async () => {
  const s = await setup();
  s.run("r1", "running");
  s.stepTask("a", "r1", "completed", "review");
  const res = await s.put("a", { state: "done" });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().state, "done");
  assert.deepEqual(s.row("a"), { state: "done", step_state: "completed" });
  assert.deepEqual(s.audit("task.update"), ["a:done"]);
  assert.equal((s.db.prepare("SELECT state FROM runs WHERE id='r1'").get() as any).state, "running", "run untouched");
});

test("a finished run's tasks can be marked done (from review) and deleted", async () => {
  const s = await setup();
  s.run("r1", "failed");
  s.stepTask("a", "r1", "completed", "review");
  s.stepTask("b", "r1", "failed", "ready");
  s.stepTask("c", "r1", "skipped", "ready", ["b"]);
  assert.equal((await s.put("a", { state: "done" })).statusCode, 200);
  const notReview = await s.put("b", { state: "done" });
  assert.equal(notReview.statusCode, 409);
  assert.match(notReview.json().error, /only a task in review/);
  for (const id of ["a", "b", "c"]) assert.equal((await s.del(id)).statusCode, 204);
  assert.equal(s.row("b"), undefined);
  assert.deepEqual(s.audit("task.delete").sort(), ["a", "b", "c"]);
});

test("steps a running run still drives stay locked with a clear message", async () => {
  const s = await setup();
  s.run("r1", "running");
  s.stepTask("run", "r1", "running", "running");
  s.stepTask("wait", "r1", "waiting", "ready", ["run"]);
  s.stepTask("ver", "r1", "verifying", "review");
  for (const [id, msg] of [["run", /still running/], ["wait", /waiting to start/], ["ver", /being verified/]] as const) {
    for (const res of [await s.put(id, { state: "done" }), await s.del(id)]) {
      assert.equal(res.statusCode, 409, res.body);
      assert.match(res.json().error, msg);
    }
  }
  assert.ok(s.row("run") && s.row("wait") && s.row("ver"), "nothing deleted");
});

test("a running run's completed or failed step is deletable only when no live step depends on it", async () => {
  const s = await setup();
  s.run("r1", "running");
  s.stepTask("a", "r1", "completed", "review");
  s.stepTask("f", "r1", "failed", "ready");
  s.stepTask("b", "r1", "running", "running", ["a"]);
  const held = await s.del("a");
  assert.equal(held.statusCode, 409);
  assert.match(held.json().error, /still depend on this one/);
  assert.equal((await s.del("f")).statusCode, 204);
  // A failed step cannot be marked done while its run runs.
  s.stepTask("g", "r1", "failed", "review");
  assert.equal((await s.put("g", { state: "done" })).statusCode, 409);
});

test("a run's task still cannot be edited or reset to ready", async () => {
  const s = await setup();
  s.run("r1", "done");
  s.stepTask("a", "r1", "completed", "review");
  for (const payload of [{ state: "ready" }, { title: "x" }, { title: "x", state: "done" }]) {
    const res = await s.put("a", payload);
    assert.equal(res.statusCode, 409, res.body);
    assert.match(res.json().error, /only be marked done or deleted/);
  }
});
