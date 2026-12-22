// The pairing guard (security.md #48): commands and writes that could pair a device always reach the
// phone. Real ClaudeSession + PermissionGate with a fake SDK query; no real engine, port or DB.

import "./test-paths.js";
import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./db.js";
import { ClaudeSession } from "./claude.js";
import { applySettings } from "./settings.js";
import { touchesPairing } from "./pairing-guard.js";

const PORT = 4999; // never the daemon's real port
process.env.PORT = String(PORT);
delete process.env.VIBE_DB;

const bash = (command: unknown) => touchesPairing("Bash", { command }, PORT);

test("commands that could pair a device are guarded", () => {
  for (const c of [
    "npm run pair:new",
    "cd vibe-daemon && npm run 'pair:new'",
    "npm run pa\\ir:new",
    "npm run pair:\\\nnew",
    "npx tsx src/gen-pairing-code.ts",
    `node -e "require('./auth.js').createPairingCode(db)"`,
    "curl -H 'Authorization: Bearer x' -X POST https://box.tailnet.ts.net/devices/pairing-code",
    `sqlite3 x.db "INSERT INTO PAIRING_CODES VALUES ('a','b',0)"`,
    `sqlite3 vibe.db "INSERT INTO devices VALUES (1)"`,
    "cp /tmp/x ~/data/vibe.db",
    `curl -X POST http://127.0.0.1:${PORT}/pair -d '{"code":"1"}'`,
    `curl localhost:${PORT}/pair`,
    `curl http://[::1]:${PORT}/devices`,
    `curl http://0.0.0.0:${PORT}/`,
    `curl "http://local"host:${PORT}/pair`,
    `nc 127.0.0.1 ${PORT}`,
    `exec 3<>/dev/tcp/127.0.0.1/${PORT}`,
    `node -e "require('http').request({host:'127.0.0.1', port: ${PORT}, path:'/pair', method:'POST'}).end()"`,
    `curl -X POST http://127.0.0.1:${PORT}/health`,
    `curl -sd x http://127.0.0.1:${PORT}/health`,
    `curl --request-target /pair http://127.0.0.1:${PORT}/health`,
    `curl --json '{}' http://127.0.0.1:${PORT}/health`,
    `curl http://127.0.0.1:${PORT}/health/../pair`,
    `curl http://127.0.0.1:${PORT}/health{,/../pair}`,
    `curl http://127.0.0.1:${PORT}/health http://127.0.0.1:${PORT}/pair`,
    `curl http://127.0.0.1:${PORT}/health; curl http://127.0.0.1:${PORT}/pair`,
    `python3 -c "urlopen('http://127.0.0.1:${PORT}/health')"`,
    "x".repeat(64 * 1024 + 1),
  ]) assert.equal(bash(c), true, c.slice(0, 200));
  assert.equal(bash(undefined), true);
  assert.equal(bash(["ls"]), true);
  assert.equal(touchesPairing("Bash", undefined, PORT), true);
  assert.equal(touchesPairing("Monitor", { command: "npm run pair:new" }, PORT), true);
});

test("ordinary commands are not guarded", () => {
  for (const c of [
    "git status && git diff",
    "git commit -m 'fix: pairing screen'",
    "git log --oneline -20",
    "npm test",
    "npm ci --include=dev && npm test",
    "make test",
    "npx tsx --test src/auth.test.ts",
    "grep -rn authenticate src/",
    "grep -rn pairing app/lib",
    `grep -rn ${PORT} src`,
    "curl http://127.0.0.1:3000/pair",
    "curl -X POST localhost:11434/api/generate -d '{}'",
    `curl http://127.0.0.1:${PORT}0/x`,
    `curl http://127.0.0.1:${PORT}/health`,
    `curl -s localhost:${PORT}/health | jq .ok`,
    `curl -sf "http://localhost:${PORT}/health" 2>&1`,
    `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:${PORT}/health`,
    `until curl -sf localhost:${PORT}/health; do sleep 1; done`,
    `wget -qO- http://127.0.0.1:${PORT}/health`,
    `curl -s http://127.0.0.1:${PORT}/health && git commit -F msg.txt`,
  ]) assert.equal(bash(c), false, c);
  assert.equal(touchesPairing("Monitor", { ws: { url: "wss://example.com" } }, PORT), false);
  assert.equal(touchesPairing("Read", { file_path: "/data/vibe.db" }, PORT), false);
});

