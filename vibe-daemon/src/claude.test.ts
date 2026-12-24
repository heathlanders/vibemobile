// ClaudeSession verification with a FAKE Agent SDK (injected queryFn) — no real
// `claude` subprocess, no spend. Covers: init writes claude_session_id, deltas
// stream out, canUseTool round-trips (allow/deny/timeout), and the transcript
// persists + replays as `history` on attach.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { setDraining } from "./drain-flag.js";
import { ClaudeSession, startIdleReaper, type ClaudeRegistry } from "./claude.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => boolean, ms = 1500) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return;
    await sleep(5);
  }
  throw new Error("timed out waiting for condition");
}

// Records everything the session sends.
function fakeWs() {
  const frames: any[] = [];
  return {
    OPEN: 1,
    readyState: 1,
    frames,
    send: (s: string) => frames.push(JSON.parse(s)),
    on() {},
    ping() {},
    terminate() {},
    closed: [] as Array<[number, string]>,
    close(code: number, reason: string) {
      this.closed.push([code, reason]);
    },
  } as any;
}

function seedDb() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", "/tmp", "p", "unknown");
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at) VALUES (?,?,?,?,?)").run(
    "s1",
    "p1",
    "claude",
    "live",
    new Date().toISOString(),
  );
  return db;
}

// The full PermissionResult the fake SDK got back from the last canUseTool call —
// lets a test assert the *shape* of the result (not just behavior), e.g. that an
// allow echoes `updatedInput` (the SDK's runtime schema requires it).
let lastDecision: any = null;

// A fake SDK turn: init → 2 text deltas → ask to use Read → assistant text +
// tool_use → result. The permission decision steers the assistant text.
function fakeQuery(params: { prompt: AsyncIterable<any>; options: any }) {
  const { prompt, options } = params;
  return (async function* () {
    yield { type: "system", subtype: "init", session_id: "claude-abc", model: "claude-x" };
    const it = prompt[Symbol.asyncIterator]();
    await it.next(); // wait for the first user turn
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hel" } } };
    yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "lo" } } };
    const decision: any = await options.canUseTool("Read", { file: "README" }, { toolUseID: "tu1", title: "Read README" });
    lastDecision = decision;
    const verb = decision.behavior === "allow" ? "reading" : "skipping";
    yield {
      type: "assistant",
      message: { content: [{ type: "text", text: verb }, { type: "tool_use", id: "tu1", name: "Read", input: { file: "README" } }] },
    };
    // The SDK feeds the tool's output back as a user turn (proposal 07).
    yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "file body", is_error: false }] } };
    yield { type: "result", subtype: "success", total_cost_usd: 0.01 };
  })();
}

test("init captures claude_session_id; deltas + result stream out", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws);
  s.start();
  s.pushUser("hi");

  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));
  s.onPermission("tu1", true);
  await waitFor(() => ws.frames.some((f: any) => f.t === "result"));

  const types = ws.frames.map((f: any) => f.t);
  assert.ok(types.includes("init"));
  assert.deepEqual(ws.frames.filter((f: any) => f.t === "delta").map((f: any) => f.text), ["Hel", "lo"]);
  assert.ok(types.includes("tool_use"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "reading");
  // claude_session_id persisted for resume
  const row = db.prepare("SELECT claude_session_id FROM sessions WHERE id = 's1'").get() as any;
  assert.equal(row.claude_session_id, "claude-abc");
});

test("allow result echoes updatedInput (SDK runtime schema requires it)", async () => {
  // Regression: a bare {behavior:"allow"} throws a ZodError in the real SDK
  // (updatedInput undefined) and every tool approval errors out. The allow must
  // carry updatedInput = the original tool input.
  const db = seedDb();
  const ws = fakeWs();
  lastDecision = null;
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));
  s.onPermission("tu1", true);
  await waitFor(() => lastDecision !== null);
  assert.equal(lastDecision.behavior, "allow");
  assert.deepEqual(lastDecision.updatedInput, { file: "README" });
});

test("denied permission reaches the model", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));
  s.onPermission("tu1", false);
  await waitFor(() => ws.frames.some((f: any) => f.t === "assistant"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "skipping");
  const ev = db.prepare("SELECT detail FROM events WHERE kind = 'permission.deny'").get() as any;
  assert.match(ev.detail, /Read/);
});

test("permission times out → deny, audited", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery, 40); // 40ms timeout
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  // never call onPermission → canUseTool resolves deny on timeout
  await waitFor(() => ws.frames.some((f: any) => f.t === "assistant"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "skipping");
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'permission.timeout'").get());
});

test("transcript persists and replays as history on a fresh attach", async () => {
  const db = seedDb();
  const ws1 = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws1);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws1.frames.some((f: any) => f.t === "permission_request"));
  s.onPermission("tu1", true);
  await waitFor(() => ws1.frames.some((f: any) => f.t === "result"));

  // A second client attaches → gets the stored transcript.
  const ws2 = fakeWs();
  s.attach(ws2);
  const history = ws2.frames.find((f: any) => f.t === "history");
  assert.ok(history, "history frame sent on attach");
  const roles = history.messages.map((m: any) => m.role);
  assert.ok(roles.includes("user") && roles.includes("assistant") && roles.includes("result"));
});

test("every attached socket gets the turn's frames; detach removes only that socket", async () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  const ws1 = fakeWs();
  const ws2 = fakeWs();
  s.attach(ws1);
  s.attach(ws2);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws1.frames.some((f: any) => f.t === "result") && ws2.frames.some((f: any) => f.t === "result"));
  s.detach(ws1);
  assert.equal(s.isReapable(0), false, "one socket still attached");
  const n = ws1.frames.length;
  s.announceRewound("m1", []);
  assert.ok(ws2.frames.some((f: any) => f.t === "rewound"));
  assert.equal(ws1.frames.length, n, "the detached socket receives nothing more");
  s.detach(ws2);
  assert.equal(s.isReapable(0), true, "reapable once both detach");
});

test("a user turn: the sender gets user_ack, every other socket gets user_turn", () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  const ws1 = fakeWs();
  const ws2 = fakeWs();
  s.attach(ws1);
  s.attach(ws2);
  s.pushUser("hi from phone", [], ws1);
  const ack = ws1.frames.find((f: any) => f.t === "user_ack");
  const turn = ws2.frames.find((f: any) => f.t === "user_turn");
  assert.ok(ack?.messageId, "sender learns the row id");
  assert.equal(ws1.frames.some((f: any) => f.t === "user_turn"), false, "sender already shows its bubble");
  assert.equal(turn?.text, "hi from phone");
  assert.equal(turn?.messageId, ack.messageId);
  assert.equal(ws2.frames.some((f: any) => f.t === "user_ack"), false);
});

