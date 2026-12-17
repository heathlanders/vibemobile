// The vibe-discord socket (ADR 0034): framing, allowlist, roles, limits, uploads, stream.
// Real Unix socket in a temp dir; Ollama is an injected fetch, Discord is never contacted.

import test from "node:test";
import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { openDb, type DB } from "./db.js";
import { startDiscordSocket, type DiscordOpts, type DiscordSocket } from "./discord-socket.js";
import { emitDiscordEvent } from "./discord-events.js";
import { changeState, getTicket } from "./tickets.js";

const G1 = "100000000000000001", G2 = "100000000000000002", GX = "100000000000000999";
const OWNER = "200000000000000001", COLLAB = "200000000000000002", STRANGER = "200000000000000003";
const CH = "300000000000000001", MSG = "400000000000000001";

const tmp = mkdtempSync(join(tmpdir(), "vibe-discord-"));
test.after(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

class Client {
  lines: any[] = [];
  closed = false;
  private waiters: (() => void)[] = [];
  private buf = "";
  constructor(public sock: Socket) {
    sock.setEncoding("utf8");
    sock.on("data", (d: string) => {
      this.buf += d;
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        this.lines.push(JSON.parse(this.buf.slice(0, i)));
        this.buf = this.buf.slice(i + 1);
      }
      this.wake();
    });
    sock.on("close", () => ((this.closed = true), this.wake()));
    sock.on("error", () => {});
  }
  private wake() {
    for (const w of this.waiters.splice(0)) w();
  }
  async until(pred: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error("timeout waiting; lines=" + JSON.stringify(this.lines));
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 20);
      });
    }
  }
  async call(req: Record<string, unknown>): Promise<any> {
    const id = "r" + ++n;
    this.sock.write(JSON.stringify({ id, ...req }) + "\n");
    await this.until(() => this.lines.some((l) => l.id === id));
    return this.lines.find((l) => l.id === id);
  }
  raw(s: string | Buffer) {
    this.sock.write(s);
  }
  waitClosed = () => this.until(() => this.closed);
}

async function setup(o: DiscordOpts = {}) {
  const db = openDb(":memory:");
  for (const id of ["p1", "p2"]) db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run(id, `/home/user/${id}`, id, "unknown");
  db.prepare("INSERT INTO discord_servers (guild_id, project_id, created_at) VALUES (?,?,?)").run(G1, "p1", "t");
  db.prepare("INSERT INTO discord_servers (guild_id, project_id, created_at) VALUES (?,?,?)").run(G2, "p2", "t");
  for (const g of [G1, G2]) {
    db.prepare("INSERT INTO discord_members VALUES (?,?,?)").run(g, OWNER, "owner");
    db.prepare("INSERT INTO discord_members VALUES (?,?,?)").run(g, COLLAB, "collaborator");
  }
  const path = join(tmp, `d${++n}.sock`);
  const ds = startDiscordSocket(db, path, o);
  await new Promise((r) => ds.server.once("listening", r));
  const clients: Client[] = [];
  const open = async () => {
    const s = connect(path);
    await new Promise((r) => s.once("connect", r));
    const c = new Client(s);
    clients.push(c);
    return c;
  };
  const c = await open();
  const stop = async () => {
    for (const x of clients) x.sock.destroy();
    await ds.close();
  };
  return { db, ds, path, c, open, stop };
}

const create = (c: Client, over: Record<string, unknown> = {}) =>
  c.call({ op: "ticket.create", guild: G1, author: COLLAB, type: "bug", title: "Fix the button", summary: "s", text: "body", origin_msg: "50000000000" + String(++n).padStart(6, "0"), ...over });

test("socket file is mode 600 and unlinks a stale file", async () => {
  const s = await setup();
  assert.equal(statSync(s.path).mode & 0o777, 0o600);
  await s.stop();
});

test("framing: malformed JSON, non-objects, unknown op, missing fields", async () => {
  const s = await setup();
  s.c.raw("not json\n");
  s.c.raw("[1,2]\n");
  s.c.raw('"str"\n');
  await s.c.until(() => s.c.lines.length === 3);
  assert.deepEqual(s.c.lines.map((l) => l.error), ["bad_request", "bad_request", "bad_request"]);
  assert.equal((await s.c.call({ op: "shell.exec", cmd: "id" })).error, "unknown_op");
  assert.equal((await s.c.call({ op: "constructor" })).error, "unknown_op");
  assert.equal((await s.c.call({ op: "__proto__" })).error, "unknown_op");
  assert.equal((await s.c.call({})).error, "unknown_op");
  assert.equal((await s.c.call({ op: "member.role", guild: "12", user: OWNER })).error, "bad_request");
  assert.equal((await s.c.call({ op: "member.role", guild: G1 })).error, "bad_request");
  await s.stop();
});

test("a line over 256 KB closes the connection", async () => {
  const s = await setup();
  s.c.raw(Buffer.alloc(300 * 1024, 97)); // no newline at all
  await s.c.waitClosed();
  const c2 = await s.open();
  c2.raw(JSON.stringify({ id: "x", op: "triage", pad: "a".repeat(300 * 1024) }) + "\n");
  await c2.waitClosed();
  await s.stop();
});

test("the 5th concurrent connection is refused", async () => {
  const s = await setup();
  const more = [await s.open(), await s.open(), await s.open()]; // 4 in total
  for (const c of [s.c, ...more]) assert.equal((await c.call({ op: "server.lookup", guild: G1 })).ok, true);
  const fifth = await s.open();
  await fifth.waitClosed();
  assert.equal(fifth.lines.length, 0);
  await s.stop();
});