test("file tools are guarded on the DB and its -wal/-shm, including a configured VIBE_DB", () => {
  for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) {
    const key = tool === "NotebookEdit" ? "notebook_path" : "file_path";
    for (const f of ["vibe.db", "/x/vibe.db", "/x/vibe.db-wal", "/x/vibe.db-shm"]) {
      assert.equal(touchesPairing(tool, { [key]: f }, PORT), true, `${tool} ${f}`);
    }
    assert.equal(touchesPairing(tool, { [key]: "/x/db.ts" }, PORT), false);
  }
  process.env.VIBE_DB = "/var/lib/x/prod.sqlite";
  try {
    assert.equal(touchesPairing("Write", { file_path: "/elsewhere/prod.sqlite-wal" }, PORT), true);
    assert.equal(bash("sqlite3 /var/lib/x/prod.sqlite .tables"), true);
  } finally {
    delete process.env.VIBE_DB;
  }
});

// ---- ClaudeSession ----------------------------------------------------------------------

const PAIR = { command: "npm run pair:new" };

function fakeWs() {
  const frames: any[] = [];
  return { OPEN: 1, readyState: 1, frames, send: (s: string) => frames.push(JSON.parse(s)), on() {}, ping() {}, terminate() {}, close() {} } as any;
}

// A started session on a fake SDK; `options` is what the SDK was given (canUseTool, hooks).
function session(mode: "ask" | "auto" | "plan", o: { origin?: string; timeoutMs?: number; heavy?: unknown } = {}) {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p1','/tmp','p','unknown')").run();
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, origin) VALUES ('s1','p1','claude','live',?,?)").run(
    new Date().toISOString(),
    o.origin ?? null,
  );
  let options: any;
  const fn = (params: any) => {
    options = params.options;
    const gen: any = (async function* () {
      await params.prompt[Symbol.asyncIterator]().next();
    })();
    gen.setPermissionMode = async () => {};
    return gen;
  };
  const s = new ClaudeSession(db, "s1", "/tmp", fn as any, o.timeoutMs ?? 5000, null, mode);
  s.notify = () => {};
  if (o.heavy) (s as any).heavy = o.heavy;
  const ws = fakeWs();
  s.attach(ws);
  s.start();
  const asked = () => ws.frames.filter((f: any) => f.t === "permission_request").map((f: any) => f.toolUseID as string);
  const call = (input: Record<string, unknown>, toolUseID: string, tool = "Bash") => options.canUseTool(tool, input, { toolUseID }) as Promise<any>;
  const pre = (input: Record<string, unknown>, tool = "Bash", id = "t1") =>
    options.hooks.PreToolUse[0].hooks[0]({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id }) as Promise<any>;
  const events = (kind: string) => db.prepare("SELECT detail FROM events WHERE kind = ?").all(kind) as { detail: string }[];
  return { db, s, options: () => options, asked, call, pre, events };
}

test("every session's PreToolUse hook answers 'ask' for a guarded call, and nothing for an ordinary one outside Ask mode", async () => {
  for (const mode of ["ask", "auto", "plan"] as const) {
    const t = session(mode);
    assert.equal(t.options().hooks.PreToolUse.length, 1);
    const out = await t.pre(PAIR);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.permissionDecision, "ask");
    assert.ok(out.hookSpecificOutput.permissionDecisionReason);
    assert.equal((await t.pre({ file_path: "/x/vibe.db" }, "Write")).hookSpecificOutput.permissionDecision, "ask");
    if (mode !== "ask") assert.deepEqual(await t.pre({ command: "git status" }), {});
    t.s.stop();
  }
});

test("a guarded call asks in Auto mode; an ordinary one does not", async () => {
  const t = session("auto");
  assert.equal((await t.call({ command: "npm test" }, "ok")).behavior, "allow");
  assert.deepEqual(t.asked(), []);
  const p = t.call(PAIR, "g1");
  assert.deepEqual(t.asked(), ["g1"]);
  assert.equal(t.events("permission.guarded").length, 1);
  assert.match(t.events("permission.guarded")[0].detail, /^s1:Bash:npm run pair:new$/);
  t.s.onPermission("g1", false);
  assert.equal((await p).behavior, "deny");
  const q = t.call(PAIR, "g2");
  t.s.onPermission("g2", true);
  assert.equal((await q).behavior, "allow");
  t.s.stop();
});

