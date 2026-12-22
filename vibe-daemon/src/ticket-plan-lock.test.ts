// The ticket-origin read-only lock (security.md #37): a session started by Build in chat may only
// read while it is in plan mode, whatever auto-allow or the SDK's own plan mode would let through.
// Calls canUseTool directly on a ClaudeSession; no SDK runs.

import "./test-paths.js";
import test from "node:test";
import assert from "node:assert/strict";
import { openDb, type DB } from "./db.js";
import { ClaudeSession, TICKET_PLAN_TOOLS } from "./claude.js";
import type { SessionMode } from "./engine.js";

function seed(origin: "ticket" | null, mode: SessionMode = "plan") {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", "/tmp", "p", "unknown");
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, mode, origin) VALUES (?,?,?,?,?,?,?)").run(
    "s1", "p1", "claude", "live", new Date().toISOString(), mode, origin,
  );
  return db;
}
const make = (db: DB, mode: SessionMode = "plan") => new ClaudeSession(db, "s1", "/tmp", (() => ({})) as any, undefined, null, mode);
const call = (s: ClaudeSession, tool: string, input: Record<string, unknown> = {}) =>
  (s as any).canUseTool(tool, input, { toolUseID: `t-${tool}` }) as Promise<{ behavior: string; message?: string }>;

const DENIED = [
  "Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent", "Skill",
  "mcp__vibe-peers__send_message", "mcp__vibe-peers__read_messages", "mcp__vibe-peers__resolve_ticket", "mcp__vibe-peers__claim_task",
  "mcp__other__anything", "NotebookRead", "SomethingNew",
];
const ALLOWED = [
  "Read", "Glob", "Grep", "TodoWrite", "ToolSearch",
  "mcp__vibe-peers__list_tickets", "mcp__vibe-peers__list_notes", "mcp__vibe-peers__list_sessions", "mcp__vibe-peers__list_tasks",
];

test("ticket-origin plan session: every tool but the read-only set is denied, even with auto-allow on", async () => {
  const s = make(seed("ticket"));
  for (const tool of DENIED) {
    const r = await call(s, tool, { command: "id", file_path: "/tmp/x" });
    assert.equal(r.behavior, "deny", tool);
    assert.match(r.message!, /read-only/, tool);
  }
  for (const tool of ALLOWED) assert.equal((await call(s, tool, { file_path: "/tmp/x" })).behavior, "allow", tool);
});

test("the allow list is exactly what the brief names", () => {
  assert.deepEqual([...TICKET_PLAN_TOOLS].sort(), [...ALLOWED, "AskUserQuestion", "ExitPlanMode"].sort());
});

test("AskUserQuestion and ExitPlanMode still reach the owner's dialog", async () => {
  const s = make(seed("ticket"));
  void call(s, "AskUserQuestion", { questions: [] });
  void call(s, "ExitPlanMode", { plan: "p" });
  assert.deepEqual(s.pending().dialogs.map((d: any) => d.dialogKind).sort(), ["ask_user_question", "exit_plan"]);
});

test("a normal plan session is unchanged: nothing is denied by the lock", async () => {
  const s = make(seed(null));
  for (const tool of ["Bash", "Write", "WebFetch", "mcp__vibe-peers__send_message"]) assert.equal((await call(s, tool, { command: "ls" })).behavior, "allow", tool);
});

test("the lock lifts when the mode is no longer plan (owner switch or approved plan)", async () => {
  const s = make(seed("ticket"));
  assert.equal((await call(s, "Bash", { command: "ls" })).behavior, "deny");
  assert.ok(s.setMode("auto"));
  assert.equal((await call(s, "Bash", { command: "ls" })).behavior, "allow");
  assert.ok(s.setMode("plan")); // back into plan: locked again
  assert.equal((await call(s, "Bash", { command: "ls" })).behavior, "deny");
});

test("the flag survives a reload (limit-continue, daemon restart): a new session object reads it from the row", async () => {
  const db = seed("ticket");
  assert.equal((await call(make(db), "Bash", {})).behavior, "deny");
  assert.equal((db.prepare("SELECT origin FROM sessions WHERE id = 's1'").get() as any).origin, "ticket");
  assert.equal((await call(make(db), "Write", {})).behavior, "deny");
  // a reload that resumes in auto (the owner approved the plan earlier) is not locked
  assert.equal((await call(make(db, "auto"), "Bash", { command: "ls" })).behavior, "allow");
});

test("denials are audited without the tool input", async () => {
  const db = seed("ticket");
  await call(make(db), "Bash", { command: "SECRET-COMMAND" });
  const ev = db.prepare("SELECT detail FROM events WHERE kind = 'ticket.plan_deny'").all() as { detail: string }[];
  assert.deepEqual(ev.map((e) => e.detail), ["s1:Bash"]);
});