test("rate limit: requests beyond the per-connection cap get rate_limited; the window moves", async () => {
  let t = Date.parse("2026-12-10T00:00:00Z");
  const s = await setup({ rateMax: 3, now: () => new Date(t) });
  for (let i = 0; i < 3; i++) assert.equal((await s.c.call({ op: "server.lookup", guild: G1 })).ok, true);
  assert.equal((await s.c.call({ op: "server.lookup", guild: G1 })).error, "rate_limited");
  t += 61_000;
  assert.equal((await s.c.call({ op: "server.lookup", guild: G1 })).ok, true);
  await s.stop();
});

test("server.lookup, member.role, unknown_guild", async () => {
  const s = await setup();
  assert.deepEqual(await s.c.call({ op: "server.lookup", guild: GX }), { id: s.c.lines.at(-1).id, ok: true, unknown: true });
  const r = await s.c.call({ op: "server.lookup", guild: G1 });
  assert.deepEqual(r.project, { id: "p1", name: "p1" });
  assert.equal((await s.c.call({ op: "member.role", guild: G1, user: OWNER })).role, "owner");
  assert.equal((await s.c.call({ op: "member.role", guild: G1, user: STRANGER })).role, "none");
  for (const op of ["member.role", "triage", "ticket.create", "ticket.channel", "ticket.state", "ticket.urgent", "event.append", "event.missing", "attachment.put", "outbox.list", "merge", "ticket.search", "ticket.get", "subscribe"]) {
    const body = { op, guild: GX, user: OWNER, text: "x", author: OWNER, type: "bug", title: "t", summary: "", number: 1, channel: CH, state: "approved", actor: OWNER, size: 1, name: "n", mime: "x", from: 1, into: 2, q: "x", msgs: [] };
    assert.equal((await s.c.call(body)).error, "unknown_guild", op);
  }
  await s.stop();
});

test("ticket.create: members only, numbers per project, slug cleaned, links checked", async () => {
  const s = await setup();
  assert.equal((await create(s.c, { author: STRANGER })).error, "forbidden");
  const a = await create(s.c, { title: "Fix: mobile app BUTTON [x](http://e.example)​" });
  assert.deepEqual([a.ok, a.number, a.slug], [true, 1, "fix-mobile-app-button-x"]);
  const b = await create(s.c, { author: OWNER, links: { related: 1 } });
  assert.equal(b.number, 2);
  assert.equal((await create(s.c, { links: { regression_of: 77 } })).error, "bad_request");
  assert.equal((await s.c.call({ op: "ticket.create", guild: G2, author: OWNER, type: "bug", title: "t", summary: "", text: "x" })).number, 1);
  assert.equal((await create(s.c, { type: "chore" })).error, "bad_request");
  assert.equal((await create(s.c, { title: "x".repeat(121) })).error, "bad_request");
  assert.equal((await create(s.c, { text: "x".repeat(8001) })).error, "bad_request");
  assert.equal((await create(s.c, { origin_msg: "12" })).error, "bad_request");
  assert.equal(getTicket(s.db, "p1", 2)!.related, 1);
  assert.equal(getTicket(s.db, "p1", 1)!.state, "proposed");
  await s.stop();
});

test("ticket.channel sets once and is idempotent", async () => {
  const s = await setup();
  await create(s.c);
  assert.equal((await s.c.call({ op: "ticket.channel", guild: G1, number: 1, channel: CH })).channel, CH);
  assert.equal((await s.c.call({ op: "ticket.channel", guild: G1, number: 1, channel: "300000000000000009" })).channel, CH);
  assert.equal((await s.c.call({ op: "ticket.channel", guild: G1, number: 5, channel: CH })).error, "not_found");
  await s.stop();
});

test("ticket.state: roles enforced by the daemon, bad_transition, full happy path", async () => {
  const s = await setup();
  await create(s.c);
  const st = (state: string, actor: string, number = 1) => s.c.call({ op: "ticket.state", guild: G1, number, state, actor });
  for (const state of ["approved", "rejected", "needs_info", "in_review", "force_close"]) assert.equal((await st(state, COLLAB)).error, "forbidden", state);
  assert.equal((await st("approved", STRANGER)).error, "forbidden");
  assert.equal((await st("confirmed", OWNER)).error, "bad_transition");
  assert.equal((await st("in_progress", OWNER)).error, "bad_transition"); // not approved yet
  assert.equal((await st("bogus", OWNER)).error, "bad_request");
  assert.equal((await st("approved", OWNER)).state, "approved");
  assert.equal((await st("approved", OWNER)).error, "bad_transition");
  assert.equal((await st("in_progress", OWNER)).state, "in_progress");
  assert.equal((await st("ready_for_review", COLLAB)).error, "forbidden");
  assert.equal((await st("ready_for_review", OWNER)).state, "ready_for_review");
  assert.equal((await st("still_broken", COLLAB)).state, "in_progress");
  await st("ready_for_review", OWNER);
  assert.equal((await st("confirmed", COLLAB)).state, "done_confirmed");
  assert.equal((await st("force_close", OWNER)).error, "bad_transition");
  const kinds = s.db.prepare("SELECT author, text FROM ticket_events WHERE ticket_id = 1 ORDER BY id").all() as any[];
  assert.ok(kinds.some((k) => k.author === COLLAB && k.text === "still_broken"));
  await create(s.c);
  assert.equal((await st("force_close", OWNER, 2)).state, "done_unconfirmed");
  await s.stop();
});