test("permission answered via one socket closes the card on both; a second answer is refused", async () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  const ws1 = fakeWs();
  const ws2 = fakeWs();
  s.setAutoAllow(false);
  s.attach(ws1);
  s.attach(ws2);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws2.frames.some((f: any) => f.t === "permission_request"));
  assert.equal(s.onPermission("tu1", true), true);
  assert.equal(s.onPermission("tu1", false), false, "first answer wins");
  for (const ws of [ws1, ws2]) assert.ok(ws.frames.some((f: any) => f.t === "permission_closed" && f.toolUseID === "tu1"));
});

test("stop() closes every attached socket with the given code (default 1012)", () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  const ws1 = fakeWs();
  const ws2 = fakeWs();
  s.attach(ws1);
  s.attach(ws2);
  s.stop();
  assert.equal(ws1.closed[0][0], 1012);
  assert.equal(ws2.closed[0][0], 1012);
  const ws3 = fakeWs();
  const s2 = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s2.attach(ws3);
  s2.stop(4404);
  assert.equal(ws3.closed[0][0], 4404);
});

test("idle reaper evicts a detached, quiet session but never an attached one", async () => {
  const db = seedDb();
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at) VALUES (?,?,?,?,?)").run(
    "s2",
    "p1",
    "claude",
    "live",
    new Date().toISOString(),
  );
  const registry: ClaudeRegistry = new Map();

  const attached = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  attached.attach(fakeWs());
  attached.start();

  const detached = new ClaudeSession(db, "s2", "/tmp", fakeQuery);
  detached.start(); // never attached → ws null

  registry.set("s1", attached);
  registry.set("s2", detached);

  const stop = startIdleReaper(registry, db, 0, 5); // idle 0ms, tick every 5ms
  try {
    await waitFor(() => !registry.has("s2"));
    assert.ok(registry.has("s1"), "attached session is never reaped");
    assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'session.reap'").get(), "reap audited");
  } finally {
    stop();
  }
});

// The last UserDialogResult the fake SDK got back from onUserDialog — lets a
// test assert the answer shape the client sent reaches the model.
let lastDialog: any = null;

// A fake turn that asks a question via onUserDialog (AskUserQuestion's path —
// NOT canUseTool), then echoes the chosen answer into the assistant text.
function fakeDialogQuery(params: { prompt: AsyncIterable<any>; options: any }) {
  const { prompt, options } = params;
  return (async function* () {
    yield { type: "system", subtype: "init", session_id: "claude-q", model: "claude-x" };
    const it = prompt[Symbol.asyncIterator]();
    await it.next();
    const res: any = await options.onUserDialog({
      dialogKind: "ask_user_question",
      payload: { questions: [{ question: "Pick?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] },
      toolUseID: "tu-q",
    });
    lastDialog = res;
    const txt = res.behavior === "completed" ? `chose ${res.result.answers["Pick?"]}` : "cancelled";
    yield { type: "assistant", message: { content: [{ type: "text", text: txt }] } };
    yield { type: "result", subtype: "success", total_cost_usd: 0 };
  })();
}

test("user_dialog round-trips: answer reaches the model as {questions, answers}", async () => {
  const db = seedDb();
  const ws = fakeWs();
  lastDialog = null;
  const s = new ClaudeSession(db, "s1", "/tmp", fakeDialogQuery);
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "user_dialog"));
  const dlg = ws.frames.find((f: any) => f.t === "user_dialog");
  assert.equal(dlg.dialogKind, "ask_user_question");
  assert.equal(dlg.toolUseID, "tu-q");
  s.onDialogResponse(dlg.dialogId, true, { questions: dlg.payload.questions, answers: { "Pick?": "B" } });
  await waitFor(() => ws.frames.some((f: any) => f.t === "assistant"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "chose B");
  assert.equal(lastDialog.behavior, "completed");
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'dialog.completed'").get());
});

test("user_dialog cancels on timeout, audited", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeDialogQuery, 40); // 40ms timeout
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "assistant"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "cancelled");
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'dialog.timeout'").get());
});

test("pending user_dialog is replayed to a reattaching client", async () => {
  const db = seedDb();
  const ws1 = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeDialogQuery);
  s.attach(ws1);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws1.frames.some((f: any) => f.t === "user_dialog"));
  s.detach(ws1);
  const ws2 = fakeWs();
  s.attach(ws2);
  assert.ok(ws2.frames.some((f: any) => f.t === "user_dialog" && f.toolUseID === "tu-q"));
});

test("pending permission is replayed to a reattaching client", async () => {
  const db = seedDb();
  const ws1 = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws1);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws1.frames.some((f: any) => f.t === "permission_request"));

  // Drop and reattach BEFORE answering — the pending request must re-emit.
  s.detach(ws1);
  const ws2 = fakeWs();
  s.attach(ws2);
  assert.ok(ws2.frames.some((f: any) => f.t === "permission_request" && f.toolUseID === "tu1"));
  s.onPermission("tu1", true);
});

// Proposal 16: an attachment id on a user turn becomes an SDK image content block,
// and the transcript persists the ref (not the bytes) so history can redraw it.
test("pushUser with images builds a multimodal turn + persists the ref", async () => {
  const db = seedDb();
  db.prepare("INSERT INTO attachments (id, session_id, media_type, data, created_at) VALUES (?,?,?,?,?)").run(
    "a_1",
    "s1",
    "image/png",
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    new Date().toISOString(),
  );
  // Foreign image must NOT be pulled into s1's turn (the session_id ownership gate).
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at) VALUES (?,?,?,?,?)").run(
    "s2", "p1", "claude", "live", new Date().toISOString(),
  );
  db.prepare("INSERT INTO attachments (id, session_id, media_type, data, created_at) VALUES (?,?,?,?,?)").run(
    "a_other", "s2", "image/png", Buffer.from([0x89, 0x50]), new Date().toISOString(),
  );

  let captured: any = null;
  const capturingQuery = (params: { prompt: AsyncIterable<any>; options: any }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "c1", model: "m" };
      const it = params.prompt[Symbol.asyncIterator]();
      captured = (await it.next()).value;
    })();

  const s = new ClaudeSession(db, "s1", "/tmp", capturingQuery);
  s.attach(fakeWs());
  s.start();
  s.pushUser("look", ["a_1", "a_other"]);
  await waitFor(() => captured !== null);

  const content = captured.message.content;
  assert.ok(Array.isArray(content), "content is an array of blocks");
  assert.deepEqual(content[0], { type: "text", text: "look" });
  assert.equal(content[1].type, "image");
  assert.equal(content[1].source.media_type, "image/png");
  assert.equal(content[1].source.data, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"));
  assert.equal(content.length, 2, "the foreign-session image is filtered out");

  // The persisted user row carries the ref (id + mediaType), never the bytes.
  const row = db.prepare("SELECT content, tool_json FROM messages WHERE session_id = 's1' AND role = 'user'").get() as any;
  assert.equal(row.content, "look");
  assert.deepEqual(JSON.parse(row.tool_json), { images: [{ id: "a_1", mediaType: "image/png" }] });
});