test("approve_all does not bypass the guard", async () => {
  const t = session("auto");
  assert.equal(applySettings(t.db, { "permissions.approve_all": true }, "d1").ok, true);
  const p = t.call(PAIR, "g1");
  assert.deepEqual(t.asked(), ["g1"]);
  t.s.onPermission("g1", false);
  assert.equal((await p).behavior, "deny");
  t.s.stop();
});

test("switching to Auto flushes waiting requests except a guarded one", async () => {
  const t = session("ask");
  const plain = t.call({ command: "ls" }, "a");
  const guarded = t.call(PAIR, "g");
  let settled = false;
  void guarded.then(() => (settled = true));
  t.s.setAutoAllow(true);
  assert.equal((await plain).behavior, "allow");
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  assert.deepEqual(t.s.pending().permissions.map((r: any) => r.toolUseID), ["g"]);
  t.s.onPermission("g", false);
  assert.equal((await guarded).behavior, "deny");
  t.s.stop();
});

test("an unanswered guarded call is denied on timeout, plan mode included", async () => {
  for (const mode of ["auto", "plan"] as const) {
    const t = session(mode, { timeoutMs: 20 });
    const keepAlive = setTimeout(() => {}, 1000);
    assert.equal((await t.call(PAIR, "g")).behavior, "deny", mode);
    clearTimeout(keepAlive);
    assert.equal(t.events("permission.timeout").length, 1);
    t.s.stop();
  }
});

test("ticket sessions: the plan lock's deny wins; out of plan mode the guard asks", async () => {
  const t = session("plan", { origin: "ticket" });
  assert.equal((await t.pre(PAIR)).hookSpecificOutput.permissionDecision, "deny");
  assert.equal((await t.call(PAIR, "g")).behavior, "deny");
  assert.deepEqual(t.asked(), []);
  t.s.setMode("auto");
  assert.equal((await t.pre(PAIR)).hookSpecificOutput.permissionDecision, "ask");
  t.s.stop();
});

test("a guarded command takes its heavy slot only after it is approved", async () => {
  const slots: string[] = [];
  const released: string[] = [];
  let cancelled = false;
  const heavy = {
    pre: async (input: any) => {
      slots.push(input.tool_input.command);
      return cancelled ? { hookSpecificOutput: { permissionDecision: "deny" } } : {};
    },
    release: (id: string) => released.push(id),
    cancel() {},
  };
  const t = session("auto", { heavy });
  const command = "npm test && npm run pair:new";
  assert.equal((await t.pre({ command })).hookSpecificOutput.permissionDecision, "ask");
  assert.deepEqual(slots, [], "no slot and no wait before approval");
  await t.pre({ command }, "Bash", "g1");
  const denied = t.call({ command }, "g1");
  t.s.onPermission("g1", false);
  await denied;
  assert.deepEqual(slots, []);
  await t.pre({ command }, "Bash", "g2");
  const ok = t.call({ command }, "g2");
  t.s.onPermission("g2", true);
  assert.equal((await ok).behavior, "allow");
  assert.deepEqual(slots, [command]);
  // the wait for a slot was cancelled (interrupt): the command must not run unslotted
  cancelled = true;
  await t.pre({ command }, "Bash", "g3");
  const stopped = t.call({ command }, "g3");
  t.s.onPermission("g3", true);
  assert.equal((await stopped).behavior, "deny");
  // an ordinary command still takes its slot in the hook
  cancelled = false;
  await t.pre({ command: "npm test" });
  assert.deepEqual(slots.at(-1), "npm test");
  t.s.stop();
});

// ---- Ask mode: CLI settings allow rules skip canUseTool, so the hook sends these calls there ----

test("Ask mode: the hook asks for acting tools and out-of-project reads, not for reads inside", async () => {
  const t = session("ask");
  const decision = async (tool: string, input: Record<string, unknown>) => (await t.pre(input, tool)).hookSpecificOutput?.permissionDecision;
  assert.equal(await decision("Bash", { command: "ls" }), "ask");
  assert.equal(await decision("Monitor", { command: "tail -f x" }), "ask");
  for (const tool of ["Write", "Edit", "MultiEdit"]) assert.equal(await decision(tool, { file_path: "/tmp/a.txt" }), "ask", tool);
  assert.equal(await decision("NotebookEdit", { notebook_path: "/tmp/a.ipynb" }), "ask");
  assert.equal(await decision("WebFetch", { url: "https://example.com" }), "ask");
  assert.equal(await decision("WebSearch", { query: "x" }), "ask");
  assert.equal(await decision("Read", { file_path: "/etc/passwd" }), "ask");
  assert.equal(await decision("Read", { file_path: "/tmp/a.txt" }), undefined);
  assert.equal(await decision("Grep", { pattern: "x" }), undefined);
  assert.equal(await decision("ToolSearch", { query: "x" }), undefined);
  assert.equal(await decision("Agent", { prompt: "x" }), undefined);
  assert.equal(await decision("AskUserQuestion", {}), undefined);
  assert.equal(await decision("mcp__vibe-peers__list_tasks", {}), undefined);
  for (const tool of ["Skill", "EnterWorktree", "ExitWorktree", "CronCreate", "SendMessage", "mcp__vibe-peers__send_message", "ToolFromTheFuture"]) {
    assert.equal(await decision(tool, {}), "ask", tool);
  }
  t.s.stop();
});

