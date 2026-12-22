// Ticket read routes (list, counts, detail, attachments, search), the ticket Inbox kinds and
// the G7 size warning (proposal 75; protocols/discord-socket.md "App REST (read)").

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb, type DB } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";
import { addEvent, changeState, checkTicketFilesSize, createTicket, mergeTickets, raiseReply, ticketPush, type Actor, type StateOp } from "./tickets.js";
import { runAutoClose } from "./discord-socket.js";

const G = "100000000000000001", OWN = "200000000000000001", COL = "200000000000000002";

async function setup() {
  const db = openDb(":memory:");
  const app = await buildApp(db);
  const { token } = (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })).json();
  db.exec("DELETE FROM inbox"); // the pairing itself raised the new-device alert (device-alert.test.ts)
  const auth = { authorization: `Bearer ${token}` };
  for (const id of ["p1", "p2"]) db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run(id, `/home/user/${id}`, id, "unknown");
  db.prepare("INSERT INTO discord_servers (guild_id, project_id, created_at) VALUES (?,?,?)").run(G, "p1", "x");
  db.prepare("INSERT INTO discord_members (guild_id, user_id, role) VALUES (?,?,?)").run(G, OWN, "owner");
  db.prepare("INSERT INTO discord_members (guild_id, user_id, role) VALUES (?,?,?)").run(G, COL, "collaborator");
  return { db, app, auth };
}
const mk = (db: DB, over: Record<string, unknown> = {}) =>
  createTicket(db, { projectId: "p1", guildId: G, author: COL, type: "bug", title: "Fix the button", summary: "s", text: "body", ...over } as any);
const step = (db: DB, id: number, op: StateOp, actor: Actor, who = OWN) => {
  const t = db.prepare("SELECT * FROM tickets WHERE id = ?").get(id) as any;
  const r = changeState(db, t, op, actor, who);
  assert.ok(r.ok, `${op}: ${JSON.stringify(r)}`);
};
// A mirrored collaborator message: the event, then the reply row (as event.append does after its commit).
const reply = (db: DB, id: number, author: string, text = "hi") => {
  addEvent(db, id, { kind: "message", author, text });
  raiseReply(db, id, author);
};
const toState = (db: DB, id: number, ...ops: StateOp[]) => ops.forEach((o) => step(db, id, o, "owner"));
const get = (app: any, auth: any, url: string) => app.inject({ method: "GET", url, headers: auth });

test("every ticket route needs a device token", async () => {
  const { app } = await setup();
  for (const url of ["/projects/p1/tickets", "/tickets/counts", "/tickets/1", "/tickets/1/attachments/abc", "/tickets/search?q=x"]) {
    assert.equal((await app.inject({ method: "GET", url })).statusCode, 401, url);
  }
});

test("list: 404 project, open + 14-day window, rejected only on request, stillBroken, hasChannel", async () => {
  const { app, auth, db } = await setup();
  assert.equal((await get(app, auth, "/projects/nope/tickets")).statusCode, 404);
  const open = mk(db), done = mk(db, { title: "done" }), old = mk(db, { title: "old" }), rej = mk(db, { title: "rej" }), sb = mk(db, { title: "sb" });
  toState(db, done.id, "approved", "in_progress", "ready_for_review");
  step(db, done.id, "confirmed", "owner");
  toState(db, old.id, "approved", "in_progress", "ready_for_review", "confirmed");
  db.prepare("UPDATE tickets SET state_changed_at = ? WHERE id = ?").run(new Date(Date.now() - 15 * 86400_000).toISOString(), old.id);
  toState(db, rej.id, "rejected");
  toState(db, sb.id, "approved", "in_progress", "ready_for_review");
  step(db, sb.id, "still_broken", "collaborator", COL);
  db.prepare("UPDATE tickets SET channel_id = '5' WHERE id = ?").run(open.id);
  const rows = (await get(app, auth, "/projects/p1/tickets")).json() as any[];
  assert.deepEqual(rows.map((r) => r.title).sort(), ["Fix the button", "done", "sb"]);
  const byTitle = (t: string) => rows.find((r) => r.title === t);
  assert.equal(byTitle("sb").stillBroken, true);
  assert.equal(byTitle("Fix the button").stillBroken, false);
  assert.equal(byTitle("Fix the button").hasChannel, true);
  assert.equal(byTitle("sb").hasChannel, false);
  assert.deepEqual(Object.keys(byTitle("sb")).sort(), ["builtAt", "createdAt", "hasChannel", "id", "mergedInto", "number", "priority", "state", "stillBroken", "title", "type", "updatedAt"]);
  const all = (await get(app, auth, "/projects/p1/tickets?include=rejected")).json() as any[];
  assert.deepEqual(all.map((r) => r.title).sort(), ["Fix the button", "done", "rej", "sb"]);
  // back in progress after a later ready_for_review again: no longer stillBroken
  step(db, sb.id, "ready_for_review", "owner");
  assert.equal(((await get(app, auth, "/projects/p1/tickets")).json() as any[]).find((r) => r.title === "sb").stillBroken, false);
});