test("result accumulates cost in the DB but no longer surfaces it (Max meters replace $)", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));
  s.onPermission("tu1", true);
  await waitFor(() => ws.frames.some((f: any) => f.t === "result"));

  // On a Max subscription the API-equivalent cost is fiction — the result frame
  // no longer carries cost/sessionCost (real usage rides a separate `usage` frame).
  const result = ws.frames.find((f: any) => f.t === "result");
  assert.equal(result.cost, undefined, "no turn cost surfaced");
  assert.equal(result.sessionCost, undefined, "no session total surfaced");
  // But the DB still accumulates it for audit/telemetry.
  const row = db.prepare("SELECT total_cost_usd FROM sessions WHERE id = 's1'").get() as any;
  assert.equal(row.total_cost_usd, 0.01);
});

test("tool_result is emitted and folded onto the tool row (proposal 07)", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false); // exercise the interactive gate (auto-allow is the default)
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));
  s.onPermission("tu1", true);
  await waitFor(() => ws.frames.some((f: any) => f.t === "tool_result"));

  const tr = ws.frames.find((f: any) => f.t === "tool_result");
  assert.equal(tr.toolUseID, "tu1");
  assert.equal(tr.content, "file body");
  assert.equal(tr.isError, false);
  // Folded onto the tool_use row so a reattach replays it under the call.
  const row = db.prepare("SELECT tool_json FROM messages WHERE session_id = 's1' AND role = 'tool'").get() as any;
  const j = JSON.parse(row.tool_json);
  assert.equal(j.id, "tu1");
  assert.equal(j.result, "file body");
  assert.equal(j.isError, false);
});

// Proposal 33: image blocks in a tool_result become attachments; the frame and the
// stored tool row carry their ids. Non-image bytes are dropped and audited.
test("tool_result image blocks are stored as attachments (proposal 33)", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const fake = (params: { prompt: AsyncIterable<any>; options: any }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-img", model: "claude-x" };
      await params.prompt[Symbol.asyncIterator]().next();
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tu9", name: "Read", input: { file_path: "a.png" } }] } };
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu9",
              content: [
                { type: "text", text: "img" },
                { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
                { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("nope").toString("base64") } },
              ],
            },
          ],
        },
      };
      yield { type: "result", subtype: "success", total_cost_usd: 0 };
    })();
  const s = new ClaudeSession(db, "s1", "/tmp", fake as any);
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "tool_result"));

  const tr = ws.frames.find((f: any) => f.t === "tool_result");
  assert.equal(tr.content, "img");
  assert.equal(tr.images.length, 1, "garbage image dropped");
  const att = db.prepare("SELECT session_id, media_type FROM attachments WHERE id = ?").get(tr.images[0]) as any;
  assert.deepEqual({ ...att }, { session_id: "s1", media_type: "image/png" });
  const row = db.prepare("SELECT tool_json FROM messages WHERE session_id = 's1' AND role = 'tool'").get() as any;
  assert.deepEqual(JSON.parse(row.tool_json).images, tr.images);
  const audit = db.prepare("SELECT detail FROM events WHERE kind = 'attachment.reject'").get() as any;
  assert.match(audit.detail, /^s1:tool_unsupported_type:/);
});

// Auto-allow is the default (claude-ws.md): tool permissions resolve immediately
// with no permission_request round-trip, audited as permission.auto_allow.
test("auto-allow (default) approves without a permission_request, audited", async () => {
  const db = seedDb();
  const ws = fakeWs();
  lastDecision = null;
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "result"));
  assert.ok(!ws.frames.some((f: any) => f.t === "permission_request"), "no approval round-trip");
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "reading");
  assert.deepEqual(lastDecision.updatedInput, { file: "README" }); // SDK schema: allow echoes updatedInput
  const ev = db.prepare("SELECT detail FROM events WHERE kind = 'permission.auto_allow'").get() as any;
  assert.match(ev.detail, /Read/);
});

test("turning auto_allow on flushes a pending permission request", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false);
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));
  s.setAutoAllow(true); // mid-approval toggle → the stalled request unblocks
  await waitFor(() => ws.frames.some((f: any) => f.t === "assistant"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "reading");
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'permission.auto_allow'").get());
});

// AskUserQuestion arrives through canUseTool (claude-ws.md). It must NOT be
// auto-allowed past the user, and it never times out — the question waits until
// the client answers.
function fakeAskQuery(params: { prompt: AsyncIterable<any>; options: any }) {
  const { prompt, options } = params;
  return (async function* () {
    yield { type: "system", subtype: "init", session_id: "claude-ask", model: "claude-x" };
    await prompt[Symbol.asyncIterator]().next();
    const decision: any = await options.canUseTool(
      "AskUserQuestion",
      { questions: [{ question: "Pick?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] },
      { toolUseID: "tu-ask" },
    );
    const ans = (decision.updatedInput as any)?.answers?.["Pick?"] ?? "unanswered";
    yield { type: "assistant", message: { content: [{ type: "text", text: `answered ${ans}` }] } };
    yield { type: "result", subtype: "success", total_cost_usd: 0 };
  })();
}

test("AskUserQuestion ignores auto-allow and never times out", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeAskQuery, 40); // 40ms would have cancelled it before
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "user_dialog"));
  await sleep(120); // well past the old timeout — the question must still be pending
  assert.ok(!ws.frames.some((f: any) => f.t === "assistant"), "question still waiting on the user");
  const dlg = ws.frames.find((f: any) => f.t === "user_dialog");
  s.onDialogResponse(dlg.dialogId, true, { questions: dlg.payload.questions, answers: { "Pick?": "B" } });
  await waitFor(() => ws.frames.some((f: any) => f.t === "assistant"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "answered B");
});

test("interrupt cancels the in-flight turn without ending the session (proposal 09)", async () => {
  const db = seedDb();
  let interrupted = false;
  // A turn that hangs after a delta until interrupt() is called, then finalizes
  // with subtype 'interrupt' — the session loop stays alive.
  function hangingQuery(params: { prompt: AsyncIterable<any>; options: any }) {
    const { prompt } = params;
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-int", model: "claude-x" };
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "thinking…" } } };
      while (!interrupted) await sleep(5);
      yield { type: "result", subtype: "interrupt", total_cost_usd: 0 };
    })();
    (gen as any).interrupt = async () => {
      interrupted = true;
    };
    return gen as any;
  }
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", hangingQuery);
  s.attach(ws);
  s.start();
  s.pushUser("go");
  await waitFor(() => ws.frames.some((f: any) => f.t === "delta"));
  s.interrupt();
  await waitFor(() => ws.frames.some((f: any) => f.t === "result"));

  assert.equal(interrupted, true, "query.interrupt() was invoked");
  assert.equal(ws.frames.find((f: any) => f.t === "result").subtype, "interrupt");
  assert.equal((db.prepare("SELECT kind FROM events WHERE kind = 'turn.interrupted'").get() as any)?.kind, "turn.interrupted");
});

