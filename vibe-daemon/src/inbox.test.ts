// Inbox (ADR 0033): notify() stacking + push rules + focus suppression, resolve(), REST,
// maintenance, and the /events socket's auth and focus frames. The push sender is injected,
// so nothing talks to Firebase.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { openDb, type DB } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import { PermissionGate } from "./permission-gate.js";
import {
  PUSH_KINDS,
  addEventsClient,
  inboxMaintenance,
  notify,
  notifySession,
  resolve,
  sectionOf,
  setFocus,
  type InboxKind,
} from "./inbox.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function seed() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p1", "/tmp", "p", "unknown");
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at) VALUES (?,?,?,?,?)").run("s1", "p1", "claude", "live", new Date().toISOString());
  const sent: { data: Record<string, string>; ttl: number }[] = [];
  const send = (_db: DB, data: Record<string, string>, ttl: number) => void sent.push({ data, ttl });
  return { db, sent, send };
}
const sess = (id = "s1") => ({ kind: "session" as const, id });
const stub = () => {
  const frames: any[] = [];
  return { frames, send: (t: string) => void frames.push(JSON.parse(t)) };
};

test("push set and TTLs match the protocol", () => {
  const push: InboxKind[] = ["permission", "question", "cli_permission", "cli_question", "ticket_awaiting_approval", "ticket_still_broken", "ticket_urgent", "merge_ready", "merge_bounced", "limit_paused", "limit_gave_up", "system_alert", "budget_paused", "verify_failed"];
  assert.deepEqual([...PUSH_KINDS].sort(), [...push].sort());
});

test("notify inserts, then stacks: count+1, read and snooze cleared, same row", () => {
  const { db, send } = seed();
  const a = notify(db, { kind: "permission", projectId: "p1", target: sess() }, send)!;
  assert.equal(a.count, 1);
  assert.ok(a.id.startsWith("ib_"));
  db.prepare("UPDATE inbox SET read_at = ?, snoozed_until = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z", a.id);
  const b = notify(db, { kind: "permission", projectId: "p1", target: sess() }, send)!;
  assert.equal(b.id, a.id);
  assert.equal(b.count, 2);
  assert.equal(b.readAt, null, "a read row becomes unread again");
  assert.equal(b.snoozedUntil, null, "a snoozed row un-snoozes");
  assert.ok(b.updatedAt >= a.updatedAt);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM inbox").get() as any).c, 1);
});

test("a different kind, a different target, or a done row does not stack", () => {
  const { db, send } = seed();
  const a = notify(db, { kind: "permission", projectId: "p1", target: sess() }, send)!;
  const q = notify(db, { kind: "question", projectId: "p1", target: sess() }, send)!;
  const other = notify(db, { kind: "permission", projectId: null, target: { kind: "system", id: "s1" } }, send)!;
  assert.equal(new Set([a.id, q.id, other.id]).size, 3);
  resolve(db, { targetKind: "session", targetId: "s1", kind: "permission" });
  const again = notify(db, { kind: "permission", projectId: "p1", target: sess() }, send)!;
  assert.notEqual(again.id, a.id);
  assert.equal(again.count, 1);
});

test("project-less target works", () => {
  const { db, send } = seed();
  const n = notify(db, { kind: "system_alert", projectId: null, target: { kind: "system", id: "system" } }, send)!;
  assert.equal(n.projectId, null);
});

test("push kind sends the exact content-free payload; TTL 120 s for permission, 1 h otherwise", () => {
  const { db, sent, send } = seed();
  const n = notify(db, { kind: "permission", projectId: "p1", target: sess() }, send)!;
  assert.deepEqual(sent[0], { data: { type: "permission", inboxId: n.id, target: "session", targetId: "s1", sessionId: "s1" }, ttl: 120_000 });
  notify(db, { kind: "question", projectId: "p1", target: sess() }, send);
  assert.equal(sent[1].ttl, 3_600_000);
  notify(db, { kind: "cli_permission", projectId: "p1", target: sess() }, send);
  assert.equal(sent[2].ttl, 120_000);
  for (const s of sent) assert.deepEqual(Object.keys(s.data).sort(), ["inboxId", "sessionId", "target", "targetId", "type"], "no text fields");
});