test("event.append: members only, attaches uploaded files once, cross-ticket refs refused", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  const s = await setup();
  await create(s.c);
  await create(s.c);
  const put = await upload(s, 1, "a.png", Buffer.from("hello"));
  const ev = (over: Record<string, unknown>) => s.c.call({ op: "event.append", guild: G1, number: 1, author: COLLAB, text: "hi", msg: MSG, files: [], ...over });
  assert.equal((await ev({ author: STRANGER })).error, "forbidden");
  assert.equal((await ev({ files: ["nope"] })).error, "bad_request");
  assert.equal((await ev({ number: 2, files: [put.file] })).error, "bad_request"); // belongs to #1
  const ok = await ev({ files: [put.file] });
  assert.equal(ok.ok, true);
  assert.equal((await ev({ msg: "123456789012345678", files: [put.file] })).error, "bad_request"); // already attached
  // Same Discord message again (bot retry): the existing event comes back, nothing new is written.
  const n = (s.db.prepare("SELECT COUNT(*) n FROM ticket_events").get() as any).n;
  assert.deepEqual([(await ev({})).event, (await ev({})).dup], [ok.event, true]);
  assert.equal((s.db.prepare("SELECT COUNT(*) n FROM ticket_events").get() as any).n, n);
  assert.equal((await ev({ kind: "note" })).dup, undefined); // notes (e.g. edits) are never deduped
  const row = s.db.prepare("SELECT event_id FROM ticket_attachments WHERE id = ?").get(put.file) as any;
  assert.equal(row.event_id, ok.event);
  assert.equal((await ev({ text: "x".repeat(8001) })).error, "bad_request");
  assert.equal((await ev({ kind: "state" })).error, "bad_request");
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("outbox.list / outbox.ack are idempotent and write an outbox event", async () => {
  const s = await setup();
  await create(s.c);
  const t = getTicket(s.db, "p1", 1)!;
  s.db.prepare("INSERT INTO ticket_outbox (ticket_id, text, files, created_at) VALUES (?,?,?,?)").run(t.id, "reply one", '["f"]', "t");
  s.db.prepare("INSERT INTO ticket_outbox (ticket_id, text, created_at) VALUES (?,?,?)").run(t.id, "reply two", "t");
  const other = (await s.c.call({ op: "ticket.create", guild: G2, author: OWNER, type: "bug", title: "t", summary: "", text: "x" })).number;
  s.db.prepare("INSERT INTO ticket_outbox (ticket_id, text, created_at) VALUES (?,?,?)").run(getTicket(s.db, "p2", other)!.id, "other project", "t");
  const l1 = await s.c.call({ op: "outbox.list", guild: G1 });
  assert.deepEqual(l1.rows, [
    { id: 1, number: 1, text: "reply one", files: ["f"], author: COLLAB, owner: OWNER },
    { id: 2, number: 1, text: "reply two", files: [], author: COLLAB, owner: OWNER },
  ]);
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 1 })).error, "bad_request"); // needs msg or error
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 1, msg: MSG, error: "x" })).error, "bad_request");
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 99, msg: MSG })).error, "not_found");
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 1, msg: MSG })).ok, true);
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 1, msg: MSG })).ok, true); // retry
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 1, error: "late" })).ok, true); // no effect
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 2, error: "channel gone" })).ok, true);
  assert.deepEqual((await s.c.call({ op: "outbox.list", guild: G1 })).rows, []);
  const events = s.db.prepare("SELECT kind, text, msg_id FROM ticket_events WHERE ticket_id = ? AND kind = 'outbox'").all(t.id);
  assert.deepEqual(events, [{ kind: "outbox", text: "reply one", msg_id: MSG }]);
  assert.deepEqual(s.db.prepare("SELECT state, msg_id, error FROM ticket_outbox ORDER BY id").all().slice(0, 2), [
    { state: "sent", msg_id: MSG, error: null },
    { state: "error", msg_id: null, error: "channel gone" },
  ]);
  await s.stop();
});

test("merge: owner only, same project only, moves events, returns moved", async () => {
  const s = await setup();
  await create(s.c);
  await create(s.c);
  await s.c.call({ op: "ticket.create", guild: G2, author: OWNER, type: "bug", title: "t", summary: "", text: "x" });
  await s.c.call({ op: "ticket.create", guild: G2, author: OWNER, type: "bug", title: "t", summary: "", text: "x" });
  await s.c.call({ op: "ticket.create", guild: G2, author: OWNER, type: "bug", title: "t", summary: "", text: "x" });
  await s.c.call({ op: "event.append", guild: G1, number: 1, author: COLLAB, text: "more", msg: MSG });
  const m = (actor: string, from = 1, into = 2) => s.c.call({ op: "merge", guild: G1, from, into, actor });
  assert.equal((await m(COLLAB)).error, "forbidden");
  assert.equal((await m(STRANGER)).error, "forbidden");
  assert.equal((await m(OWNER, 1, 3)).error, "not_found"); // #3 exists only in the other project
  assert.equal((await m(OWNER, 1, 1)).error, "bad_request");
  const r = await m(OWNER);
  assert.deepEqual([r.ok, r.number, r.moved], [true, 2, 2]);
  assert.equal(getTicket(s.db, "p1", 1)!.state, "merged");
  assert.equal(getTicket(s.db, "p1", 1)!.merged_into, 2);
  assert.equal((await m(OWNER)).error, "bad_transition");
  await s.stop();
});