// ADR 0007 — the per-session model reaches the SDK as options.model, and the
// gateway env is applied (or omitted) based on VIBE_GATEWAY_URL.
test("model + gateway env: options.model set; env applied only when a gateway is configured", async () => {
  const db = seedDb();
  let captured: any = null;
  const capturingQuery = (params: { prompt: AsyncIterable<any>; options: any }) =>
    (async function* () {
      captured = params.options;
      yield { type: "system", subtype: "init", session_id: "c1", model: "m" };
    })();

  const savedUrl = process.env.VIBE_GATEWAY_URL;
  const savedTok = process.env.VIBE_GATEWAY_TOKEN;
  try {
    // With a gateway configured: model passes through + env points at the gateway.
    process.env.VIBE_GATEWAY_URL = "http://127.0.0.1:4000";
    process.env.VIBE_GATEWAY_TOKEN = "tok";
    const routed = new ClaudeSession(db, "s1", "/tmp", capturingQuery, undefined, "gpt-4o");
    routed.start();
    await waitFor(() => captured !== null);
    assert.equal(captured.model, "gpt-4o");
    assert.equal(captured.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:4000");
    assert.equal(captured.env.ANTHROPIC_AUTH_TOKEN, "tok");

    // Default (no gateway, no model): no gateway vars (real Claude via CLI login); env is the
    // inherited process.env plus the messaging switch (security.md #38).
    captured = null;
    delete process.env.VIBE_GATEWAY_URL;
    delete process.env.VIBE_GATEWAY_TOKEN;
    const plain = new ClaudeSession(db, "s1", "/tmp", capturingQuery);
    plain.start();
    await waitFor(() => captured !== null);
    assert.equal(captured.model, undefined);
    assert.equal(captured.env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(captured.env.PATH, process.env.PATH);
  } finally {
    if (savedUrl === undefined) delete process.env.VIBE_GATEWAY_URL;
    else process.env.VIBE_GATEWAY_URL = savedUrl;
    if (savedTok === undefined) delete process.env.VIBE_GATEWAY_TOKEN;
    else process.env.VIBE_GATEWAY_TOKEN = savedTok;
  }
});

// A fake that serves BOTH shapes the session drives: the multi-turn chat (async
// iterable prompt) and the auto-titler's one-shot string prompt (ADR 0009).
function titlingQuery(params: { prompt: any; options: any }) {
  if (typeof params.prompt === "string") {
    return (async function* () {
      yield { type: "result", subtype: "success", result: "Explain the parser" };
    })();
  }
  return fakeQuery(params);
}

test("first user turn auto-titles, then the refine upgrades it (ADR 0009)", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", titlingQuery);
  s.attach(ws);
  s.start();
  s.pushUser("what does the parser do here");

  // Heuristic lands immediately — before the model has said anything.
  assert.equal((db.prepare("SELECT title FROM sessions WHERE id = 's1'").get() as any).title, "tmp · What does the parser do here");
  assert.deepEqual(ws.frames.filter((f: any) => f.t === "title"), [
    { t: "title", title: "tmp · What does the parser do here", auto: true },
  ]);

  await waitFor(() => (db.prepare("SELECT title FROM sessions WHERE id = 's1'").get() as any).title === "tmp · Explain the parser");
  const row = db.prepare("SELECT title, title_auto FROM sessions WHERE id = 's1'").get() as any;
  assert.equal(row.title_auto, 1);
  await waitFor(() => ws.frames.filter((f: any) => f.t === "title").length === 2);

  // A later turn never re-titles.
  s.pushUser("and the lexer?");
  await sleep(30);
  assert.equal((db.prepare("SELECT title FROM sessions WHERE id = 's1'").get() as any).title, row.title);
});

test("attach re-sends the stored title (create-with-prompt is primed before attach)", async () => {
  const db = seedDb();
  db.prepare("UPDATE sessions SET title = 'tmp · Primed', title_auto = 1 WHERE id = 's1'").run();
  const ws = fakeWs();
  new ClaudeSession(db, "s1", "/tmp", fakeQuery).attach(ws);
  assert.deepEqual(ws.frames.filter((f: any) => f.t === "title"), [{ t: "title", title: "tmp · Primed" }]);
});

// ADR 0013: with no phone attached, a waiting permission / question / finished
// turn pushes; an attached phone sees the WS frame instead and gets no push.
test("detached: permission request pushes, and pending() + onPermission answer it", async () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  const pushes: string[] = [];
  s.notify = (t) => pushes.push(t);
  s.setAutoAllow(false);
  s.start(); // never attached
  s.pushUser("hi");
  await waitFor(() => pushes.includes("permission"));
  const [req] = s.pending().permissions as any[];
  assert.equal(req.toolUseID, "tu1");
  assert.equal(s.onPermission("tu1", true, "dev-1"), true);
  assert.equal(s.onPermission("tu1", true, "dev-1"), false, "second answer finds nothing waiting");
  await waitFor(() => pushes.includes("done"));
  const ev = db.prepare("SELECT device_id FROM events WHERE kind = 'permission.allow'").get() as any;
  assert.equal(ev.device_id, "dev-1");
});

// ADR 0033: an attached socket no longer suppresses the notification; notify() decides by focus.
test("attached: permission and finished turn still notify (focus decides the push, not sockets)", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  const pushes: string[] = [];
  s.notify = (t) => pushes.push(t);
  s.setAutoAllow(false);
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));
  s.onPermission("tu1", true);
  await waitFor(() => ws.frames.some((f: any) => f.t === "result"));
  assert.deepEqual(pushes, ["permission", "done"]);
});

test("detached: AskUserQuestion waits (no longer auto-skipped) and pushes", async () => {
  const db = seedDb();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeAskQuery);
  const pushes: string[] = [];
  s.notify = (t) => pushes.push(t);
  s.start();
  s.pushUser("hi");
  await waitFor(() => pushes.includes("question"));
  const [dlg] = s.pending().dialogs as any[];
  assert.equal(dlg.dialogKind, "ask_user_question");
  // A phone attaching later still gets it replayed, and can answer it.
  const ws = fakeWs();
  s.attach(ws);
  assert.ok(ws.frames.some((f: any) => f.t === "user_dialog" && f.dialogId === dlg.dialogId));
  assert.equal(s.onDialogResponse(dlg.dialogId, true, { questions: dlg.payload.questions, answers: { "Pick?": "A" } }, "dev-1"), true);
  await waitFor(() => ws.frames.some((f: any) => f.t === "assistant"));
  assert.equal(ws.frames.find((f: any) => f.t === "assistant").text, "answered A");
  assert.equal((db.prepare("SELECT device_id FROM events WHERE kind = 'dialog.completed'").get() as any).device_id, "dev-1");
});