test("non-session targets carry sessionId only when the caller passes it; system has none", () => {
  const { db, sent, send } = seed();
  notify(db, { kind: "merge_ready", projectId: "p1", target: { kind: "merge", id: "m1" }, sessionId: "s1" }, send);
  assert.equal(sent[0].data.target, "merge");
  assert.equal(sent[0].data.targetId, "m1");
  assert.equal(sent[0].data.sessionId, "s1");
  notify(db, { kind: "system_alert", projectId: null, target: { kind: "system", id: "system" } }, send);
  assert.equal("sessionId" in sent[1].data, false);
});

test("feed-only kinds write a row but never push", () => {
  const { db, sent, send } = seed();
  for (const kind of ["done", "task_review", "cli_waiting", "limit_continued", "usage_reset", "ticket_reply", "ticket_confirmed", "ticket_auto_closed"] as InboxKind[]) {
    assert.ok(notify(db, { kind, projectId: "p1", target: sess() }, send));
  }
  assert.equal(sent.length, 0);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM inbox").get() as any).c, 8);
});

test("a push failure (throwing sender) never throws into the caller; the row stays", () => {
  const { db } = seed();
  const n = notify(db, { kind: "permission", projectId: "p1", target: sess() }, () => {
    throw new Error("fcm down");
  });
  assert.equal(n, null);
  assert.equal((db.prepare("SELECT COUNT(*) c FROM inbox").get() as any).c, 1);
});

test("notifySession resolves the project from the session row", () => {
  const { db, send } = seed();
  assert.equal(notifySession(db, "done", "s1", send)!.projectId, "p1");
  assert.equal(notifySession(db, "done", "nope", send)!.projectId, null);
});

test("focus: no sockets pushes, a focused socket suppresses, closing it pushes again", () => {
  const { db, sent, send } = seed();
  notify(db, { kind: "permission", projectId: "p1", target: sess() }, send);
  assert.equal(sent.length, 1, "no sockets: fail open");

  const c = stub();
  const detach = addEventsClient(db, c);
  notify(db, { kind: "permission", projectId: "p1", target: sess() }, send);
  assert.equal(sent.length, 2, "connected but no focus frame yet: fail open");

  setFocus(db, c, true);
  notify(db, { kind: "permission", projectId: "p1", target: sess() }, send);
  assert.equal(sent.length, 2, "focused: suppressed");
  assert.equal(c.frames.length, 2, "the row is still written and broadcast");

  const other = stub();
  addEventsClient(db, other);
  setFocus(db, c, false);
  notify(db, { kind: "permission", projectId: "p1", target: sess() }, send);
  assert.equal(sent.length, 3, "an unfocused socket does not suppress");

  setFocus(db, c, true);
  detach(); // the focused socket closes
  notify(db, { kind: "permission", projectId: "p1", target: sess() }, send);
  assert.equal(sent.length, 4, "closed counts as unfocused");
});

test("notify broadcasts inbox.upsert with the row, ids/kinds/counts only", () => {
  const { db, send } = seed();
  const c = stub();
  addEventsClient(db, c);
  const n = notify(db, { kind: "done", projectId: "p1", target: sess() }, send)!;
  assert.deepEqual(c.frames, [{ t: "inbox.upsert", item: n }]);
  assert.deepEqual(Object.keys(n).sort(), ["count", "createdAt", "doneAt", "id", "kind", "projectId", "readAt", "section", "snoozedUntil", "targetId", "targetKind", "updatedAt"]);
});