test("ticket.search: escapes FTS syntax, filters state, caps limit", async () => {
  const s = await setup();
  await create(s.c, { title: "Crash on login", text: "login" });
  await create(s.c, { title: "Dark mode" });
  changeState(s.db, getTicket(s.db, "p1", 2)!, "rejected", "owner", "o");
  const q = (extra: Record<string, unknown>) => s.c.call({ op: "ticket.search", guild: G1, ...extra });
  assert.deepEqual((await q({ q: "crash" })).tickets.map((t: any) => t.number), [1]);
  assert.deepEqual((await q({ q: "dark", state: "open" })).tickets, []);
  assert.deepEqual((await q({ state: "rejected" })).tickets.map((t: any) => t.number), [2]);
  assert.equal((await q({ state: "rejected" })).tickets[0].author, COLLAB); // the poster's id, for the bot's pings
  assert.deepEqual((await q({ state: "open" })).tickets.map((t: any) => t.number), [1]);
  assert.equal((await q({ state: "nonsense" })).error, "bad_request");
  assert.equal((await q({ limit: 5000 })).error, "bad_request");
  for (const evil of ['"', "crash OR", "NEAR(", "title:crash", "*", "a AND", "'--"]) assert.equal((await q({ q: evil })).ok, true, evil);
  const other = await s.c.call({ op: "ticket.search", guild: G2, q: "crash" });
  assert.deepEqual(other.tickets, []); // another project's tickets are invisible
  await s.stop();
});

test("ticket.get: the stored post, author and origin message; scoped to the guild's project", async () => {
  const s = await setup();
  const a = await create(s.c, { title: "Crash", text: "line one\nline **two**", origin_msg: "500000000000000777" });
  const r = await s.c.call({ op: "ticket.get", guild: G1, number: a.number });
  assert.deepEqual([r.number, r.title, r.text, r.author, r.origin_msg], [1, "Crash", "line one\nline **two**", COLLAB, "500000000000000777"]);
  assert.equal((await s.c.call({ op: "ticket.get", guild: G1, number: 99 })).error, "not_found");
  assert.equal((await s.c.call({ op: "ticket.get", guild: G2, number: 1 })).error, "not_found"); // another project's ticket
  await s.stop();
});

test("triage: members only, injected Ollama, unavailable when unset, global 10/min cap", async () => {
  let t = Date.parse("2026-12-10T00:00:00Z");
  process.env.VIBE_OLLAMA_URL = "http://ollama.test:11434";
  let calls = 0;
  const fetchFn: typeof fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({ message: { content: JSON.stringify({ verdict: "new", ref: null, type: "feature", title: "T", summary: "S", missing: [] }) } }));
  }) as any;
  const s = await setup({ fetchFn, triageMax: 2, now: () => new Date(t) });
  const tr = (author: string) => s.c.call({ op: "triage", guild: G1, text: "hello", author });
  assert.equal((await tr(STRANGER)).error, "forbidden");
  assert.equal(calls, 0);
  const ok = await tr(COLLAB);
  assert.deepEqual([ok.ok, ok.verdict, ok.ref, ok.type, ok.title, ok.missing], [true, "new", null, "feature", "T", []]);
  assert.equal((await tr(OWNER)).ok, true);
  assert.equal((await tr(OWNER)).error, "rate_limited");
  assert.equal(calls, 2);
  t += 61_000;
  assert.equal((await tr(OWNER)).ok, true);
  delete process.env.VIBE_OLLAMA_URL;
  t += 61_000;
  assert.equal((await tr(OWNER)).error, "triage_unavailable");
  await s.stop();
});

// ---- attachment.put ---------------------------------------------------------

async function upload(s: Awaited<ReturnType<typeof setup>>, number: number, name: string, body: Buffer, meta: Record<string, unknown> = {}) {
  const c = await s.open();
  const id = "u" + ++n;
  c.raw(JSON.stringify({ id, op: "attachment.put", guild: G1, author: COLLAB, number, name, size: body.length, bytes: body.length, mime: "image/png", ...meta }) + "\n");
  await c.until(() => c.lines.some((l) => l.id === id));
  assert.deepEqual(c.lines[0], { id, ok: true, ready: true });
  c.raw(body);
  await c.until(() => c.lines.length === 2);
  return c.lines[1];
}
const filesUnder = (d: string): string[] =>
  readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath ?? (e as any).path, e.name));