test("status frames: running through the turn, waiting on approval, reattach mid-turn, idle at the end (proposal 32)", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const s = new ClaudeSession(db, "s1", "/tmp", fakeQuery);
  s.setAutoAllow(false);
  s.attach(ws);
  assert.deepEqual(ws.frames.find((f: any) => f.t === "status"), { t: "status", running: false });
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "permission_request"));

  // Blocked on the approval card.
  const statuses = () => ws.frames.filter((f: any) => f.t === "status");
  assert.equal(statuses().at(-1).phase, "waiting");
  // A fresh socket attaching mid-turn learns the turn is running.
  const ws2 = fakeWs();
  s.attach(ws2);
  const st = ws2.frames.find((f: any) => f.t === "status");
  assert.equal(st.running, true);
  assert.equal(st.phase, "waiting");
  assert.equal(typeof st.elapsedMs, "number");

  s.onPermission("tu1", true);
  await waitFor(() => ws2.frames.some((f: any) => f.t === "result"));
  const after = ws2.frames.filter((f: any) => f.t === "status");
  assert.equal(after.at(-1).running, false, "turn end clears the status");
  const resultIdx = ws2.frames.findIndex((f: any) => f.t === "result");
  assert.ok(ws2.frames.findLastIndex((f: any) => f.t === "status") > resultIdx, "idle status follows result");
  s.stop();
});

test("reaper skips a detached session mid-turn, then reaps it once idle (69 R2)", async () => {
  const db = seedDb();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const slowQuery = (params: { prompt: AsyncIterable<any>; options: any }) =>
    (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-slow", model: "claude-x" };
      await params.prompt[Symbol.asyncIterator]().next();
      await gate; // a long silent Bash, or a question waiting on the phone: no SDK traffic
      yield { type: "result", subtype: "success", total_cost_usd: 0 };
    })();
  const s = new ClaudeSession(db, "s1", "/tmp", slowQuery as any);
  const ws = fakeWs();
  s.attach(ws);
  s.start();
  s.pushUser("go");
  await waitFor(() => s.busy());
  s.detach(ws);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.isReapable(0), false, "a running turn is never reaped, however quiet");
  release();
  await waitFor(() => !s.busy());
  assert.equal(s.isReapable(0), true, "idle and detached → reapable");
  s.stop();
});

// ---- handoff rollover (proposal 81 H3) ----------------------------------------
// The fake SDK mirrors the H2 spike's raw messages: "/clear" → conversation_reset (old session_id,
// a new_conversation_id) → system/init with a NEW session_id → an empty result.
function rolloverQuery(reply: string, seen: string[]) {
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
        const out = text.startsWith("Write a Handoff") ? reply : `ok: ${text}`;
        yield { type: "assistant", message: { content: [{ type: "text", text: out }] } };
        yield { type: "result", subtype: "success", total_cost_usd: 0 };
      }
    })();
}

function handoffDir() {
  const dir = mkdtempSync(join(tmpdir(), "rollover-"));
  mkdirSync(join(dir, "docs/handoffs"), { recursive: true });
  writeFileSync(join(dir, "docs/handoffs/2026-12-17-x.md"), "# Handoff");
  return dir;
}

test("rollover: handoff turn → /clear → resumable id from the new init → notice + rolled_over → resume prompt", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const seen: string[] = [];
  const dir = handoffDir();
  const s = new ClaudeSession(db, "s1", dir, rolloverQuery("Committed. `docs/handoffs/2026-12-17-x.md`", seen));
  s.attach(ws);
  s.start();
  assert.equal(s.rollover(), "started");
  await waitFor(() => seen.length === 3 && ws.frames.filter((f: any) => f.t === "result").length === 3);
  assert.match(seen[0], /^Write a Handoff/);
  assert.equal(seen[1], "/clear");
  assert.equal(seen[2], "Read docs/handoffs/2026-12-17-x.md and continue from it.");
  // Pinned (H2): the post-reset init's session_id is the one to resume, never new_conversation_id.
  assert.equal(s.claudeSessionId, "resumable-id");
  const row = db.prepare("SELECT claude_session_id FROM sessions WHERE id = 's1'").get() as any;
  assert.equal(row.claude_session_id, "resumable-id");
  assert.deepEqual(ws.frames.find((f: any) => f.t === "rolled_over"), { t: "rolled_over", path: "docs/handoffs/2026-12-17-x.md" });
  const notice = db.prepare("SELECT content FROM messages WHERE session_id = 's1' AND role = 'notice'").get() as any;
  assert.equal(notice.content, "Handed off → docs/handoffs/2026-12-17-x.md");
  // The order on the wire: rolled_over comes before the resume turn.
  const types = ws.frames.map((f: any) => f.t);
  assert.ok(types.indexOf("rolled_over") < types.lastIndexOf("user_turn"));
  // /clear is a command, not a stored user message.
  const users = (db.prepare("SELECT content FROM messages WHERE session_id = 's1' AND role = 'user' ORDER BY ts").all() as any[]).map((r) => r.content);
  assert.equal(users.length, 2);
  assert.ok(!users.includes("/clear"));
  assert.ok(!ws.frames.some((f: any) => f.t === "error"));
  s.stop();
});

test("rollover: reply names no handoff path → error frame, no /clear", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const seen: string[] = [];
  const s = new ClaudeSession(db, "s1", handoffDir(), rolloverQuery("I could not write it.", seen));
  s.attach(ws);
  s.start();
  s.rollover();
  await waitFor(() => ws.frames.some((f: any) => f.t === "error"));
  await sleep(30);
  assert.deepEqual(seen.length, 1);
  assert.match(ws.frames.find((f: any) => f.t === "error").message, /named no handoff file/);
  assert.ok(!ws.frames.some((f: any) => f.t === "rolled_over"));
  assert.equal(s.claudeSessionId, "old-id");
  s.stop();
});

test("rollover: named file missing → error frame, no /clear", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const seen: string[] = [];
  const s = new ClaudeSession(db, "s1", handoffDir(), rolloverQuery("docs/handoffs/2026-12-17-other.md", seen));
  s.attach(ws);
  s.start();
  s.rollover();
  await waitFor(() => ws.frames.some((f: any) => f.t === "error"));
  await sleep(30);
  assert.equal(seen.length, 1);
  assert.match(ws.frames.find((f: any) => f.t === "error").message, /does not exist/);
  s.stop();
});