test("resolve marks open rows done and broadcasts inbox.remove; kind narrows it", () => {
  const { db, send } = seed();
  const p = notify(db, { kind: "permission", projectId: "p1", target: sess() }, send)!;
  const q = notify(db, { kind: "question", projectId: "p1", target: sess() }, send)!;
  const c = stub();
  addEventsClient(db, c);
  resolve(db, { targetKind: "session", targetId: "s1", kind: "permission" });
  assert.deepEqual(c.frames, [{ t: "inbox.remove", id: p.id }]);
  assert.ok((db.prepare("SELECT done_at FROM inbox WHERE id = ?").get(p.id) as any).done_at);
  assert.equal((db.prepare("SELECT done_at FROM inbox WHERE id = ?").get(q.id) as any).done_at, null);
  resolve(db, { targetKind: "session", targetId: "s1" });
  assert.ok((db.prepare("SELECT done_at FROM inbox WHERE id = ?").get(q.id) as any).done_at);
  resolve(db, { targetKind: "session", targetId: "s1" }); // nothing left: no more frames
  assert.equal(c.frames.length, 2);
});

test("maintenance wakes due snoozed rows without a push and purges rows done > 30 days ago", () => {
  const { db, sent, send } = seed();
  const due = notify(db, { kind: "done", projectId: "p1", target: sess() }, send)!;
  const later = notify(db, { kind: "question", projectId: "p1", target: sess() }, send)!;
  const old = notify(db, { kind: "permission", projectId: "p1", target: sess() }, send)!;
  const fresh = notify(db, { kind: "cli_waiting", projectId: "p1", target: sess() }, send)!;
  sent.length = 0;
  const now = new Date("2026-06-01T00:00:00.000Z");
  db.prepare("UPDATE inbox SET snoozed_until = ?, read_at = ? WHERE id = ?").run("2026-05-31T00:00:00.000Z", "2026-05-30T00:00:00.000Z", due.id);
  db.prepare("UPDATE inbox SET snoozed_until = ? WHERE id = ?").run("2026-06-02T00:00:00.000Z", later.id);
  db.prepare("UPDATE inbox SET done_at = ? WHERE id = ?").run("2026-04-01T00:00:00.000Z", old.id);
  db.prepare("UPDATE inbox SET done_at = ? WHERE id = ?").run("2026-05-20T00:00:00.000Z", fresh.id);
  const c = stub();
  addEventsClient(db, c);
  assert.deepEqual(inboxMaintenance(db, now), { woken: 1, purged: 1 });
  const woke = db.prepare("SELECT * FROM inbox WHERE id = ?").get(due.id) as any;
  assert.equal(woke.snoozed_until, null);
  assert.equal(woke.read_at, null);
  assert.equal(c.frames.length, 1);
  assert.equal(c.frames[0].t, "inbox.upsert");
  assert.equal(sent.length, 0, "no push on wake");
  assert.ok((db.prepare("SELECT snoozed_until FROM inbox WHERE id = ?").get(later.id) as any).snoozed_until, "not yet due");
  assert.equal(db.prepare("SELECT 1 FROM inbox WHERE id = ?").get(old.id), undefined);
  assert.ok(db.prepare("SELECT 1 FROM inbox WHERE id = ?").get(fresh.id), "done 12 days ago is kept");
});

test("every former notifyDevices caller goes through notify (notifyDevices only in push.ts / inbox.ts)", () => {
  const dir = new URL(".", import.meta.url).pathname;
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
    if (f === "push.ts" || f === "inbox.ts") continue;
    assert.ok(!readFileSync(join(dir, f), "utf8").includes("notifyDevices"), `${f} must not call notifyDevices`);
  }
});

// ---- REST + socket ---------------------------------------------------------------------

async function setup() {
  const { db, send } = seed();
  const app = await buildApp(db);
  const { token } = (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "pixel" } })).json();
  db.exec("DELETE FROM inbox"); // the pairing itself raised the new-device alert (device-alert.test.ts)
  const auth = { authorization: `Bearer ${token}` };
  return { db, app, auth, token, send };
}

