// Subscription-only guard (ADR 0037): the init-frame kill switch and its wiring into the one-shot
// SDK queries (titler, prompt-improve, verify reviewers). Fake query functions; no real CLI, no spend.

import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { openDb } from "./db.js";
import { accountProblem, blockedKeySource, checkAccount, guardQuery, guardedOneShot, API_KEY_ALERT_TARGET, PROCESS_DIED } from "./subscription-guard.js";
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
  assert.equal(blockedKeySource(init(undefined), true), "missing", "the real SDK: a frame without the field is blocked");
  assert.equal(blockedKeySource(init(42)), "unknown");
  assert.equal(blockedKeySource(init("sk-ant\n" + "x".repeat(100))), "unknown", "only allowlisted labels, never the value");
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

// Account shapes seen on the box (SDK 0.3.291, see subscription-guard.ts).
const SUB = { apiProvider: "firstParty", subscriptionType: "Claude Max", email: "user@example.com" };
const BEARER = { apiProvider: "firstParty", tokenSource: "ANTHROPIC_AUTH_TOKEN" };
const KEYED = { apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "claude.ai" };

test("accountProblem: only a first-party subscription passes; gateway mode checks the key source only", () => {
  assert.equal(accountProblem(SUB, false), null);
  assert.equal(accountProblem({ ...SUB, apiKeySource: "none" }, false), null);
  assert.equal(accountProblem(BEARER, false), "no subscription");
  assert.equal(accountProblem({ ...BEARER, subscriptionType: "  " }, false), "no subscription");
  assert.equal(accountProblem(KEYED, false), "ANTHROPIC_API_KEY");
  assert.equal(accountProblem({ ...SUB, apiKeySource: "apiKeyHelper" }, false), "apiKeyHelper");
  for (const p of ["bedrock", "vertex", "foundry", "anthropicAws", "anthropicGoogleCloud", "mantle", "gateway"]) {
    assert.equal(accountProblem({ ...SUB, apiProvider: p }, false), `provider ${p}`);
  }
  assert.equal(accountProblem({ ...SUB, apiProvider: "sk-ant-x" }, false), "provider unknown");
  assert.equal(accountProblem({ ...SUB, apiKeySource: "sk-ant-x" }, false), "unknown");
  assert.equal(accountProblem(null, false), "provider unknown");
  // Gateway mode: a bearer token to the loopback gateway is the design; a key source is still blocked.
  assert.equal(accountProblem(BEARER, true), null);
  assert.equal(accountProblem(KEYED, true), "ANTHROPIC_API_KEY");
});

test("checkAccount: fakes without accountInfo pass; the real SDK without it, or a failing call, is blocked", async () => {
  assert.equal(await checkAccount({}, false), null);
  assert.equal(await checkAccount({}, true), "account unknown");
  assert.equal(await checkAccount({ accountInfo: async () => { throw new Error("boom"); } }, false), "account unknown");
  assert.equal(await checkAccount({ accountInfo: async () => BEARER }, false), "no subscription");
  assert.equal(await checkAccount({ accountInfo: async () => SUB }, true), null);
});

test("checkAccount: the CLI process dying is PROCESS_DIED, not an account finding", async () => {
  for (const msg of ["Claude Code process terminated by signal SIGTERM", "Claude Code process exited with code 143"]) {
    assert.equal(await checkAccount({ accountInfo: async () => { throw new Error(msg); } }, true), PROCESS_DIED);
  }
  // Anything else still fails closed.
  assert.equal(await checkAccount({ accountInfo: async () => { throw new Error("ProcessTransport is not ready for writing"); } }, true), "account unknown");
});

// A one-shot fake shaped like the real SDK: accountInfo() at startup, then it reads the prompt stream.
function realShaped(account: unknown, source: string | null = "none") {
  const seen = { pulled: [] as any[], options: null as any };
  const fn = (p: { prompt: any; options: any }) => {
    seen.options = p.options;
    const gen = (async function* () {
      for await (const m of p.prompt) {
        seen.pulled.push(m);
        yield init(source ?? undefined);
        yield { type: "result", subtype: "success", result: "ok", total_cost_usd: 0 };
      }
    })();
    return Object.assign(gen, { accountInfo: async () => account });
  };
  return { fn, seen };
}

