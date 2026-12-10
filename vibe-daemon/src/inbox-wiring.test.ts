// Engine -> inbox wiring (ADR 0033): the default notify seam writes rows, and prompts that
// settle (answered, cancelled, stop(), auto-allow flush) mark them done. Real notify path,
// no devices paired so nothing is sent.

import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./db.js";
import { ClaudeSession } from "./claude.js";
import { NativeSession } from "./native.js";
import { notifySession, resolveStaleOnStartup, notify } from "./inbox.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error("timed out");
}

function seedDb() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", "/tmp", "p", "unknown");
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at) VALUES (?,?,?,?,?)").run("s1", "p1", "claude", "live", new Date().toISOString());
  return db;
}
const rowOf = (db: any, kind: string) => db.prepare("SELECT count, done_at, project_id FROM inbox WHERE kind = ?").get(kind) as { count: number; done_at: string | null; project_id: string | null } | undefined;

const ask = (id: string) => ["AskUserQuestion", { questions: [{ question: `Pick ${id}?`, header: "P", multiSelect: false, options: [{ label: "A", description: "" }] }] }, { toolUseID: id }] as const;

// A fake SDK that raises the given tool calls at once and never finishes the turn.
function fakeQuery(calls: (readonly [string, any, any])[]) {
  return (params: { prompt: AsyncIterable<any>; options: any }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "c1", model: "claude-x" };
      await params.prompt[Symbol.asyncIterator]().next();
      void Promise.all(calls.map(([n, i, o]) => params.options.canUseTool(n, i, o)));
      await new Promise(() => {}); // hold the turn open
    })();
}

test("claude: two questions stack on one row; it is done only after both are settled", async () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery([ask("a"), ask("b")]) as any, 300);
  s.start();
  s.pushUser("hi");
  await waitFor(() => s.pending().dialogs.length === 2);
  assert.equal(rowOf(db, "question")!.count, 2);
  assert.equal(rowOf(db, "question")!.project_id, "p1");
  const [d1, d2] = s.pending().dialogs as any[];
  s.onDialogResponse(d1.dialogId, true, { answers: { "Pick a?": "A" } });
  assert.equal(rowOf(db, "question")!.done_at, null, "one still waiting");
  s.onDialogResponse(d2.dialogId, false, null); // cancelled
  assert.ok(rowOf(db, "question")!.done_at, "both settled");
  s.stop();
});

test("claude: stop() cancels a waiting question and denies a waiting permission, both rows go done", async () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery([ask("a"), ["Read", { file_path: "x" }, { toolUseID: "r1" }]]) as any, 300);
  s.setAutoAllow(false);
  s.start();
  s.pushUser("hi");
  await waitFor(() => s.pending().dialogs.length === 1 && s.pending().permissions.length === 1);
  assert.equal(rowOf(db, "question")!.done_at, null);
  assert.equal(rowOf(db, "permission")!.done_at, null);
  s.stop();
  assert.ok(rowOf(db, "question")!.done_at, "stop() cancels the dialog");
  assert.ok(rowOf(db, "permission")!.done_at, "stop() denies via resolveAllDenied");
});

test("claude: switching to auto-allow flushes waiting permissions and settles the row", async () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery([["Read", { file_path: "x" }, { toolUseID: "r1" }]]) as any, 300);
  s.setAutoAllow(false);
  s.start();
  s.pushUser("hi");
  await waitFor(() => s.pending().permissions.length === 1);
  assert.equal(rowOf(db, "permission")!.done_at, null);
  s.setAutoAllow(true);
  assert.ok(rowOf(db, "permission")!.done_at);
  s.stop();
});

test("native: a waiting permission writes a row; answering it settles the row", async () => {
  const db = seedDb();
  const s = new NativeSession(db, "s1", "/tmp", "openai:gpt-4o", (() => ({})) as any, undefined, 300);
  const gate = (s as any).gate;
  gate.setAutoAllow(false);
  const p = gate.request("read_file", { path: "x" }, { toolUseID: "n1" });
  assert.equal(rowOf(db, "permission")!.done_at, null);
  gate.onPermission("n1", true);
  await p;
  assert.ok(rowOf(db, "permission")!.done_at);
  s.stop();
});

test("session-level notifySession: permission pushes with the exact payload, done does not", () => {
  const db = seedDb();
  const sent: any[] = [];
  const send = (_d: unknown, data: Record<string, string>, ttl: number) => void sent.push({ data, ttl });
  notifySession(db, "permission", "s1", send);
  notifySession(db, "done", "s1", send);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].data.type, "permission");
  assert.equal(sent[0].data.targetId, "s1");
  assert.equal(sent[0].ttl, 120_000);
});

test("startup cleanup: session permission/question rows go done, cli_* and merge rows stay", () => {
  const db = seedDb();
  const noPush = () => {};
  for (const kind of ["permission", "question", "cli_permission", "cli_question", "done"] as const) {
    notify(db, { kind, projectId: "p1", target: { kind: "session", id: "s1" } }, noPush);
  }
  notify(db, { kind: "permission", projectId: null, target: { kind: "merge", id: "m1" } }, noPush);
  assert.equal(resolveStaleOnStartup(db), 2);
  const open = (db.prepare("SELECT kind, target_kind FROM inbox WHERE done_at IS NULL ").all() as any[]).map((r) => `${r.target_kind}:${r.kind}`).sort();
  assert.deepEqual(open, ["merge:permission", "session:cli_permission", "session:cli_question", "session:done"]);
});