test("rollover: named file is older than the handoff turn → error frame, no /clear", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const seen: string[] = [];
  const dir = handoffDir();
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "docs/handoffs/2026-12-17-x.md"), old, old);
  const s = new ClaudeSession(db, "s1", dir, rolloverQuery("docs/handoffs/2026-12-17-x.md", seen));
  s.attach(ws);
  s.start();
  s.rollover();
  await waitFor(() => ws.frames.some((f: any) => f.t === "error" || f.t === "rolled_over"));
  await sleep(30);
  assert.equal(seen.length, 1);
  assert.match(ws.frames.find((f: any) => f.t === "error").message, /not written by this handoff/);
  s.stop();
});

// A main checkout (the session's cwd) and a lane worktree beside it holding the Handoff.
function laneRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rollover-lane-")));
  const main = join(root, "main");
  const lane = join(root, "lane");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: main, stdio: "pipe" });
  mkdirSync(main);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  git("worktree", "add", "-q", "--detach", lane);
  mkdirSync(join(lane, "docs/handoffs"), { recursive: true });
  const file = join(lane, "docs/handoffs/2026-12-17-x.md");
  writeFileSync(file, "# Handoff");
  return { main, file };
}

test("rollover: a Handoff in another worktree of the repo → /clear, resumed by its absolute path; never looks idle meanwhile", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const seen: string[] = [];
  const { main, file } = laneRepo();
  const s = new ClaudeSession(db, "s1", main, rolloverQuery(file, seen));
  s.attach(ws);
  s.start();
  s.rollover();
  for (const end = Date.now() + 5000; seen.length < 3 && Date.now() < end; await new Promise((r) => setImmediate(r))) {
    assert.ok(s.rollingOver() || s.busy(), "drain.ts relies on it");
  }
  assert.deepEqual(seen.slice(1), ["/clear", `Read ${file} and continue from it.`]);
  assert.deepEqual(ws.frames.find((f: any) => f.t === "rolled_over"), { t: "rolled_over", path: file });
  assert.ok(!ws.frames.some((f: any) => f.t === "error"));
  s.stop();
});

test("rollover: a message sent, or a stop, while the worktrees are checked → no /clear", async () => {
  for (const act of ["message", "stop"]) {
    const db = seedDb();
    const ws = fakeWs();
    const seen: string[] = [];
    const { main, file } = laneRepo();
    const s = new ClaudeSession(db, "s1", main, rolloverQuery(file, seen));
    s.attach(ws);
    s.start();
    s.rollover();
    await waitFor(() => ws.frames.some((f: any) => f.t === "result"), 5000);
    assert.equal(s.rollingOver(), true, "still checking");
    if (act === "message") {
      s.pushUser("wait");
      await waitFor(() => !s.rollingOver(), 5000);
      assert.match(ws.frames.find((f: any) => f.t === "error").message, /a message was sent/);
    } else s.stop();
    await sleep(200);
    assert.ok(!seen.includes("/clear"), act);
    s.stop();
  }
});

test("rollover: refused mid-turn and before start", async () => {
  const db = seedDb();
  const seen: string[] = [];
  const s = new ClaudeSession(db, "s1", handoffDir(), rolloverQuery("docs/handoffs/2026-12-17-x.md", seen));
  assert.equal(s.rollover(), "stopped");
  s.start();
  s.pushUser("hi"); // a turn is running
  assert.equal(s.rollover(), "busy");
  s.stop();
});

// ---- automatic rollover (proposal 81 H4) ----------------------------------------
// A real ClaudeSession over a fake SDK stream whose context reading the test sets. "/clear" empties it.
function autoSession(opts: { mode?: any; reply?: string; db?: any; result?: Record<string, unknown>; before?: any[]; tokens?: number } = {}) {
  const db = opts.db ?? seedDb();
  const seen: string[] = [];
  const ctx = { tokens: opts.tokens ?? 310_000 };
  let options: any;
  const query = (params: { prompt: AsyncIterable<any>; options: any }) => {
    options = params.options;
    const gen: any = (async function* () {
      yield { type: "system", subtype: "init", session_id: "old-id", model: "claude-x" };
      for await (const m of params.prompt) {
        const text = String(m.message.content);
        seen.push(text);
        await new Promise((r) => setImmediate(r)); // a turn takes time: lets the test look in between
        if (text === "/clear") {
          ctx.tokens = 20_000;
          yield { type: "conversation_reset", session_id: "old-id", new_conversation_id: "conv-new", trigger: "clear" };
          yield { type: "system", subtype: "init", session_id: "resumable-id", model: "claude-x" };
          yield { type: "result", subtype: "success", total_cost_usd: 0, result: "" };
          continue;
        }
        const handoff = text.includes("Write a Handoff");
        if (!handoff) for (const f of opts.before ?? []) yield f;
        yield { type: "assistant", message: { content: [{ type: "text", text: handoff ? (opts.reply ?? "docs/handoffs/2026-12-17-x.md") : "ok" }] } };
        yield { type: "result", subtype: "success", total_cost_usd: 0, ...(handoff ? {} : opts.result) };
      }
    })();
    gen.getContextUsage = async () => ({ totalTokens: ctx.tokens, maxTokens: 1_000_000, autoCompactThreshold: 967_000, isAutoCompactEnabled: true, categories: [] });
    return gen;
  };
  const s = new ClaudeSession(db, "s1", handoffDir(), query as any, undefined, null, opts.mode);
  s.notify = () => {};
  s.start();
  return { s, db, seen, ctx, hooks: () => options.hooks, options: () => options };
}

test("auto rollover: a turn ending past 300k hands off, clears and resumes once", async () => {
  const { s, db, seen } = autoSession();
  s.pushUser("go");
  await waitFor(() => seen.length === 4 && !s.busy());
  await sleep(30);
  assert.equal(seen.length, 4, "no second rollover after the clear");
  assert.match(seen[1], /Write a Handoff.*Do not commit it/s);
  assert.equal(seen[2], "/clear");
  assert.match(seen[3], /Read docs\/handoffs\/2026-12-17-x\.md;.*start nothing/s);
  assert.equal(s.claudeSessionId, "resumable-id");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'session.rollover_auto'").get() as any).n, 1);
  s.stop();
});

test("auto rollover: rollingOver() stays true from the handoff turn until the resume turn is queued", async () => {
  const { s, seen } = autoSession();
  s.pushUser("go");
  let started = false;
  for (const end = Date.now() + 2000; seen.length < 4 && Date.now() < end; await new Promise((r) => setImmediate(r))) {
    started ||= s.rollingOver();
    if (started) assert.ok(s.rollingOver() || s.busy(), "never looks idle mid-rollover (drain.ts relies on it)");
  }
  assert.ok(started);
  assert.equal(seen.length, 4);
  s.stop();
});

test("auto rollover: a failed handoff clears nothing and does not loop; the next turn tries again", async () => {
  const { s, seen } = autoSession({ reply: "could not write it" });
  s.pushUser("go");
  await waitFor(() => seen.length === 2 && !s.busy());
  await sleep(30);
  assert.equal(seen.length, 2);
  s.pushUser("again");
  await waitFor(() => seen.length === 4);
  assert.ok(!seen.includes("/clear"));
  s.stop();
});