// ---- the PreToolUse hook (the layer that holds against settings allow rules, read-only Bash, preapproved hosts)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 1500) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error("timed out waiting for condition");
}
function fakeWs() {
  const frames: any[] = [];
  return { OPEN: 1, readyState: 1, frames, send: (s: string) => frames.push(JSON.parse(s)), on() {}, ping() {}, terminate() {}, close() {} } as any;
}
function capture() {
  const calls: { options: any }[] = [];
  const fn = (params: { prompt: AsyncIterable<any>; options: any }) => {
    calls.push({ options: params.options });
    const gen: any = (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-t", model: "claude-x" };
      await params.prompt[Symbol.asyncIterator]().next();
      yield { type: "result", subtype: "success", total_cost_usd: 0 };
    })();
    gen.setPermissionMode = async () => {};
    return gen;
  };
  return { fn, calls };
}
const hookOf = (options: any) => options.hooks?.PreToolUse?.[0]?.hooks?.[0] as ((i: any) => Promise<any>) | undefined;
const denied = (o: any) => o?.hookSpecificOutput?.permissionDecision === "deny";

test("start() passes the PreToolUse hook to every session; the plan lock is on ticket-origin ones only", async () => {
  const a = capture();
  const t = new ClaudeSession(seed("ticket"), "s1", "/tmp", a.fn as any, undefined, null, "plan");
  t.start();
  assert.equal(typeof hookOf(a.calls[0].options), "function");
  t.stop();
  const b = capture();
  const n = new ClaudeSession(seed(null), "s1", "/tmp", b.fn as any, undefined, null, "plan");
  n.start();
  assert.deepEqual(await hookOf(b.calls[0].options)!({ tool_name: "Write", tool_input: {} }), {}); // only the pairing guard
  n.stop();
});

// security.md #38: built-in cross-session messaging is off for every daemon session.
test("start() turns off the CLI's cross-session messaging for normal and ticket-origin sessions", () => {
  for (const origin of [null, "ticket"] as const) {
    const a = capture();
    const s = new ClaudeSession(seed(origin), "s1", "/tmp", a.fn as any, undefined, null, "plan");
    s.start();
    const env = a.calls[0].options.env;
    assert.equal(env.CLAUDE_CODE_HARBOR_KITE, "0", String(origin));
    assert.equal(env.PATH, process.env.PATH); // env replaces the subprocess env, so it must inherit
    s.stop();
  }
});

test("the hook denies in plan, passes through (never allow) for the read-only set, and reads the live mode", async () => {
  const db = seed("ticket");
  const a = capture();
  const s = new ClaudeSession(db, "s1", "/tmp", a.fn as any, undefined, null, "plan");
  s.start();
  const hook = hookOf(a.calls[0].options)!;
  for (const tool of DENIED) {
    const out = await hook({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: {}, permission_mode: "plan" });
    assert.ok(denied(out), tool);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /read-only/);
  }
  for (const tool of [...ALLOWED, "AskUserQuestion", "ExitPlanMode"]) {
    assert.deepEqual(await hook({ hook_event_name: "PreToolUse", tool_name: tool }), {}, tool); // pass through, never "allow"
  }
  // a missing or odd tool name fails closed
  assert.ok(denied(await hook({ hook_event_name: "PreToolUse" })));
  // the input's own permission_mode is not trusted: the session's mode decides
  assert.ok(denied(await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", permission_mode: "default" })));
  assert.ok(s.setMode("auto"));
  assert.deepEqual(await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, permission_mode: "plan" }), {});
  assert.ok(s.setMode("plan"));
  assert.ok(denied(await hook({ hook_event_name: "PreToolUse", tool_name: "Bash" })));
  // audited by tool name only
  const ev = db.prepare("SELECT detail FROM events WHERE kind = 'ticket.plan_deny'").all() as { detail: string }[];
  assert.ok(ev.length >= DENIED.length);
  assert.ok(ev.every((e) => e.detail.startsWith("s1:")));
  s.stop();
});

test("approving a ticket session's plan with no mode picked returns to ask, not auto; an explicit pick wins", async () => {
  for (const [picked, want] of [[undefined, "ask"], ["auto", "auto"], ["ask", "ask"]] as const) {
    const db = seed("ticket");
    let decision: any = null;
    const a = capture();
    const s = new ClaudeSession(db, "s1", "/tmp", a.fn as any, undefined, null, "plan");
    const ws = fakeWs();
    s.attach(ws);
    s.start();
    void call(s, "ExitPlanMode", { plan: "p" }).then((d) => (decision = d));
    await waitFor(() => ws.frames.some((f: any) => f.t === "user_dialog"));
    s.onDialogResponse(ws.frames.find((f: any) => f.t === "user_dialog").dialogId, true, { approve: true, ...(picked ? { mode: picked } : {}) });
    await waitFor(() => decision !== null);
    assert.equal(ws.frames.filter((f: any) => f.t === "mode").pop().mode, want, String(picked));
    s.stop();
  }
  // an ordinary session still returns to where it was (auto here)
  const db = seed(null);
  const a = capture();
  const s = new ClaudeSession(db, "s1", "/tmp", a.fn as any, undefined, null, "plan");
  const ws = fakeWs();
  s.attach(ws);
  s.start();
  let d: any = null;
  void call(s, "ExitPlanMode", { plan: "p" }).then((x) => (d = x));
  await waitFor(() => ws.frames.some((f: any) => f.t === "user_dialog"));
  s.onDialogResponse(ws.frames.find((f: any) => f.t === "user_dialog").dialogId, true, { approve: true });
  await waitFor(() => d !== null);
  assert.equal(ws.frames.filter((f: any) => f.t === "mode").pop().mode, "auto");
  s.stop();
});