test("counts: open and waiting per project", async () => {
  const { app, auth, db } = await setup();
  mk(db); // proposed -> waiting
  const b = mk(db);
  toState(db, b.id, "in_review"); // waiting
  const c = mk(db);
  toState(db, c.id, "approved"); // open, not waiting
  const d = mk(db);
  toState(db, d.id, "approved", "in_progress", "ready_for_review");
  step(db, d.id, "still_broken", "owner"); // waiting
  const e = mk(db);
  toState(db, e.id, "rejected"); // not open
  mk(db, { projectId: "p2", guildId: null, author: null });
  const rows = (await get(app, auth, "/tickets/counts")).json() as any[];
  assert.deepEqual(rows.find((r) => r.projectId === "p1"), { projectId: "p1", open: 4, waiting: 3, built: 0 });
  assert.deepEqual(rows.find((r) => r.projectId === "p2"), { projectId: "p2", open: 1, waiting: 1, built: 0 });
});

test("detail: 400/404, events newest-last with before cursor, attachment metadata", async () => {
  const { app, auth, db } = await setup();
  assert.equal((await get(app, auth, "/tickets/999")).statusCode, 404);
  assert.equal((await get(app, auth, "/tickets/abc")).statusCode, 400);
  const t = mk(db);
  for (let i = 0; i < 5; i++) addEvent(db, t.id, { kind: "message", author: OWN, text: `m${i}` });
  const ev = addEvent(db, t.id, { kind: "note", author: OWN, text: "n", files: ["f1"] });
  db.prepare("INSERT INTO ticket_attachments (id, ticket_id, event_id, name, size, mime, path, created_at) VALUES ('f1',?,?,'a.png',3,'image/png','/x','x')").run(t.id, ev);
  db.prepare("INSERT INTO ticket_attachments (id, ticket_id, event_id, name, size, mime, path, created_at) VALUES ('f2',?,NULL,'u.png',3,'image/png','/x','x')").run(t.id);
  const full = (await get(app, auth, `/tickets/${t.id}`)).json();
  assert.equal(full.ticket.summary, "s");
  assert.equal(full.ticket.text, "body");
  assert.equal(full.ticket.author, COL);
  assert.deepEqual(full.ticket.links, { related: null, regressionOf: null, sessions: [], merges: [], task: null });
  assert.equal(full.events.length, 7);
  assert.equal(full.hasMore, false);
  assert.deepEqual(full.events.map((e: any) => e.id), [...full.events.map((e: any) => e.id)].sort((a, b) => a - b));
  assert.deepEqual(full.attachments, [{ id: "f1", name: "a.png", size: 3, mime: "image/png", eventId: ev }]);
  const page = (await get(app, auth, `/tickets/${t.id}?limit=3`)).json();
  assert.equal(page.events.length, 3);
  assert.equal(page.hasMore, true);
  assert.equal(page.events[2].id, ev);
  const older = (await get(app, auth, `/tickets/${t.id}?limit=3&before=${page.events[0].id}`)).json();
  assert.equal(older.events.length, 3);
  assert.ok(older.events[2].id < page.events[0].id);
  assert.equal((await get(app, auth, `/tickets/${t.id}?before=x`)).statusCode, 400);
  // merged-into resolves to the target's id
  const b = mk(db);
  mergeTickets(db, "p1", t.number, b.number, OWN);
  assert.equal((await get(app, auth, `/tickets/${t.id}`)).json().ticket.mergedIntoId, b.id);
});