test("auto rollover: not below 300k, in plan mode, after an error or Stop, with a background task, for a worker or while draining", async () => {
  const worker = seedDb();
  worker.prepare("UPDATE sessions SET task_id = 't1' WHERE id = 's1'").run();
  const ticket = seedDb();
  ticket.prepare("UPDATE sessions SET origin = 'ticket' WHERE id = 's1'").run();
  const cases: [string, Parameters<typeof autoSession>[0]][] = [
    ["below", { tokens: 299_000 }],
    ["plan", { mode: "plan" }],
    ["stopped", { result: { subtype: "error_during_execution" } }],
    ["error", { result: { is_error: true } }],
    ["background", { before: [{ type: "system", subtype: "background_tasks_changed", tasks: [{ id: "b1" }] }] }],
    ["worker", { db: worker }],
    ["ticket", { db: ticket }],
  ];
  const run = async (name: string, o: Parameters<typeof autoSession>[0]) => {
    const { s, seen } = autoSession(o);
    s.pushUser("go");
    await waitFor(() => seen.length === 1 && !s.busy());
    await sleep(30);
    assert.deepEqual(seen, ["go"], name);
    s.stop();
  };
  for (const [name, o] of cases) await run(name, o);
  setDraining(true);
  try {
    await run("draining", {});
  } finally {
    setDraining(false);
  }
});

test("auto rollover: a long turn is told to wrap up, main agent only; the CLI's own compaction is moved out of the way", async () => {
  const { s, hooks, options } = autoSession();
  const post = (i: object) => hooks().PostToolUse.at(-1).hooks[0]({ tool_use_id: "t", ...i });
  assert.deepEqual(await post({ agent_id: "sub" }), {});
  assert.match((await post({})).hookSpecificOutput.additionalContext, /end your turn/);
  assert.deepEqual(await post({}), {});
  assert.equal(options().env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "1000000");
  assert.equal(options().settings.idleCompaction, false);
  s.stop();
});

// ---- subscription-only kill switch (ADR 0037) --------------------------------------------------

// init carries `apiKeySource`; then one turn. `seen.signal` is the SDK abort signal (the real SDK kills the CLI on it).
function keyedQuery(apiKeySource: string, seen: { env?: any; signal?: AbortSignal; turns: number }) {
  return (params: { prompt: AsyncIterable<any>; options: any }) => {
    seen.env = params.options.env;
    seen.signal = params.options.abortController.signal;
    const gen = (async function* () {
      yield { type: "system", subtype: "init", session_id: "claude-k", model: "claude-x", apiKeySource };
      const it = params.prompt[Symbol.asyncIterator]();
      await it.next();
      seen.turns++;
      yield { type: "result", subtype: "success", total_cost_usd: 0 };
    })();
    // A subscription account, so only the init frame decides here (the account check has its own tests).
    return Object.assign(gen, { accountInfo: async () => SUB_ACCOUNT });
  };
}

const SUB_ACCOUNT = { apiProvider: "firstParty", subscriptionType: "Claude Max", email: "user@example.com" };

const KEY_SOURCES = ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key", "user", "project", "org", "temporary", "oauth"];

for (const source of KEY_SOURCES) {
  test(`init with apiKeySource ${source}: session stopped, one system_alert, audited without a secret`, async () => {
    const db = seedDb();
    const ws = fakeWs();
    const seen = { turns: 0 } as { env?: any; signal?: AbortSignal; turns: number };
    const s = new ClaudeSession(db, "s1", "/tmp", keyedQuery(source, seen));
    let ended = 0;
    s.onEnded = () => ended++;
    s.attach(ws);
    s.start();
    s.pushUser("hi");
    await waitFor(() => ws.closed.length > 0);
    await sleep(20);
    assert.deepEqual(ws.closed[0], [1000, "blocked: model API key"]);
    assert.equal(ended, 1);
    assert.equal(seen.signal!.aborted, true, "the SDK query is aborted");
    assert.ok(!ws.frames.some((f: any) => f.t === "init" || f.t === "result"), "nothing after init reaches clients");
    assert.match(ws.frames.find((f: any) => f.t === "error").message, /Claude subscription only/);
    const alerts = db.prepare("SELECT * FROM inbox WHERE kind = 'system_alert'").all() as any[];
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].target_kind, "system");
    assert.equal(alerts[0].target_id, "api-key-billing");
    assert.equal(alerts[0].count, 1);
    const audits = db.prepare("SELECT detail FROM events WHERE kind = 'session.blocked_api_key'").all() as any[];
    assert.equal(audits.length, 1);
    assert.equal(audits[0].detail, `s1:${source}`);
    assert.equal((db.prepare("SELECT status FROM sessions WHERE id = 's1'").get() as any).status, "stale");
  });
}

test("init with the subscription value (apiKeySource none) proceeds normally on a scrubbed env", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const seen = { turns: 0 } as { env?: any; signal?: AbortSignal; turns: number };
  const name = "ANTHROPIC_API_KEY";
  const saved = process.env[name];
  process.env[name] = "fake-value";
  try {
    const s = new ClaudeSession(db, "s1", "/tmp", keyedQuery("none", seen));
    s.attach(ws);
    s.start();
    s.pushUser("hi");
    await waitFor(() => ws.frames.some((f: any) => f.t === "result"));
    assert.equal(seen.turns, 1);
    assert.equal(seen.env[name], undefined, "the session's env is scrubbed");
    assert.equal(ws.closed.length, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE kind = 'system_alert'").get() as any).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'session.blocked_api_key'").get() as any).n, 0);
    s.stop();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
});

// Like the real SDK: accountInfo() answers at startup, init only follows the first user message.
// `seen.pulled` counts user messages the session handed to the SDK.
function accountQuery(account: unknown, init: Record<string, unknown>, seen: { pulled: number; signal?: AbortSignal }) {
  return (params: { prompt: AsyncIterable<any>; options: any }) => {
    seen.signal = params.options.abortController.signal;
    const gen = (async function* () {
      const first = await params.prompt[Symbol.asyncIterator]().next();
      if (first.done) return;
      seen.pulled++;
      yield { type: "system", subtype: "init", session_id: "claude-a", model: "claude-x", ...init };
      yield { type: "result", subtype: "success", total_cost_usd: 0 };
    })();
    return Object.assign(gen, { accountInfo: async () => account });
  };
}