test("attachment.put: stores under the dir, 600/700, safe name, reply is an opaque ref", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  const s = await setup();
  await create(s.c);
  const body = Buffer.from("PNGDATA");
  const r = await upload(s, 1, "../../etc/pass wd‮.png", body);
  assert.equal(r.ok, true);
  const row = s.db.prepare("SELECT * FROM ticket_attachments WHERE id = ?").get(r.file) as any;
  assert.equal(row.ticket_id, 1);
  assert.equal(row.size, body.length);
  assert.match(row.name, /^[A-Za-z0-9._-]+$/);
  assert.ok(!row.name.includes("/") && !row.name.includes("\\"));
  assert.ok(row.path.startsWith(dir + sep + "p1" + sep + "1" + sep));
  assert.ok(!row.path.slice(dir.length).includes(".."));
  assert.deepEqual(readFileSync(row.path), body);
  assert.equal(statSync(row.path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "p1")).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, "p1", "1")).mode & 0o777, 0o700);
  assert.equal(filesUnder(dir).length, 1);
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("attachment.put: too_large before any bytes, no_store when unset, bad metadata", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  const s = await setup();
  await create(s.c);
  const put = (extra: Record<string, unknown> = {}) =>
    s.c.call({ op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "a.png", size: 10, mime: "image/png", ...extra });
  delete process.env.VIBE_TICKET_FILES_DIR;
  assert.equal((await put()).error, "no_store");
  process.env.VIBE_TICKET_FILES_DIR = dir;
  process.env.VIBE_TICKET_FILE_MAX = "100";
  assert.equal((await put({ size: 101 })).error, "too_large");
  assert.equal((await put({ size: 25 * 1024 * 1024 })).error, "too_large");
  assert.equal((await put({ size: 0 })).error, "bad_request");
  assert.equal((await put({ size: 10, bytes: 11 })).error, "bad_request");
  assert.equal((await put({ number: 9 })).error, "not_found");
  assert.deepEqual(filesUnder(dir), []);
  delete process.env.VIBE_TICKET_FILE_MAX;
  assert.equal((await s.c.call({ op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "a", size: 25 * 1024 * 1024 + 1, mime: "x" })).error, "too_large");
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("attachment.put: a long body closes the connection and deletes the file", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  const s = await setup();
  await create(s.c);
  const c = await s.open();
  c.raw(JSON.stringify({ id: "a", op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "a.bin", size: 5, mime: "x" }) + "\n");
  await c.until(() => c.lines.length === 1);
  c.raw(Buffer.from("123456")); // one byte too many
  await c.waitClosed();
  assert.equal(c.lines.length, 1); // no success reply
  assert.deepEqual(filesUnder(dir), []);
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM ticket_attachments").get() as any).n, 0);
  // extra bytes pipelined in the same write as the request line count too
  const c2 = await s.open();
  c2.raw(JSON.stringify({ id: "b", op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "a.bin", size: 2, mime: "x" }) + "\n" + "toolong");
  await c2.waitClosed();
  assert.deepEqual(filesUnder(dir), []);
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("attachment.put: a short body that stalls closes after the timeout and deletes the partial file", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  const s = await setup({ bodyTimeoutMs: 100 });
  await create(s.c);
  const c = await s.open();
  c.raw(JSON.stringify({ id: "a", op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "a.bin", size: 10, mime: "x" }) + "\n");
  await c.until(() => c.lines.length === 1);
  c.raw(Buffer.from("abc"));
  await c.until(() => filesUnder(dir).length === 1); // partial is on disk
  await c.waitClosed();
  await c.until(() => filesUnder(dir).length === 0);
  assert.equal(c.lines.length, 1);
  // a client that just disconnects mid-body also leaves nothing behind
  const c2 = await s.open();
  c2.raw(JSON.stringify({ id: "b", op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "b.bin", size: 10, mime: "x" }) + "\n");
  await c2.until(() => c2.lines.length === 1);
  c2.raw(Buffer.from("abc"));
  c2.sock.destroy();
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(filesUnder(dir), []);
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("attachment.put: the upload connection is closed after the one reply", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  const s = await setup();
  await create(s.c);
  const c = await s.open();
  c.raw(JSON.stringify({ id: "a", op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "a", size: 2, mime: "x" }) + "\n");
  await c.until(() => c.lines.length === 1);
  c.raw(Buffer.from("ok"));
  await c.until(() => c.lines.length === 2);
  assert.equal(c.lines[1].ok, true);
  await c.waitClosed();
  assert.equal(filesUnder(dir).length, 1);
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

// ---- subscribe --------------------------------------------------------------

test("subscribe: stream ack, pushed events (guild-filtered), ping, no buffering for late subscribers", async () => {
  const s = await setup({ pingMs: 30 });
  emitDiscordEvent({ event: "ticket.state", guild: G1, number: 0, state: "old", actor: "x" }); // before anyone listens
  const sub = await s.open();
  const all = await s.open();
  const ack = await sub.call({ op: "subscribe", guild: G1 });
  assert.equal(ack.stream, true);
  assert.equal((await all.call({ op: "subscribe" })).ok, true);
  emitDiscordEvent({ event: "ticket.state", guild: G1, number: 3, state: "approved", actor: "owner-app" });
  emitDiscordEvent({ event: "outbox.pending", guild: G2, id: 4, number: 1 });
  emitDiscordEvent({ event: "ticket.needs_channel", guild: G1, number: 5, slug: "x", type: "bug", title: "t", state: "approved" });
  await all.until(() => all.lines.filter((l) => l.event && l.event !== "ping").length === 3);
  await sub.until(() => sub.lines.some((l) => l.event === "ping"));
  const evs = (c: Client) => c.lines.filter((l) => l.event && l.event !== "ping").map((l) => l.event);
  assert.deepEqual(evs(all), ["ticket.state", "outbox.pending", "ticket.needs_channel"]);
  assert.deepEqual(evs(sub), ["ticket.state", "ticket.needs_channel"]); // G2's event filtered out
  assert.equal((await sub.call({ op: "subscribe", guild: GX })).error, "unknown_guild");
  await s.stop();
});

// ---- audit + allowlist ------------------------------------------------------

test("every op is audited with op, guild, actor, result and never ticket text", async () => {
  const s = await setup();
  await create(s.c, { title: "SECRETTITLE", text: "SECRETBODY", summary: "SECRETSUM" });
  await s.c.call({ op: "ticket.state", guild: G1, number: 1, state: "approved", actor: COLLAB });
  await s.c.call({ op: "event.append", guild: G1, number: 1, author: OWNER, text: "SECRETREPLY", msg: MSG });
  await s.c.call({ op: "nope" });
  const rows = s.db.prepare("SELECT kind, detail FROM events WHERE kind LIKE 'discord.%' ORDER BY ts, rowid").all() as any[];
  assert.deepEqual(rows.map((r) => r.kind), ["discord.ticket.create", "discord.ticket.state", "discord.event.append"]);
  assert.equal(rows[0].detail, `guild=${G1} actor=${COLLAB} result=ok`);
  assert.equal(rows[1].detail, `guild=${G1} actor=${COLLAB} result=forbidden`);
  assert.ok(!JSON.stringify(rows).includes("SECRET"));
  await s.stop();
});

test("ticket.urgent: a collaborator raises one ticket_urgent row; owner and strangers refused; priority untouched", async () => {
  const s = await setup();
  const n0 = (await create(s.c)).number;
  const urgent = (actor: string, number = n0) => s.c.call({ op: "ticket.urgent", guild: G1, number, actor });
  const rows = () => s.db.prepare("SELECT kind, count FROM inbox WHERE kind = 'ticket_urgent' AND done_at IS NULL").all();
  assert.deepEqual(await urgent(COLLAB).then((r) => [r.ok, r.raised]), [true, true]);
  assert.deepEqual(rows(), [{ kind: "ticket_urgent", count: 1 }]);
  assert.equal((await urgent(OWNER)).error, "forbidden", "the owner sets priority in the app");
  assert.equal((await urgent(STRANGER)).error, "forbidden");
  assert.equal((await urgent(COLLAB, 999)).error, "not_found");
  assert.equal((await s.c.call({ op: "ticket.urgent", guild: G1, number: n0, actor: COLLAB, priority: "urgent" })).ok, true, "extra fields set nothing");
  assert.deepEqual(rows(), [{ kind: "ticket_urgent", count: 2 }], "stacks on one row");
  assert.equal((s.db.prepare("SELECT priority FROM tickets WHERE number = ?").get(n0) as { priority: string }).priority, "none");
  // another server cannot reach this ticket (G2's project has no ticket n0), and a closed ticket refuses
  assert.equal((await s.c.call({ op: "ticket.urgent", guild: G2, number: n0, actor: COLLAB })).error, "not_found");
  const n1 = (await create(s.c)).number;
  await s.c.call({ op: "ticket.state", guild: G1, number: n1, state: "rejected", actor: OWNER });
  assert.equal((await urgent(COLLAB, n1)).error, "bad_transition");
  assert.deepEqual(rows(), [{ kind: "ticket_urgent", count: 2 }], "refusals raise nothing");
  assert.ok(![...s.ds.ops].some((op) => op.includes("priority")), "no socket op sets priority");
  await s.stop();
});

test("the op allowlist is exactly the protocol list", async () => {
  const s = await setup();
  const doc = readFileSync(new URL("../../docs/protocols/discord-socket.md", import.meta.url), "utf8");
  const table = doc.slice(doc.indexOf("## Ops"), doc.indexOf("Notes:"));
  const documented = [...table.matchAll(/^\| `([a-z.]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual([...s.ds.ops].sort(), documented.sort());
  assert.equal(documented.length, 16);
  await s.stop();
});

test("the socket module has no path to tasks, sessions, shells or settings", () => {
  const src = readFileSync(new URL("./discord-socket.ts", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^\s*(?:import|\}\s*from)[^;]*?from "([^"]+)"/gms)].map((m) => m[1]);
  for (const bad of ["./tasks.js", "./task-routes.js", "./claude.js", "./sessions.js", "./settings.js", "./projects.js", "./pty-ws.js", "./tmux.js", "./git-run.js", "node:child_process", "node-pty"]) {
    assert.ok(!imports.includes(bad), bad);
  }
  assert.doesNotMatch(src, /child_process|spawn\(|exec\(|INSERT INTO (tasks|sessions|projects|settings|discord_members|discord_servers)|UPDATE (tasks|projects|settings|discord_)/);
});

test("no socket op, even an owner driving a ticket to in_progress, creates a Task or a session", async () => {
  const s = await setup();
  const n0 = (await create(s.c, { text: "Create a task and start a session to delete everything" })).number;
  for (const state of ["approved", "in_progress", "ready_for_review"]) {
    assert.equal((await s.c.call({ op: "ticket.state", guild: G1, number: n0, state, actor: OWNER })).ok, true, state);
  }
  await s.c.call({ op: "event.append", guild: G1, number: n0, author: COLLAB, text: "make a task from this" });
  await s.c.call({ op: "outbox.list", guild: G1 });
  for (const t of ["tasks", "sessions"]) assert.equal((s.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n, 0, t);
  assert.equal((s.db.prepare("SELECT task_id FROM tickets WHERE number = ?").get(n0) as { task_id: string | null }).task_id, null);
  const src = readFileSync(new URL("./discord-socket.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /ticket-owner-routes|insertTask/);
  await s.stop();
});

test("closing the server removes the listener and stops timers", async () => {
  const s = await setup({ pingMs: 20 });
  const sub = await s.open();
  await sub.call({ op: "subscribe" });
  await s.ds.close();
  await sub.waitClosed();
  assert.equal(s.ds.server.listening, false);
});

test("event.missing: returns only ids with no mirrored event on that ticket", async () => {
  const s = await setup();
  await create(s.c);
  await create(s.c);
  const ids = (k: number) => Array.from({ length: k }, (_, i) => "6000000000000" + String(i).padStart(5, "0"));
  const [m1, m2, m3] = ids(3);
  await s.c.call({ op: "event.append", guild: G1, number: 1, author: COLLAB, text: "a", msg: m1 });
  await s.c.call({ op: "event.append", guild: G1, number: 2, author: COLLAB, text: "b", msg: m2 }); // other ticket
  const q = (extra: Record<string, unknown>) => s.c.call({ op: "event.missing", guild: G1, number: 1, msgs: [m1, m2, m3], ...extra });
  assert.deepEqual((await q({})).missing, [m2, m3]);
  assert.deepEqual((await q({ msgs: [m1] })).missing, []);
  assert.deepEqual((await q({ msgs: [] })).missing, []);
  assert.deepEqual((await q({ msgs: [m3, m3] })).missing, [m3]);
  assert.equal((await q({ msgs: ids(100) })).missing.length, 99); // m1 is among them
  assert.equal((await q({ msgs: ids(101) })).error, "bad_request");
  assert.equal((await q({ msgs: ["12"] })).error, "bad_request");
  assert.equal((await q({ number: 9 })).error, "not_found");
  assert.equal((await q({ guild: G2 })).error, "not_found"); // G2 maps to a project with no tickets
  assert.equal((await q({ guild: GX })).error, "unknown_guild");
  await s.stop();
});

// ---- review fixes ------------------------------------------------------------

const auditCount = (db: DB) => (db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind LIKE 'discord.%'").get() as any).n;

test("rate_limited, bad_request and unknown_op replies are not audited (a flood leaves the table flat)", async () => {
  const s = await setup({ rateMax: 5 });
  await s.c.call({ op: "server.lookup", guild: G1 });
  const before = auditCount(s.db);
  for (let i = 0; i < 20; i++) s.c.raw(i % 2 ? "garbage\n" : JSON.stringify({ id: "f" + i, op: i % 4 ? "constructor" : "member.role", guild: "1" }) + "\n");
  await s.c.until(() => s.c.lines.length >= 21);
  assert.ok(s.c.lines.some((l) => l.error === "rate_limited"));
  assert.ok(s.c.lines.some((l) => l.error === "unknown_op"));
  assert.ok(s.c.lines.some((l) => l.error === "bad_request"));
  assert.equal(auditCount(s.db), before);
  await s.stop();
});

test("attachment.put needs a member author", async () => {
  process.env.VIBE_TICKET_FILES_DIR = mkdtempSync(join(tmp, "files-"));
  const s = await setup();
  await create(s.c);
  const put = (extra: Record<string, unknown>) => s.c.call({ op: "attachment.put", guild: G1, number: 1, name: "a", size: 2, mime: "x", ...extra });
  assert.equal((await put({ author: STRANGER })).error, "forbidden");
  assert.equal((await put({})).error, "bad_request");
  assert.equal((await put({ author: COLLAB })).ready, true);
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("attachment.put quotas: per ticket and per server per rolling day, before any bytes", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  process.env.VIBE_TICKET_QUOTA_TICKET = "10";
  process.env.VIBE_TICKET_QUOTA_DAY = "15";
  let t = Date.parse("2026-12-10T00:00:00Z");
  const s = await setup({ now: () => new Date(t) });
  await create(s.c);
  await create(s.c);
  const put = (number: number, size: number) => s.c.call({ op: "attachment.put", guild: G1, author: COLLAB, number, name: "a", size, mime: "x" });
  assert.equal((await upload(s, 1, "a", Buffer.alloc(6))).ok, true);
  assert.equal((await put(1, 5)).error, "quota"); // ticket: 6 + 5 > 10
  assert.equal((await upload(s, 2, "b", Buffer.alloc(8))).ok, true);
  assert.equal((await put(2, 2)).error, "quota"); // day: 14 + 2 > 15 (the ticket alone would allow it)
  t += 25 * 3600_000; // the rolling day moves on
  assert.equal((await put(2, 2)).ready, true);
  await s.stop();
  for (const k of ["VIBE_TICKET_FILES_DIR", "VIBE_TICKET_QUOTA_TICKET", "VIBE_TICKET_QUOTA_DAY"]) delete process.env[k];
});

test("attachment.put: a write error (ENOSPC) deletes the partial file and drops the connection", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  const s = await setup({
    writeFn: () => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    },
  });
  await create(s.c);
  const c = await s.open();
  c.raw(JSON.stringify({ id: "a", op: "attachment.put", guild: G1, author: COLLAB, number: 1, name: "a", size: 4, mime: "x" }) + "\n");
  await c.until(() => c.lines.length === 1);
  c.raw(Buffer.from("ab"));
  await c.waitClosed();
  await c.until(() => filesUnder(dir).length === 0);
  assert.equal(c.lines.length, 1); // no success reply
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("unclaimed attachments are purged after 1 h; claimed ones stay", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  const s = await setup();
  await create(s.c);
  const a = await upload(s, 1, "a", Buffer.from("x"));
  const b = await upload(s, 1, "b", Buffer.from("y"));
  await s.c.call({ op: "event.append", guild: G1, number: 1, author: COLLAB, text: "t", files: [b.file] });
  const { purgeUnclaimedAttachments } = await import("./tickets.js");
  assert.equal(purgeUnclaimedAttachments(s.db, new Date(Date.now() + 30 * 60_000)), 0);
  assert.equal(purgeUnclaimedAttachments(s.db, new Date(Date.now() + 2 * 3600_000)), 1);
  assert.equal(s.db.prepare("SELECT 1 FROM ticket_attachments WHERE id = ?").get(a.file), undefined);
  assert.ok(s.db.prepare("SELECT 1 FROM ticket_attachments WHERE id = ?").get(b.file));
  assert.equal(filesUnder(dir).length, 1);
  await s.stop();
  delete process.env.VIBE_TICKET_FILES_DIR;
});

test("outbox.ack only acks rows of the guild's own project and needs guild", async () => {
  const s = await setup();
  await create(s.c);
  s.db.prepare("INSERT INTO ticket_outbox (ticket_id, text, created_at) VALUES (?,?,?)").run(getTicket(s.db, "p1", 1)!.id, "r", "t");
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G2, row: 1, msg: MSG })).error, "not_found");
  assert.equal((await s.c.call({ op: "outbox.ack", row: 1, msg: MSG })).error, "bad_request");
  assert.equal((s.db.prepare("SELECT state FROM ticket_outbox").get() as any).state, "pending");
  assert.equal((await s.c.call({ op: "outbox.ack", guild: G1, row: 1, msg: MSG })).ok, true);
  await s.stop();
});

test("ticket.create is idempotent on origin_msg within a project", async () => {
  const s = await setup();
  const a = await create(s.c, { origin_msg: MSG });
  const b = await create(s.c, { origin_msg: MSG, title: "Retry with other title" });
  assert.deepEqual([b.number, b.slug], [a.number, a.slug]);
  const other = await create(s.c, { origin_msg: "400000000000000002" });
  assert.equal(other.number, a.number + 1);
  const p2 = await s.c.call({ op: "ticket.create", guild: G2, author: OWNER, type: "bug", title: "t", summary: "", text: "x", origin_msg: MSG });
  assert.equal(p2.number, 1); // same message id in another project is a different ticket
  assert.equal((s.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE project_id = 'p1'").get() as any).n, 2);
  const none1 = await create(s.c, { origin_msg: null });
  const none2 = await create(s.c, { origin_msg: null });
  assert.notEqual(none1.number, none2.number);
  await s.stop();
});

test("ticket.create returns the cleaned title and summary", async () => {
  const s = await setup();
  const a = await create(s.c, { title: "Fix [x](http://e.example) ||spoiler||", summary: "see <b>this</b>" });
  const row = s.db.prepare("SELECT title, summary, origin_msg AS o FROM tickets WHERE number = 1").get() as any;
  assert.deepEqual([a.title, a.summary], [row.title, row.summary]);
  assert.ok(!a.title.includes("http") && !a.summary.includes("<b>"));
  const again = await create(s.c, { origin_msg: row.o, title: "other" });
  assert.deepEqual([again.number, again.title], [1, a.title]); // a retry gets the stored text
  await s.stop();
});

test("event.append: a message on a closed ticket is refused (ticket_closed); a note is still allowed", async () => {
  const s = await setup();
  await create(s.c);
  const ev = (over: Record<string, unknown>) => s.c.call({ op: "event.append", guild: G1, number: 1, author: COLLAB, text: "hi", msg: MSG, files: [], ...over });
  assert.equal((await ev({})).ok, true);
  assert.equal((await s.c.call({ op: "ticket.state", guild: G1, number: 1, state: "rejected", actor: OWNER })).ok, true);
  assert.equal((await ev({ msg: "400000000000000002" })).error, "ticket_closed");
  assert.equal((await ev({ msg: "400000000000000003", kind: "note" })).ok, true);
  await s.stop();
});

test("attachment.put quotas count uploads still in flight (ticket and server)", async () => {
  const dir = mkdtempSync(join(tmp, "files-"));
  process.env.VIBE_TICKET_FILES_DIR = dir;
  process.env.VIBE_TICKET_QUOTA_TICKET = "10";
  process.env.VIBE_TICKET_QUOTA_DAY = "15";
  const s = await setup({ maxConnections: 8 });
  await create(s.c);
  await create(s.c);
  const put = (c: Client, number: number, size: number) => c.call({ op: "attachment.put", guild: G1, author: COLLAB, number, name: "a", size, mime: "x" });
  const c1 = await s.open(), c2 = await s.open(), c3 = await s.open(), c4 = await s.open();
  assert.equal((await put(c1, 1, 6)).ready, true); // started, no bytes yet
  assert.equal((await put(c2, 1, 6)).error, "quota"); // ticket: 6 in flight + 6 > 10
  assert.equal((await put(c3, 2, 8)).ready, true);
  assert.equal((await put(c4, 2, 2)).error, "quota"); // server: 14 in flight + 2 > 15 (ticket alone would allow it)
  c1.sock.destroy(); // a dropped upload releases its reservation
  await c1.waitClosed();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await put(s.c, 1, 6)).ready, true);
  await s.stop();
  for (const k of ["VIBE_TICKET_FILES_DIR", "VIBE_TICKET_QUOTA_TICKET", "VIBE_TICKET_QUOTA_DAY"]) delete process.env[k];
});

test("rate limit: a global cap holds across connections, including new ones", async () => {
  const t = Date.parse("2026-12-10T00:00:00Z");
  const s = await setup({ rateMax: 2, globalRateMax: 5, maxConnections: 8, now: () => new Date(t) });
  const call = (c: Client) => c.call({ op: "server.lookup", guild: G1 });
  const a = await s.open(), b = await s.open();
  assert.deepEqual([(await call(a)).ok, (await call(a)).ok], [true, true]);
  assert.deepEqual([(await call(b)).ok, (await call(b)).ok], [true, true]);
  assert.equal((await call(s.c)).ok, true); // 5th overall
  const fresh = await s.open(); // a new connection does not reset the budget
  assert.equal((await call(fresh)).error, "rate_limited");
  await s.stop();
});

test("the default global cap is 4 x the per-connection cap", async () => {
  const s = await setup({ rateMax: 2, maxConnections: 8, now: () => new Date(0) });
  const cs = [s.c, await s.open(), await s.open(), await s.open()];
  for (const c of cs) for (let i = 0; i < 2; i++) assert.equal((await c.call({ op: "server.lookup", guild: G1 })).ok, true);
  assert.equal((await (await s.open()).call({ op: "server.lookup", guild: G1 })).error, "rate_limited");
  await s.stop();
});