test("Ask mode follows a live mode switch", async () => {
  const t = session("auto");
  assert.deepEqual(await t.pre({ command: "ls" }), {});
  t.s.setMode("ask");
  assert.equal((await t.pre({ command: "ls" })).hookSpecificOutput.permissionDecision, "ask");
  t.s.setMode("auto");
  assert.deepEqual(await t.pre({ command: "ls" }), {});
  t.s.stop();
});

test("Ask mode: a heavy command takes its slot after approval, even if the mode flips to Auto meanwhile", async () => {
  const slots: string[] = [];
  const heavy = { pre: async (i: any) => (slots.push(i.tool_use_id), {}), release() {}, cancel() {} };
  const t = session("ask", { heavy });
  await t.pre({ command: "npm test" }, "Bash", "a");
  const p = t.call({ command: "npm test" }, "a");
  assert.deepEqual(slots, []);
  t.s.setMode("auto");
  assert.equal((await p).behavior, "allow");
  assert.deepEqual(slots, ["a"]);
  t.s.stop();
});

test("switching to Plan denies what is waiting, and a call the Ask hook already sent", async () => {
  const t = session("ask");
  await t.pre({ command: "rm -rf build" }, "Bash", "a");
  const waiting = t.call({ command: "rm -rf build" }, "a");
  await t.pre({ command: "touch x" }, "Bash", "b");
  t.s.setMode("plan");
  assert.equal((await waiting).behavior, "deny");
  assert.equal((await t.call({ command: "touch x" }, "b")).behavior, "deny");
  assert.equal(t.events("permission.auto_allow").length, 0);
  t.s.stop();
});

test("switching Auto to Ask during a slot wait still asks, and keeps the slot it got", async () => {
  let grant!: () => void;
  const waits: string[] = [];
  const heavy = { pre: (i: any) => (waits.push(i.tool_use_id), new Promise((r) => (grant = () => r({})))), release() {}, cancel() {} };
  const t = session("auto", { heavy });
  const out = t.pre({ command: "npm test" }, "Bash", "a");
  await new Promise((r) => setImmediate(r));
  t.s.setMode("ask");
  grant();
  assert.equal((await out).hookSpecificOutput.permissionDecision, "ask");
  const p = t.call({ command: "npm test" }, "a");
  t.s.onPermission("a", true);
  assert.equal((await p).behavior, "allow");
  assert.deepEqual(waits, ["a"], "no second wait");
  t.s.stop();
});

test("a failing hook asks; under the ticket plan lock it denies", async () => {
  const real = console.error;
  console.error = () => {};
  try {
    const t = session("auto");
    (t.s as any).askReason = () => { throw new Error("db"); };
    assert.equal((await t.pre({ command: "ls" })).hookSpecificOutput.permissionDecision, "ask");
    t.s.stop();
    const k = session("plan", { origin: "ticket" });
    (k.s as any).ticketPlanHook = async () => { throw new Error("db"); };
    assert.equal((await k.pre({ command: "ls" })).hookSpecificOutput.permissionDecision, "deny");
    k.s.stop();
  } finally {
    console.error = real;
  }
});

test("a skill's own shell lines can't run a pairing command, in any mode", async () => {
  for (const mode of ["ask", "auto", "plan"] as const) {
    const t = session(mode);
    const run = (command: string) => t.options().hooks.PreSkillShellCommand[0].hooks[0]({ tool_name: "Bash", tool_input: { command } });
    assert.equal((await run("npm run pair:new")).hookSpecificOutput.permissionDecision, "deny");
    assert.deepEqual(await run("git status"), {});
    t.s.stop();
  }
});