test("GET /inbox filters by state and project, newest first; 404 for a missing id", async () => {
  const { db, app, auth, send } = await setup();
  db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run("p2", "/tmp/2", "p2", "unknown");
  const a = notify(db, { kind: "done", projectId: "p1", target: sess() }, send)!;
  await sleep(3);
  const b = notify(db, { kind: "question", projectId: "p1", target: sess() }, send)!;
  await sleep(3);
  const c = notify(db, { kind: "merge_ready", projectId: "p2", target: { kind: "merge", id: "m1" } }, send)!;
  const get = async (q: string) => (await app.inject({ method: "GET", url: `/inbox${q}`, headers: auth })).json().map((r: any) => r.id);

  assert.deepEqual(await get(""), [c.id, b.id, a.id], "newest updatedAt first");
  assert.deepEqual(await get("?project=p2"), [c.id]);

  await app.inject({ method: "POST", url: `/inbox/${a.id}/read`, headers: auth });
  assert.deepEqual(await get("?state=unread"), [c.id, b.id]);
  assert.deepEqual(await get("?state=open"), [c.id, b.id, a.id]);

  const until = new Date(Date.now() + 3_600_000).toISOString();
  await app.inject({ method: "POST", url: `/inbox/${b.id}/snooze`, headers: auth, payload: { until } });
  assert.deepEqual(await get("?state=open"), [c.id, a.id], "a snoozed row is not open");
  assert.deepEqual(await get("?state=snoozed"), [b.id]);

  await app.inject({ method: "POST", url: `/inbox/${c.id}/done`, headers: auth });
  assert.deepEqual(await get("?state=done"), [c.id]);
  assert.deepEqual(await get("?state=open"), [a.id]);

  assert.deepEqual(await get(`?before=${encodeURIComponent(b.updatedAt)}`), [a.id], "before is an updatedAt cursor");
  assert.equal((await app.inject({ method: "GET", url: "/inbox?state=bogus", headers: auth })).statusCode, 400);
  assert.equal((await app.inject({ method: "GET", url: "/inbox?before=nope", headers: auth })).statusCode, 400);

  const one = await app.inject({ method: "GET", url: `/inbox/${a.id}`, headers: auth });
  assert.equal(one.statusCode, 200);
  assert.equal(one.json().id, a.id);
  assert.ok(one.json().readAt);
  assert.equal((await app.inject({ method: "GET", url: "/inbox/ib_nope", headers: auth })).statusCode, 404);
});

test("read/done/snooze return 204, broadcast, and validate; unknown id 404; auth required", async () => {
  const { db, app, auth, send } = await setup();
  const n = notify(db, { kind: "done", projectId: "p1", target: sess() }, send)!;
  const c = stub();
  addEventsClient(db, c);
  const post = (path: string, payload?: unknown) => app.inject({ method: "POST", url: `/inbox/${n.id}/${path}`, headers: auth, payload: payload as any });

  assert.equal((await post("read")).statusCode, 204);
  assert.equal(c.frames.at(-1).t, "inbox.upsert");
  assert.ok(c.frames.at(-1).item.readAt);

  const until = new Date(Date.now() + 60_000).toISOString();
  assert.equal((await post("snooze", { until })).statusCode, 204);
  assert.equal(c.frames.at(-1).item.snoozedUntil, until);
  assert.equal((await post("snooze", { until: "2000-01-01T00:00:00Z" })).statusCode, 400, "past");
  assert.equal((await post("snooze", { until: "tomorrow-ish" })).statusCode, 400, "not ISO");
  assert.equal((await post("snooze", {})).statusCode, 400, "missing");

  assert.equal((await post("done")).statusCode, 204);
  assert.deepEqual(c.frames.at(-1), { t: "inbox.remove", id: n.id });

  for (const p of ["read", "done", "snooze"]) {
    const r = await app.inject({ method: "POST", url: `/inbox/ib_nope/${p}`, headers: auth, payload: { until } });
    assert.equal(r.statusCode, 404, p);
  }
  assert.equal((await app.inject({ method: "GET", url: "/inbox" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: `/inbox/${n.id}/read` })).statusCode, 401);
});