test("guardedOneShot (real SDK): the prompt is sent only after the account check passed", async () => {
  const ok = realShaped(SUB);
  const got: any[] = [];
  const opts = { abortController: new AbortController() };
  for await (const m of guardedOneShot(ok.fn, { prompt: "title this", options: opts }, seedDb(), "t:1", true)) got.push(m);
  assert.deepEqual(ok.seen.pulled.map((m) => m.message), [{ role: "user", content: "title this" }]);
  assert.equal(got.at(-1).type, "result");

  for (const [account, label] of [[BEARER, "no subscription"], [KEYED, "ANTHROPIC_API_KEY"], [{ apiProvider: "bedrock" }, "provider bedrock"]] as const) {
    const db = seedDb();
    const bad = realShaped(account);
    let blocked = 0;
    await assert.rejects(async () => {
      for await (const _ of guardedOneShot(bad.fn, { prompt: "x", options: { abortController: new AbortController() } }, db, "t:1", true, () => blocked++));
    }, /subscription only/);
    assert.deepEqual(bad.seen.pulled, [], `${label}: no user message is ever sent`);
    assert.equal(bad.seen.options.abortController.signal.aborted, true);
    assert.equal(blocked, 1);
    assert.deepEqual(audits(db), [`t:1:${label}`]);
    assert.equal(alerts(db).length, 1);
  }

  // Init without apiKeySource on the real SDK: blocked (fail closed), after the one request it rode on.
  const db = seedDb();
  const missing = realShaped(SUB, null);
  await assert.rejects(async () => {
    for await (const _ of guardedOneShot(missing.fn, { prompt: "x", options: { abortController: new AbortController() } }, db, "t:1", true));
  }, /subscription only/);
  assert.deepEqual(audits(db), ["t:1:missing"]);
});

test("guardedOneShot: a timeout during the account check is not reported as a finding", async () => {
  const db = seedDb();
  const ac = new AbortController();
  const fn = (_: any) => Object.assign((async function* () {})(), { accountInfo: () => new Promise((_, rej) => ac.signal.addEventListener("abort", () => rej(new Error("aborted")))) });
  setTimeout(() => ac.abort(), 5);
  await assert.rejects(async () => {
    for await (const _ of guardedOneShot(fn, { prompt: "x", options: { abortController: ac } }, db, "t:1", true));
  }, /aborted/);
  assert.deepEqual(audits(db), []);
  assert.equal(alerts(db).length, 0);
});

test("guardedOneShot: the CLI dying during the account check throws, sends nothing, reports no finding", async () => {
  const db = seedDb();
  const seen = { pulled: 0 };
  const fn = (p: { prompt: any }) =>
    Object.assign(
      (async function* () { for await (const _ of p.prompt) seen.pulled++; })(),
      { accountInfo: async () => { throw new Error("Claude Code process terminated by signal SIGTERM"); } },
    );
  let blocked = 0;
  await assert.rejects(async () => {
    for await (const _ of guardedOneShot(fn, { prompt: "x", options: { abortController: new AbortController() } }, db, "t:1", true, () => blocked++));
  }, /process died/);
  assert.equal(seen.pulled, 0);
  assert.equal(blocked, 0); // not a finding: the caller handles it as a crash (verify.ts retries)
  assert.deepEqual(audits(db), []);
  assert.equal(alerts(db).length, 0);
});

test("verify reviewers run on the scrubbed env", async () => {
  await withKeys(async () => {
    const env = reviewerOptions({ worktree: mkdtempSync(join(tmpdir(), "w-")), projectPath: mkdtempSync(join(tmpdir(), "p-")) }, "sys", {}, 1, new AbortController()).env as NodeJS.ProcessEnv;
    for (const k of MODEL_KEY_VARS) assert.equal(env[k], undefined, k);
    assert.equal(env.PATH, process.env.PATH);
  });
});
