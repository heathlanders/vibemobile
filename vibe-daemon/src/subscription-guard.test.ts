// Subscription-only guard (ADR 0037): the init-frame kill switch and its wiring into the one-shot
// SDK queries (titler, prompt-improve, verify reviewers). Fake query functions; no real CLI, no spend.

import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./db.js";
import { blockedKeySource, guardQuery, API_KEY_ALERT_TARGET } from "./subscription-guard.js";
import { refineTitle } from "./titler.js";
import { improvePrompt } from "./prompt-improve.js";
import { reviewerOptions } from "./verify.js";
import { MODEL_KEY_VARS } from "./gateway.js";

const KEY_SOURCES = ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key", "user", "project", "org", "temporary", "oauth"];
const init = (apiKeySource?: unknown) => ({ type: "system", subtype: "init", session_id: "c1", ...(apiKeySource === undefined ? {} : { apiKeySource }) });

// Every model key set in process.env while `fn` runs, so a test can see the child env drop them.
async function withKeys(fn: () => Promise<void>) {
  const saved = Object.fromEntries(MODEL_KEY_VARS.map((k) => [k, process.env[k]]));
  for (const k of MODEL_KEY_VARS) process.env[k] = "fake-value";
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function seedDb() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", "/tmp/vibemobile", "p", "unknown");
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, title, title_auto) VALUES (?,?,?,?,?,?,?)").run("s1", "p1", "claude", "live", new Date().toISOString(), "vibemobile · heuristic", 1);
  return db;
}
const alerts = (db: ReturnType<typeof openDb>) => db.prepare("SELECT * FROM inbox WHERE kind = 'system_alert'").all() as any[];
const audits = (db: ReturnType<typeof openDb>) => (db.prepare("SELECT detail FROM events WHERE kind = 'session.blocked_api_key'").all() as any[]).map((r) => r.detail);

// A one-shot fake: init with `source`, then a successful result. Captures options.
function oneShot(source: string, result: unknown = "Fix the thing") {
  const calls: any[] = [];
  const fn = (p: { prompt: any; options: any }) => {
    calls.push(p.options);
    return (async function* () {
      yield init(source);
      yield { type: "result", subtype: "success", result, structured_output: result, total_cost_usd: 0 };
    })();
  };
  return { fn, calls };
}

test("blockedKeySource: only a non-subscription init frame is blocked", () => {
  assert.equal(blockedKeySource(init("none")), null);
  for (const s of KEY_SOURCES) assert.equal(blockedKeySource(init(s)), s);
  assert.equal(blockedKeySource(init(undefined)), null, "a frame without the field passes (test fakes)");
  assert.equal(blockedKeySource(init(42)), "unknown");
  assert.equal(blockedKeySource(init("sk-ant\n" + "x".repeat(100)))!.length <= 40, true, "clipped, never a long value");
  assert.equal(blockedKeySource({ type: "result", apiKeySource: "ANTHROPIC_API_KEY" }), null);
  assert.equal(blockedKeySource(null), null);
});

test("guardQuery passes the subscription through and stops on any other source", async () => {
  for (const s of KEY_SOURCES) {
    const db = seedDb();
    let aborted = 0;
    const got: any[] = [];
    await assert.rejects(async () => {
      for await (const m of guardQuery(oneShot(s).fn({ prompt: "", options: {} }), () => aborted++, db, "test:1")) got.push(m);
    }, /subscription only/);
    assert.equal(aborted, 1);
    assert.deepEqual(got, [], "no message, not even init, reaches the caller");
    assert.equal(alerts(db).length, 1);
    assert.equal(alerts(db)[0].target_id, API_KEY_ALERT_TARGET);
    assert.deepEqual(audits(db), [`test:1:${s}`]);
  }
  const db = seedDb();
  const got: any[] = [];
  for await (const m of guardQuery(oneShot("none").fn({ prompt: "", options: {} }), () => assert.fail("aborted"), db, "test:1")) got.push(m);
  assert.equal(got.length, 2);
  assert.equal(alerts(db).length, 0);
});

test("titler: scrubbed env; a keyed source stops the call, keeps the heuristic, alerts once", async () => {
  await withKeys(async () => {
    const db = seedDb();
    const ok = oneShot("none");
    await refineTitle(db, "s1", "/tmp/vibemobile", "fix the thing please", () => {}, ok.fn);
    for (const k of MODEL_KEY_VARS) assert.equal(ok.calls[0].env[k], undefined, k);
    assert.equal((db.prepare("SELECT title FROM sessions WHERE id = 's1'").get() as any).title, "vibemobile · Fix the thing");

    const db2 = seedDb();
    const bad = oneShot("ANTHROPIC_API_KEY");
    const frames: any[] = [];
    await refineTitle(db2, "s1", "/tmp/vibemobile", "fix the thing please", (f) => frames.push(f), bad.fn);
    assert.equal(bad.calls[0].abortController.signal.aborted, true);
    assert.deepEqual(frames, []);
    assert.equal((db2.prepare("SELECT title FROM sessions WHERE id = 's1'").get() as any).title, "vibemobile · heuristic");
    assert.equal(alerts(db2).length, 1);
    assert.deepEqual(audits(db2), ["titler:s1:ANTHROPIC_API_KEY"]);
  });
});

test("prompt-improve: scrubbed env; a keyed source throws, aborts and alerts once", async () => {
  await withKeys(async () => {
    const ok = oneShot("none", "Better prompt");
    assert.equal(await improvePrompt("do it", "/tmp", ok.fn), "Better prompt");
    for (const k of MODEL_KEY_VARS) assert.equal(ok.calls[0].env[k], undefined, k);

    const db = seedDb();
    const bad = oneShot("apiKeyHelper", "Better prompt");
    await assert.rejects(improvePrompt("do it", "/tmp", bad.fn, "improve", db), /subscription only/);
    assert.equal(bad.calls[0].abortController.signal.aborted, true);
    assert.equal(alerts(db).length, 1);
    assert.deepEqual(audits(db), ["prompt-improve:apiKeyHelper"]);
  });
});

test("verify reviewers run on the scrubbed env", async () => {
  await withKeys(async () => {
    const env = reviewerOptions({ worktree: "/tmp/w", projectPath: "/tmp/p" }, "sys", {}, 1, new AbortController()).env as NodeJS.ProcessEnv;
    for (const k of MODEL_KEY_VARS) assert.equal(env[k], undefined, k);
    assert.equal(env.PATH, process.env.PATH);
  });
});