async function runBlocked(account: unknown, init: Record<string, unknown>) {
  const db = seedDb();
  const ws = fakeWs();
  const seen = { pulled: 0 } as { pulled: number; signal?: AbortSignal };
  const s = new ClaudeSession(db, "s1", "/tmp", accountQuery(account, init, seen));
  let ended = 0;
  s.onEnded = () => ended++;
  s.attach(ws);
  s.pushUser("hi"); // queued before start, like a create-with-prompt session
  s.start();
  await waitFor(() => ws.closed.length > 0);
  await sleep(20);
  const audits = (db.prepare("SELECT detail FROM events WHERE kind = 'session.blocked_api_key'").all() as any[]).map((r) => r.detail);
  const alerts = (db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE kind = 'system_alert'").get() as any).n;
  return { ws, seen, ended, audits, alerts, status: (db.prepare("SELECT status FROM sessions WHERE id = 's1'").get() as any).status };
}

for (const [name, account, label] of [
  ["a bearer token (no subscription)", { apiProvider: "firstParty", tokenSource: "ANTHROPIC_AUTH_TOKEN" }, "no subscription"],
  ["an API key", { apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY", tokenSource: "claude.ai" }, "ANTHROPIC_API_KEY"],
  ["Bedrock", { apiProvider: "bedrock" }, "provider bedrock"],
  ["Vertex with a subscription name", { apiProvider: "vertex", subscriptionType: "Claude Max" }, "provider vertex"],
  ["no account at all", {}, "provider unknown"],
] as const) {
  test(`account check: ${name} is blocked before the first user message is sent`, async () => {
    const r = await runBlocked(account, { apiKeySource: "none" });
    assert.equal(r.seen.pulled, 0, "no user message reached the SDK");
    assert.deepEqual(r.ws.closed[0], [1000, "blocked: model API key"]);
    assert.equal(r.seen.signal!.aborted, true);
    assert.equal(r.ended, 1);
    assert.deepEqual(r.audits, [`s1:${label}`]);
    assert.equal(r.alerts, 1);
    assert.equal(r.status, "stale");
  });
}

test("account check: a failing accountInfo() blocks before the first user message (fail closed)", async () => {
  const failing = { then: (_: unknown, reject: (e: Error) => void) => reject(new Error("boom")) };
  const r = await runBlocked(failing, { apiKeySource: "none" });
  assert.equal(r.seen.pulled, 0);
  assert.deepEqual(r.audits, ["s1:account unknown"]);
});

test("account check: the CLI dying (earlyoom) ends the session as a crash, not a block; nothing is sent", async () => {
  const died = { then: (_: unknown, reject: (e: Error) => void) => reject(new Error("Claude Code process terminated by signal SIGTERM")) };
  const r = await runBlocked(died, { apiKeySource: "none" });
  assert.equal(r.seen.pulled, 0, "no user message reached the SDK");
  assert.deepEqual(r.ws.closed[0], [1012, "session ended"]);
  assert.equal(r.ended, 1);
  assert.deepEqual(r.audits, []);
  assert.equal(r.alerts, 0);
  assert.notEqual(r.status, "stale");
});

for (const accountFirst of [true, false]) {
  test(`account check: the CLI dying fails accountInfo and the stream (${accountFirst ? "account" : "stream"} first): one error, one 1012`, async () => {
    const db = seedDb();
    const ws = fakeWs();
    const err = () => new Error("Claude Code process terminated by signal SIGTERM");
    const fn = (params: { prompt: AsyncIterable<any> }) => {
      const gen = (async function* () {
        await sleep(accountFirst ? 10 : 0);
        throw err();
        yield* params.prompt; // never reached: nothing is sent
      })();
      return Object.assign(gen, { accountInfo: async () => { await sleep(accountFirst ? 0 : 10); throw err(); } });
    };
    const s = new ClaudeSession(db, "s1", "/tmp", fn as any);
    let ended = 0;
    s.onEnded = () => ended++;
    s.attach(ws);
    s.pushUser("hi");
    s.start();
    await waitFor(() => ws.closed.length > 0);
    await sleep(30);
    assert.deepEqual(ws.closed, [[1012, "session ended"]]);
    assert.equal(ws.frames.filter((m: any) => m.t === "error").length, 1);
    assert.equal(ended, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'session.blocked_api_key'").get() as any).n, 0);
  });
}

test("init without apiKeySource on a query that has accountInfo (the real SDK shape) is blocked (fail closed)", async () => {
  const r = await runBlocked(SUB_ACCOUNT, {});
  assert.deepEqual(r.ws.closed[0], [1000, "blocked: model API key"]);
  assert.deepEqual(r.audits, ["s1:missing"]);
  assert.equal(r.alerts, 1);
});

test("a key-shaped value from the SDK never reaches the audit, the error frame or the log", async () => {
  const secret = ["sk", "ant", "api03", "Z".repeat(40)].join("-");
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
  try {
    for (const [account, init] of [
      [{ apiProvider: "firstParty", apiKeySource: secret }, { apiKeySource: "none" }],
      [{ apiProvider: secret, subscriptionType: "Claude Max" }, { apiKeySource: "none" }],
      [SUB_ACCOUNT, { apiKeySource: secret }],
    ] as const) {
      const r = await runBlocked(account, init);
      assert.equal(r.audits.length, 1);
      assert.match(r.audits[0], /unknown/);
      const text = JSON.stringify([r.audits, r.ws.frames, r.ws.closed, logged]);
      assert.ok(!text.includes(secret) && !text.includes("ZZZZ"), "the raw value is never echoed");
    }
  } finally {
    console.error = orig;
  }
});

test("a subscription account passes the check and the first message is sent", async () => {
  const db = seedDb();
  const ws = fakeWs();
  const seen = { pulled: 0 } as { pulled: number; signal?: AbortSignal };
  const s = new ClaudeSession(db, "s1", "/tmp", accountQuery(SUB_ACCOUNT, { apiKeySource: "none" }, seen));
  s.attach(ws);
  s.start();
  s.pushUser("hi");
  await waitFor(() => ws.frames.some((f: any) => f.t === "result"));
  assert.equal(seen.pulled, 1);
  assert.equal(ws.closed.length, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'session.blocked_api_key'").get() as any).n, 0);
  s.stop();
});

test("a non-loopback gateway URL refuses the session before any query starts", async () => {
  const db = seedDb();
  const ws = fakeWs();
  let started = 0;
  const saved = process.env.VIBE_GATEWAY_URL;
  process.env.VIBE_GATEWAY_URL = "https://gateway.example.com";
  try {
    const s = new ClaudeSession(db, "s1", "/tmp", (() => {
      started++;
      return (async function* () {})();
    }) as any);
    s.attach(ws);
    s.start();
    assert.equal(started, 0);
    assert.deepEqual(ws.closed[0], [1000, "blocked: gateway refused"]);
    assert.match(ws.frames.find((f: any) => f.t === "error").message, /loopback host/);
  } finally {
    if (saved === undefined) delete process.env.VIBE_GATEWAY_URL;
    else process.env.VIBE_GATEWAY_URL = saved;
  }
});