test("attachment route: scoping, dir containment, mime allowlist, headers", async () => {
  const { app, auth, db } = await setup();
  const dir = mkdtempSync(join(tmpdir(), "tf-"));
  const outside = mkdtempSync(join(tmpdir(), "out-"));
  const prev = process.env.VIBE_TICKET_FILES_DIR;
  try {
    process.env.VIBE_TICKET_FILES_DIR = dir;
    const t1 = mk(db), t2 = mk(db);
    mkdirSync(join(dir, "p1"));
    const png = join(dir, "p1", "a.png"), html = join(dir, "p1", "x.html"), esc = join(outside, "secret.txt");
    writeFileSync(png, "PNGDATA");
    writeFileSync(html, "<script>1</script>");
    writeFileSync(esc, "secret");
    symlinkSync(esc, join(dir, "p1", "link.txt"));
    const ins = (id: string, tid: number, name: string, mime: string, path: string, ev: number | null = 1) =>
      db.prepare("INSERT INTO ticket_attachments (id, ticket_id, event_id, name, size, mime, path, created_at) VALUES (?,?,?,?,?,?,?,'x')").run(id, tid, ev, name, 3, mime, path);
    ins("img", t1.id, 'a".png', "image/png", png);
    ins("htm", t1.id, "x.html", "text/html", html);
    ins("svg", t1.id, "x.svg", "image/svg+xml", html);
    ins("out", t1.id, "secret.txt", "text/plain", esc);
    ins("lnk", t1.id, "link.txt", "text/plain", join(dir, "p1", "link.txt"));
    ins("pend", t1.id, "a.png", "image/png", png, null);
    const url = (tid: number, f: string) => `/tickets/${tid}/attachments/${f}`;
    const ok = await get(app, auth, url(t1.id, "img"));
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body, "PNGDATA");
    assert.equal(ok.headers["content-type"], "image/png");
    assert.equal(ok.headers["content-disposition"], 'attachment; filename="a_.png"');
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.equal(ok.headers["cache-control"], "private, no-store");
    for (const f of ["htm", "svg"]) assert.equal((await get(app, auth, url(t1.id, f))).headers["content-type"], "application/octet-stream", f);
    assert.equal((await get(app, auth, url(t2.id, "img"))).statusCode, 404, "wrong ticket");
    assert.equal((await get(app, auth, url(t1.id, "out"))).statusCode, 404, "outside dir");
    assert.equal((await get(app, auth, url(t1.id, "lnk"))).statusCode, 404, "symlink out of dir");
    assert.equal((await get(app, auth, url(t1.id, "pend"))).statusCode, 404, "unclaimed");
    assert.equal((await get(app, auth, url(t1.id, "nope"))).statusCode, 404);
    assert.equal((await get(app, auth, url(t1.id, "..%2f..%2fetc"))).statusCode, 404);
    delete process.env.VIBE_TICKET_FILES_DIR;
    assert.equal((await get(app, auth, url(t1.id, "img"))).statusCode, 404, "dir unset");
  } finally {
    if (prev === undefined) delete process.env.VIBE_TICKET_FILES_DIR;
    else process.env.VIBE_TICKET_FILES_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("search: 400 on empty q, escaping, project filter, limit", async () => {
  const { app, auth, db } = await setup();
  mk(db, { title: "Login button broken", text: "tap login" });
  mk(db, { projectId: "p2", guildId: null, author: null, title: "Login crash", text: "x" });
  for (const q of ["", "   ", "***", "\"", "-"]) assert.equal((await get(app, auth, `/tickets/search?q=${encodeURIComponent(q)}`)).statusCode, 400, q);
  assert.equal((await get(app, auth, "/tickets/search")).statusCode, 400);
  const all = (await get(app, auth, "/tickets/search?q=login")).json() as any[];
  assert.equal(all.length, 2);
  assert.ok(all.every((r) => typeof r.projectId === "string" && "stillBroken" in r));
  assert.equal(((await get(app, auth, "/tickets/search?q=login&project=p2")).json() as any[]).length, 1);
  assert.equal(((await get(app, auth, "/tickets/search?q=login&limit=1")).json() as any[]).length, 1);
  // operators are neutralised: no syntax error, no column filter, no wildcard
  for (const q of ['login OR "', "title:login", "log*", "NEAR(login button)", "login) AND (x"]) {
    const r = await get(app, auth, `/tickets/search?q=${encodeURIComponent(q)}`);
    assert.equal(r.statusCode, 200, q);
  }
  assert.equal(((await get(app, auth, `/tickets/search?q=${encodeURIComponent("log*")}`)).json() as any[]).length, 0);
});

// ---- Inbox kinds -------------------------------------------------------------------------

function inboxSetup() {
  const sent: Record<string, string>[] = [];
  ticketPush.send = (_db, data) => void sent.push(data);
  return sent;
}
const rows = (db: DB, tid?: number) =>
  db.prepare("SELECT kind, done_at, count, project_id, target_kind, target_id FROM inbox WHERE target_kind = 'ticket' AND (? IS NULL OR target_id = ?) ORDER BY rowid").all(tid ?? null, tid === undefined ? null : String(tid)) as any[];
const open = (db: DB, kind: string) => rows(db).filter((r) => r.kind === kind && !r.done_at);

test("ticket_awaiting_approval: raised with push on create, auto-done on leaving proposed/in_review", async () => {
  const { db } = await setup();
  const sent = inboxSetup();
  try {
    const t = mk(db);
    const r = rows(db, t.id);
    assert.equal(r.length, 1);
    assert.deepEqual([r[0].kind, r[0].project_id, r[0].target_id], ["ticket_awaiting_approval", "p1", String(t.id)]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "ticket_awaiting_approval");
    assert.equal(sent[0].target, "ticket");
    step(db, t.id, "in_review", "owner");
    assert.equal(rows(db, t.id)[0].done_at, null);
    step(db, t.id, "approved", "owner");
    assert.ok(rows(db, t.id)[0].done_at);
    // dup create (same Discord message) raises nothing new
    mk(db, { originMsg: "300000000000000001" });
    mk(db, { originMsg: "300000000000000001" });
    assert.equal(rows(db).filter((x) => x.kind === "ticket_awaiting_approval").length, 2);
    // needs_info also counts as leaving
    const n = mk(db);
    step(db, n.id, "needs_info", "owner");
    assert.ok(rows(db, n.id)[0].done_at);
    // app-filed (approved) or owner-filed from Discord: no push
    sent.length = 0;
    mk(db, { state: "approved", author: null, guildId: null });
    mk(db, { author: OWN });
    assert.equal(sent.length, 0);
    assert.equal(rows(db).filter((x) => x.kind === "ticket_awaiting_approval").length, 4); // owner-authored one still has a row
    assert.equal((db.prepare("SELECT COUNT(*) n FROM inbox").get() as { n: number }).n, 4);
  } finally {
    ticketPush.send = undefined;
  }
});

test("ticket_still_broken: push, auto-done when it leaves in_progress; owner's own = row, no push", async () => {
  const { db } = await setup();
  const sent = inboxSetup();
  try {
    const t = mk(db);
    toState(db, t.id, "approved", "in_progress", "ready_for_review");
    sent.length = 0;
    step(db, t.id, "still_broken", "collaborator", COL);
    assert.equal(open(db, "ticket_still_broken").length, 1);
    assert.equal(sent.length, 1);
    step(db, t.id, "ready_for_review", "owner");
    assert.equal(open(db, "ticket_still_broken").length, 0);
    sent.length = 0;
    step(db, t.id, "still_broken", "owner-app", "app");
    assert.equal(open(db, "ticket_still_broken").length, 1);
    assert.equal(sent.length, 0);
  } finally {
    ticketPush.send = undefined;
  }
});

test("ticket_reply: collaborator message only; stacks; not owner, note, or duplicate", async () => {
  const { db } = await setup();
  const t = mk(db);
  const base = rows(db).length;
  reply(db, t.id, OWN);
  addEvent(db, t.id, { kind: "note", author: COL, text: "n" });
  assert.equal(rows(db).length, base);
  reply(db, t.id, COL, "a");
  reply(db, t.id, COL, "b");
  const r = open(db, "ticket_reply");
  assert.equal(r.length, 1);
  assert.equal(r[0].count, 2);
});

test("ticket_reply is not raised by a duplicate event.append over the socket", async () => {
  const { db } = await setup();
  const { startDiscordSocket } = await import("./discord-socket.js");
  const { createConnection } = await import("node:net");
  const dir = mkdtempSync(join(tmpdir(), "ds-"));
  const path = join(dir, "d.sock");
  const sock = startDiscordSocket(db, path);
  try {
    const t = mk(db);
    await new Promise((r) => setTimeout(r, 50));
    const c = createConnection(path);
    const lines: any[] = [];
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const req = { op: "event.append", guild: G, number: t.number, author: COL, text: "x", msg: "300000000000000009" };
    c.write(JSON.stringify({ id: "1", ...req }) + "\n" + JSON.stringify({ id: "2", ...req }) + "\n");
    for (let i = 0; i < 100 && lines.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    c.destroy();
    assert.equal(lines.length, 2);
    assert.equal(lines[1].dup, true);
    assert.equal(open(db, "ticket_reply")[0].count, 1);
  } finally {
    await sock.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ticket_confirmed by a collaborator is a feed row; the owner's own confirm writes none; terminal clears the rest", async () => {
  const { db } = await setup();
  const sent = inboxSetup();
  try {
    const a = mk(db);
    toState(db, a.id, "approved", "in_progress", "ready_for_review");
    reply(db, a.id, COL); // ticket_reply open
    step(db, a.id, "confirmed", "collaborator", COL);
    const ra = rows(db, a.id);
    assert.deepEqual(ra.filter((r) => !r.done_at).map((r) => r.kind), ["ticket_confirmed"]);
    assert.ok(ra.find((r) => r.kind === "ticket_reply")!.done_at);
    assert.equal(sent.filter((s) => s.type === "ticket_confirmed").length, 0);
    const b = mk(db);
    toState(db, b.id, "approved", "in_progress", "ready_for_review");
    step(db, b.id, "confirmed", "owner");
    assert.equal(rows(db, b.id).filter((r) => r.kind === "ticket_confirmed").length, 0);
    assert.equal(rows(db, b.id).filter((r) => !r.done_at).length, 0);
  } finally {
    ticketPush.send = undefined;
  }
});

test("ticket_auto_closed on the 3-day auto-close; force_close and merge clear the ticket's rows", async () => {
  const { db } = await setup();
  const t = mk(db);
  toState(db, t.id, "approved", "in_progress", "ready_for_review");
  reply(db, t.id, COL);
  runAutoClose(db, new Date(Date.now() + 4 * 86400_000));
  assert.deepEqual(rows(db, t.id).filter((r) => !r.done_at).map((r) => r.kind), ["ticket_auto_closed"]);
  const f = mk(db);
  reply(db, f.id, COL);
  step(db, f.id, "force_close", "owner");
  assert.equal(rows(db, f.id).filter((r) => !r.done_at).length, 0);
  const m = mk(db), into = mk(db);
  reply(db, m.id, COL);
  assert.equal(mergeTickets(db, "p1", m.number, into.number, OWN).ok, true);
  assert.equal(rows(db, m.id).filter((r) => !r.done_at).length, 0);
  assert.equal(rows(db, into.id).filter((r) => !r.done_at).length, 1); // its own awaiting_approval
});

// ---- G7 ----------------------------------------------------------------------------------

test("G7: raises one system_alert/ticket_files at the threshold, not again while open", async () => {
  const { db } = await setup();
  const prev = process.env.VIBE_TICKET_FILES_WARN;
  process.env.VIBE_TICKET_FILES_WARN = "100";
  try {
    const t = mk(db);
    const att = (id: string, size: number) =>
      db.prepare("INSERT INTO ticket_attachments (id, ticket_id, event_id, name, size, mime, path, created_at) VALUES (?,?,1,'a',?,'x','/x','x')").run(id, t.id, size);
    const sys = () => db.prepare("SELECT * FROM inbox WHERE target_kind = 'system' AND target_id = 'ticket_files'").all() as any[];
    att("a", 99);
    assert.equal(checkTicketFilesSize(db), false);
    assert.equal(sys().length, 0);
    att("b", 1);
    assert.equal(checkTicketFilesSize(db), true);
    assert.equal(sys().length, 1);
    assert.equal(sys()[0].kind, "system_alert");
    assert.equal(sys()[0].project_id, null);
    assert.equal(checkTicketFilesSize(db), false);
    assert.equal(sys()[0].count, 1);
    // dismissed (done row kept): no new row until it is purged (30 days)
    db.prepare("UPDATE inbox SET done_at = 'x' WHERE target_id = 'ticket_files'").run();
    assert.equal(checkTicketFilesSize(db), false);
    assert.equal(sys().length, 1);
    db.prepare("DELETE FROM inbox WHERE target_id = 'ticket_files'").run();
    assert.equal(checkTicketFilesSize(db), true);
    assert.equal(sys().length, 1);
    assert.equal(sys()[0].done_at, null);
  } finally {
    if (prev === undefined) delete process.env.VIBE_TICKET_FILES_WARN;
    else process.env.VIBE_TICKET_FILES_WARN = prev;
  }
});

test("stillBroken is stored on the ticket: a merge moving a newer still_broken event does not mark the target", async () => {
  const { app, auth, db } = await setup();
  const b = mk(db, { title: "target" }), a = mk(db, { title: "source" });
  toState(db, b.id, "approved", "in_progress");
  toState(db, a.id, "approved", "in_progress", "ready_for_review");
  step(db, a.id, "still_broken", "collaborator", COL);
  const list = async () => (await get(app, auth, "/projects/p1/tickets")).json() as any[];
  assert.equal((await list()).find((r) => r.title === "source").stillBroken, true);
  assert.equal(mergeTickets(db, "p1", a.number, b.number, OWN).ok, true);
  assert.equal((await list()).find((r) => r.title === "target").stillBroken, false);
  const c = ((await get(app, auth, "/tickets/counts")).json() as any[]).find((r) => r.projectId === "p1");
  assert.equal(c.waiting, 0);
  assert.ok((db.prepare("PRAGMA table_info(tickets)").all() as { name: string }[]).some((col) => col.name === "still_broken"));
});

test("85 read: list and search rows carry builtAt, detail builtNote, counts built per project (open only)", async () => {
  const { app, auth, db } = await setup();
  const a = mk(db, { title: "alpha built" }), b = mk(db, { title: "beta plain" }), c = mk(db, { title: "gamma closed" });
  toState(db, a.id, "approved");
  toState(db, b.id, "approved");
  toState(db, c.id, "approved");
  db.prepare("UPDATE tickets SET built_at = '2026-12-20T00:00:00.000Z', built_note = ? WHERE id IN (?, ?)").run("tests pass <b>hi</b>", a.id, c.id);
  toState(db, c.id, "force_close"); // terminal: clears the flag anyway, and is not counted
  db.prepare("UPDATE tickets SET built_at = '2026-12-20T00:00:00.000Z' WHERE id = ?").run(c.id); // stale flag on a closed row
  const rows = (await get(app, auth, "/projects/p1/tickets")).json() as any[];
  assert.equal(rows.find((r) => r.id === a.id).builtAt, "2026-12-20T00:00:00.000Z");
  assert.equal(rows.find((r) => r.id === b.id).builtAt, null);
  const hits = (await get(app, auth, "/tickets/search?q=alpha")).json() as any[];
  assert.equal(hits[0].builtAt, "2026-12-20T00:00:00.000Z");
  const d = (await get(app, auth, `/tickets/${a.id}`)).json().ticket;
  assert.equal(d.builtAt, "2026-12-20T00:00:00.000Z");
  assert.equal(d.builtNote, "tests pass <b>hi</b>"); // returned as stored data
  assert.equal((await get(app, auth, `/tickets/${b.id}`)).json().ticket.builtNote, null);
  const counts = (await get(app, auth, "/tickets/counts")).json() as any[];
  assert.deepEqual(counts.find((r) => r.projectId === "p1"), { projectId: "p1", open: 2, waiting: 0, built: 1 });
});

test("85: built_note migration adds the column to an old tickets table", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-85-mig-"));
  const file = join(dir, "v.db");
  const db = openDb(file);
  db.close();
  const raw = new Database(file);
  raw.exec("ALTER TABLE tickets DROP COLUMN built_note");
  raw.close();
  const again = openDb(file);
  assert.ok((again.prepare("PRAGMA table_info(tickets)").all() as { name: string }[]).some((col) => col.name === "built_note"));
  again.close();
  rmSync(dir, { recursive: true, force: true });
});
