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
  "Read", "Glob", "Grep", "LS", "TodoWrite",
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