test("/events websocket: missing or bad token is refused, a good one connects and focus drives suppression", async (t) => {
  const { db, app, token, send } = await setup();
  await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/events`;

  const refused = (headers?: Record<string, string>) =>
    new Promise<number | "open">((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on("open", () => {
        ws.close();
        resolve("open");
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.on("error", () => {});
    });
  assert.equal(await refused(), 401, "no token");
  assert.equal(await refused({ authorization: "Bearer nope" }), 401, "bad token");

  const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  const frames: any[] = [];
  ws.on("message", (m) => frames.push(JSON.parse(m.toString())));
  await new Promise((r) => ws.on("open", r));
  await sleep(20);
  assert.equal(frames.length, 0, "no backlog on connect");

  const sent: unknown[] = [];
  const push = () => notify(db, { kind: "permission", projectId: "p1", target: sess() }, () => void sent.push(1));
  push();
  await sleep(30);
  assert.equal(frames.at(-1).t, "inbox.upsert");
  assert.equal(sent.length, 1, "connected, never reported focus: push");

  ws.send(JSON.stringify({ t: "focus", focused: true }));
  await sleep(30);
  push();
  assert.equal(sent.length, 1, "focused: suppressed");

  ws.send("not json"); // garbage and bad shapes are ignored, not fatal
  ws.send(JSON.stringify({ t: "focus", focused: "yes" }));
  await sleep(30);
  push();
  assert.equal(sent.length, 1, "bad frames did not change focus");
  assert.equal(ws.readyState, WebSocket.OPEN);

  ws.close();
  await sleep(50);
  push();
  assert.equal(sent.length, 2, "focused socket closed: push again");
});

test("permission gate: the inbox row goes done when the last waiting request is settled", async () => {
  const { db, send } = seed();
  const gate = new PermissionGate(
    db, "s1", () => {}, 50, null,
    () => void notifySession(db, "permission", "s1", send),
    undefined,
    () => resolve(db, { targetKind: "session", targetId: "s1", kind: "permission" }),
  );
  gate.setAutoAllow(false);
  const a = gate.request("Bash", { command: "ls" }, { toolUseID: "t1" });
  void gate.request("Bash", { command: "pwd" }, { toolUseID: "t2" });
  const row = () => db.prepare("SELECT count, done_at FROM inbox").get() as any;
  assert.equal(row().count, 2, "two prompts stack on one row");
  gate.onPermission("t1", true);
  await a;
  assert.equal(row().done_at, null, "one still waiting");
  await sleep(120); // t2 times out
  assert.ok(row().done_at, "timeout of the last one settles the row");
});

test("read and snooze on a done row: 409 and no broadcast; snooze rejects odd years", async () => {
  const { db, app, auth, send } = await setup();
  const n = notify(db, { kind: "done", projectId: "p1", target: sess() }, send)!;
  const post = (path: string, payload?: unknown) => app.inject({ method: "POST", url: `/inbox/${n.id}/${path}`, headers: auth, payload: payload as any });
  for (const until of ["+010000-01-01T00:00:00Z", "10000-01-01T00:00:00Z", "99999-01-01T00:00:00Z", "-000001-01-01T00:00:00Z"]) {
    assert.equal((await post("snooze", { until })).statusCode, 400, until);
  }
  assert.equal((await post("snooze", { until: "9999-12-31T00:00:00Z" })).statusCode, 204, "year 9999 is fine");
  assert.equal((await post("done")).statusCode, 204);
  const c = stub();
  addEventsClient(db, c);
  assert.equal((await post("read")).statusCode, 409);
  assert.equal((await post("snooze", { until: new Date(Date.now() + 60_000).toISOString() })).statusCode, 409);
  assert.equal(c.frames.length, 0, "nothing broadcast");
});

test("/events: an oversize client frame closes the socket 1009; revoking the device closes it 4401 and it stops suppressing push", async (t) => {
  const { db, app, token, send } = await setup();
  const second = (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "pc" } })).json();
  await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/events`;
  const open = async (tok: string) => {
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${tok}` } });
    const closed = new Promise<number>((r) => ws.on("close", (c) => r(c)));
    await new Promise((r) => ws.on("open", r));
    return { ws, closed };
  };

  const big = await open(token);
  big.ws.send("x".repeat(1000));
  assert.equal(await big.closed, 1009);

  const dev = await open(second.token);
  dev.ws.send(JSON.stringify({ t: "focus", focused: true }));
  await sleep(30);
  const sent: unknown[] = [];
  const push = () => notify(db, { kind: "permission", projectId: "p1", target: sess() }, () => void sent.push(1));
  push();
  assert.equal(sent.length, 0, "focused device suppresses");
  const del = await app.inject({ method: "DELETE", url: `/devices/${second.device_id}`, headers: { authorization: `Bearer ${token}` } });
  assert.equal(del.statusCode, 204);
  assert.equal(await dev.closed, 4401);
  await sleep(20);
  push();
  assert.equal(sent.length, 1, "revoked socket no longer suppresses");
});

test("GET /events over plain HTTP is still the audit log", async () => {
  const { app, auth } = await setup();
  const res = await app.inject({ method: "GET", url: "/events", headers: auth });
  assert.equal(res.statusCode, 200);
  assert.ok(Array.isArray(res.json()));
});

// ---- sections + title/context join (proposal 79 U1b) -----------------------------------------

test("sectionOf: every kind maps to needs_you, review or fyi; done stays in review", () => {
  const review: InboxKind[] = ["task_review", "done"];
  const fyi: InboxKind[] = ["ticket_reply", "ticket_confirmed", "ticket_auto_closed", "usage_reset", "headroom_wait", "limit_continued", "orphan_process"];
  const needs: InboxKind[] = [
    "permission", "question", "cli_permission", "cli_question", "cli_waiting", "merge_ready", "merge_bounced", "budget_paused",
    "verify_failed", "limit_paused", "limit_gave_up", "ticket_awaiting_approval", "ticket_still_broken",
    "ticket_urgent", "system_alert", "run_stalled",
  ];
  for (const k of review) assert.equal(sectionOf(k), "review", k);
  for (const k of fyi) assert.equal(sectionOf(k), "fyi", k);
  for (const k of needs) assert.equal(sectionOf(k), "needs_you", k);
  assert.equal(review.length + fyi.length + needs.length, 25, "every InboxKind listed once");
  for (const k of PUSH_KINDS) assert.equal(sectionOf(k), "needs_you", `push kind ${k} is blocking`);
});

test("GET /inbox joins the target's title and one-line context per kind; the row itself stays text-free", async () => {
  const { db, app, auth, send } = await setup();
  const now = new Date().toISOString();
  db.prepare("UPDATE sessions SET title = ?, worktree_branch = ? WHERE id = 's1'").run("Release prep", "vibe/s1");
  db.prepare("INSERT INTO sessions (id, project_id, kind, status, created_at, title) VALUES (?,?,?,?,?,?)").run("s2", "p1", "claude", "live", now, "Asker");
  db.prepare("INSERT INTO messages (id, session_id, role, tool_json, ts) VALUES (?,?,?,?,?)").run("m1", "s1", "tool", JSON.stringify({ id: "tu1", name: "Bash", input: { command: "npm publish" } }), now);
  db.prepare("INSERT INTO messages (id, session_id, role, tool_json, ts) VALUES (?,?,?,?,?)").run(
    "m2", "s2", "tool", JSON.stringify({ id: "tu2", name: "AskUserQuestion", input: { questions: [{ question: "Which\n  branch?" }] } }), now);
  const tk = db.prepare(
    "INSERT INTO tickets (project_id, number, type, state, title, summary, text, slug, author, priority, created_at, updated_at, state_changed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run("p1", 23, "bug", "proposed", "Login fails on iOS", "After the 2.1 update the button does nothing", "t", "login", "Sam", "urgent", now, now, now);
  db.prepare("INSERT INTO tasks (id, project_id, title, state, session_id, created_at, updated_at, budget_usd, step_key, run_id) VALUES (?,?,?,?,?,?,?,?,?,?)").run(
    "k1", "p1", "Fix pager", "running", "s1", now, now, 5, "T1", "r1");
  db.prepare("UPDATE sessions SET total_cost_usd = 4.8, task_id = 'k1' WHERE id = 's1'").run();
  db.prepare("INSERT INTO runs (id, project_id, orchestrator_session_id, title, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)").run("r1", "p1", "s2", "Nightly", "running", now, now);
  db.prepare("INSERT INTO run_events (run_id, ts, kind, task_id, data) VALUES (?,?,?,?,?)").run("r1", now, "verify_result", "k1", JSON.stringify({ key: "T1", decision: "failed", reason: "tests still red" }));
  db.prepare("INSERT INTO run_events (run_id, ts, kind, task_id, data) VALUES (?,?,?,?,?)").run("r1", now, "step_deferred", "k1", JSON.stringify({ key: "T1", reason: "waiting for capacity" }));
  db.prepare("INSERT INTO merge_queue (id, project_id, task_id, session_id, target, state, result, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run(
    "mq1", "p1", "k1", "s1", "main", "awaiting_approval",
    JSON.stringify({ diffstat: " a.ts | 80 +++\n 2 files changed, 84 insertions(+), 3 deletions(-)\n", test_ok: true, untested: false }), now, now);

  const n = (kind: InboxKind, target: { kind: any; id: string }) => notify(db, { kind, projectId: "p1", target }, send)!;
  const rows = {
    ticket: n("ticket_awaiting_approval", { kind: "ticket", id: String(tk.lastInsertRowid) }),
    merge: n("merge_ready", { kind: "merge", id: "mq1" }),
    budget: n("budget_paused", { kind: "task", id: "k1" }),
    verify: n("verify_failed", { kind: "task", id: "k1" }),
    run: n("run_stalled", { kind: "run", id: "r1" }),
    perm: n("permission", sess("s1")),
    question: n("question", sess("s2")),
    system: notify(db, { kind: "system_alert", projectId: null, target: { kind: "system", id: "system" } }, send)!,
  };
  n("permission", sess("s1")); // stacks

  const list = (await app.inject({ method: "GET", url: "/inbox", headers: auth })).json() as any[];
  const by = (id: string) => list.find((r) => r.id === id);
  const pick = (id: string) => ({ title: by(id).title, context: by(id).context, section: by(id).section });
  assert.deepEqual(pick(rows.ticket.id), { title: "Login fails on iOS", context: "#23 · bug · Sam · After the 2.1 update the button does nothing · urgent", section: "needs_you" });
  assert.deepEqual(pick(rows.merge.id), { title: "Fix pager", context: "vibe/s1 → main · 2 files +84 −3 · tests passed", section: "needs_you" });
  assert.deepEqual(pick(rows.budget.id), { title: "Fix pager", context: "$4.80 / $5.00", section: "needs_you" });
  assert.deepEqual(pick(rows.verify.id), { title: "Fix pager", context: "T1 · tests still red", section: "needs_you" });
  assert.deepEqual(pick(rows.run.id), { title: "Nightly", context: "running · T1 · waiting for capacity", section: "needs_you" });
  assert.deepEqual(pick(rows.perm.id), { title: "Release prep", context: "Bash", section: "needs_you" });
  assert.equal(by(rows.perm.id).count, 2, "the stack count rides along");
  assert.deepEqual(pick(rows.question.id), { title: "Asker", context: "Which branch?", section: "needs_you" });
  assert.deepEqual(pick(rows.system.id), { title: "System alert", context: "", section: "needs_you" });

  const one = (await app.inject({ method: "GET", url: `/inbox/${rows.ticket.id}`, headers: auth })).json();
  assert.equal(one.title, "Login fails on iOS", "GET /inbox/:id joins too");

  // Stored row and /events frames carry no text (ADR 0033).
  const stored = db.prepare("SELECT * FROM inbox WHERE id = ?").get(rows.ticket.id) as Record<string, unknown>;
  assert.ok(!JSON.stringify(stored).includes("Login"));
  const c = stub();
  addEventsClient(db, c);
  n("ticket_awaiting_approval", { kind: "ticket", id: String(tk.lastInsertRowid) });
  assert.equal(c.frames[0].item.section, "needs_you");
  assert.ok(!("title" in c.frames[0].item) && !("context" in c.frames[0].item), "frames stay text-free");
});

test("GET /inbox: a permission row names a tool only when exactly one call waits (parallel calls never show the wrong name)", async () => {
  const { db, app, auth, send } = await setup();
  const now = new Date().toISOString();
  const tool = (id: string, j: object) => db.prepare("INSERT INTO messages (id, session_id, role, tool_json, ts) VALUES (?,?,?,?,?)").run(id, "s1", "tool", JSON.stringify(j), now);
  // One assistant turn, two parallel calls: Read already ran, Bash waits for approval (stored after Read).
  tool("m1", { id: "tu1", name: "Bash", input: { command: "rm -rf build" } });
  tool("m2", { id: "tu2", name: "Read", input: { file_path: "x" }, result: "ok", isError: false });
  const row = notify(db, { kind: "permission", projectId: "p1", target: sess("s1") }, send)!;
  const ctx = async () => ((await app.inject({ method: "GET", url: "/inbox", headers: auth })).json() as any[]).find((r) => r.id === row.id).context;
  assert.equal(await ctx(), "Bash", "the waiting call, not the newest row");
  tool("m3", { id: "tu3", name: "Write", input: { file_path: "y" } });
  assert.equal(await ctx(), "2 tools waiting", "two waiting: no single name");
  // Invisible/bidi characters never reach a row.
  db.prepare("UPDATE sessions SET title = ? WHERE id = 's1'").run("Rel\u202eease\u200b prep");
  const t = ((await app.inject({ method: "GET", url: "/inbox", headers: auth })).json() as any[]).find((r) => r.id === row.id).title;
  assert.equal(t, "Release prep");
});

test("GET /inbox: a row whose target is gone still lists with an empty title", async () => {
  const { db, app, auth, send } = await setup();
  const ids = [
    notify(db, { kind: "ticket_reply", projectId: "p1", target: { kind: "ticket", id: "999" } }, send)!.id,
    notify(db, { kind: "merge_bounced", projectId: "p1", target: { kind: "merge", id: "gone" } }, send)!.id,
    notify(db, { kind: "task_review", projectId: "p1", target: { kind: "task", id: "gone" } }, send)!.id,
    notify(db, { kind: "run_stalled", projectId: "p1", target: { kind: "run", id: "gone" } }, send)!.id,
    notify(db, { kind: "done", projectId: "p1", target: sess("gone") }, send)!.id,
    notify(db, { kind: "system_alert", projectId: null, target: { kind: "system", id: "unknown" } }, send)!.id,
  ];
  const res = await app.inject({ method: "GET", url: "/inbox", headers: auth });
  assert.equal(res.statusCode, 200);
  const list = res.json() as any[];
  for (const id of ids) {
    const r = list.find((x) => x.id === id);
    assert.ok(r, id);
    assert.equal(r.title, "");
    assert.equal(r.context, "");
  }
  assert.equal(list.find((x) => x.id === ids[0]).section, "fyi");
});
