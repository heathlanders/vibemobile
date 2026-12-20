// Ticket state machine, numbering, cleaning, merge, search, auto-close (proposal 74/75, ADR 0034).

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDb } from "./db.js";
import {
  AUTO_CLOSE_MS, STATES, STATE_OPS, TERMINAL, autoCloseStale, changeState, cleanText, createTicket, ftsQuery, getTicket,
  makeSlug, mergeTickets, planTransition, safeFileName, searchTickets, type Actor, type State, type StateOp,
} from "./tickets.js";
import { runAutoClose } from "./discord-socket.js";
import { discordEvents } from "./discord-events.js";

function setup() {
  const db = openDb(":memory:");
  for (const id of ["p1", "p2"]) db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run(id, `/home/user/${id}`, id, "unknown");
  return db;
}
const mk = (db: ReturnType<typeof setup>, projectId = "p1", over: Record<string, unknown> = {}) =>
  createTicket(db, { projectId, type: "bug", title: "Fix the button", summary: "s", text: "t", ...over } as any);

test("transition matrix: every (state, op, actor) follows the table", () => {
  // from-states per op, roles per op (decision 1)
  const from: Record<StateOp, State[]> = {
    in_review: ["proposed", "needs_info"],
    needs_info: ["proposed", "in_review"],
    approved: ["proposed", "in_review", "needs_info"],
    rejected: ["proposed", "in_review", "needs_info"],
    in_progress: ["approved"],
    ready_for_review: ["approved", "in_progress"],
    confirmed: ["ready_for_review"],
    still_broken: ["ready_for_review"],
    force_close: STATES.filter((s) => !TERMINAL.has(s)),
    close_built: ["approved", "in_progress", "ready_for_review"],
  };
  const to: Record<StateOp, State> = {
    in_review: "in_review", needs_info: "needs_info", approved: "approved", rejected: "rejected", in_progress: "in_progress",
    ready_for_review: "ready_for_review", confirmed: "done_confirmed", still_broken: "in_progress", force_close: "done_unconfirmed",
    close_built: "done_confirmed",
  };
  const both = new Set<StateOp>(["confirmed", "still_broken"]);
  for (const op of STATE_OPS) {
    for (const st of STATES) {
      for (const actor of ["owner", "owner-app", "collaborator", "system"] as Actor[]) {
        const r = planTransition(st, op, actor);
        const roleOk = actor === "owner" || actor === "owner-app" || (actor === "collaborator" && both.has(op));
        if (!roleOk) assert.deepEqual(r, { ok: false, error: "forbidden" }, `${st} ${op} ${actor}`);
        else if (!from[op].includes(st)) assert.deepEqual(r, { ok: false, error: "bad_transition" }, `${st} ${op} ${actor}`);
        else assert.equal(r.ok && r.to, to[op], `${st} ${op} ${actor}`);
      }
    }
  }
  // auto_close is system only
  assert.equal(planTransition("ready_for_review", "auto_close", "system").ok, true);
  assert.equal((planTransition("ready_for_review", "auto_close", "owner") as any).error, "forbidden");
  assert.equal((planTransition("in_progress", "auto_close", "system") as any).error, "bad_transition");
});

test("changeState writes an event with the actor and records the special reasons", () => {
  const db = setup();
  const { number } = mk(db);
  const step = (op: StateOp, actor: Actor, who: string) => {
    const t = getTicket(db, "p1", number)!;
    const r = changeState(db, t, op, actor, who);
    assert.equal(r.ok, true, op);
    return getTicket(db, "p1", number)!.state;
  };
  assert.equal(step("approved", "owner", "o1"), "approved");
  assert.equal(step("in_progress", "owner", "o1"), "in_progress");
  assert.equal(step("ready_for_review", "owner", "o1"), "ready_for_review");
  assert.equal(step("still_broken", "collaborator", "c1"), "in_progress");
  assert.equal(step("ready_for_review", "owner", "o1"), "ready_for_review");
  assert.equal(step("confirmed", "collaborator", "c1"), "done_confirmed");
  const ev = db.prepare("SELECT kind, author, text FROM ticket_events WHERE ticket_id = 1 ORDER BY id").all();
  assert.deepEqual(ev.map((e: any) => `${e.author}:${e.text}`), [
    "null:proposed", "o1:approved", "o1:in_progress", "o1:ready_for_review", "c1:still_broken", "o1:ready_for_review", "c1:done_confirmed",
  ]);
  // terminal: nothing moves it
  const r = changeState(db, getTicket(db, "p1", number)!, "force_close", "owner", "o1");
  assert.deepEqual(r, { ok: false, error: "bad_transition" });
  const n2 = mk(db).number;
  changeState(db, getTicket(db, "p1", n2)!, "force_close", "owner", "o1");
  const last = db.prepare("SELECT text FROM ticket_events WHERE ticket_id = 2 ORDER BY id DESC LIMIT 1").get() as any;
  assert.equal(last.text, "force_close");
  assert.equal(getTicket(db, "p1", n2)!.state, "done_unconfirmed");
});

test("auto-close after 3 days (injected clock), system actor, only ready_for_review", () => {
  const db = setup();
  const t0 = new Date("2026-12-01T00:00:00.000Z");
  const a = createTicket(db, { projectId: "p1", type: "bug", title: "a", summary: "", text: "x", guildId: "11111111111111111" }, t0.toISOString());
  const b = createTicket(db, { projectId: "p1", type: "bug", title: "b", summary: "", text: "x" }, t0.toISOString());
  for (const n of [a.number, b.number]) {
    for (const op of ["approved", "in_progress", "ready_for_review"] as StateOp[]) changeState(db, getTicket(db, "p1", n)!, op, "owner", "o", t0.toISOString());
  }
  const c = createTicket(db, { projectId: "p1", type: "bug", title: "c", summary: "", text: "x" }, t0.toISOString()); // proposed: untouched
  assert.deepEqual(autoCloseStale(db, new Date(t0.getTime() + AUTO_CLOSE_MS - 1000)), []);
  const seen: any[] = [];
  const on = (e: any) => seen.push(e);
  discordEvents.on("event", on);
  assert.equal(runAutoClose(db, new Date(t0.getTime() + AUTO_CLOSE_MS)), 2);
  discordEvents.off("event", on);
  assert.equal(getTicket(db, "p1", a.number)!.state, "done_unconfirmed");
  assert.equal(getTicket(db, "p1", c.number)!.state, "proposed");
  const ev = db.prepare("SELECT author, text FROM ticket_events WHERE ticket_id = ? ORDER BY id DESC LIMIT 1").get(a.id) as any;
  assert.deepEqual(ev, { author: "system", text: "auto_close" });
  // only the ticket with a known guild emits
  assert.deepEqual(seen, [{ event: "ticket.state", guild: "11111111111111111", number: a.number, state: "done_unconfirmed", actor: "system" }]);
  assert.equal(runAutoClose(db, new Date(t0.getTime() + AUTO_CLOSE_MS * 2)), 0);
});

test("numbers are sequential per project and unique across two projects", () => {
  const db = setup();
  const nums = [mk(db, "p1"), mk(db, "p2"), mk(db, "p1"), mk(db, "p2"), mk(db, "p1")].map((t) => t.number);
  assert.deepEqual(nums, [1, 1, 2, 2, 3]);
  assert.throws(() => db.prepare("UPDATE tickets SET number = 1 WHERE project_id = 'p1' AND number = 2").run());
});

test("slug is [a-z0-9-], capped, never empty", () => {
  assert.equal(makeSlug("Fix: mobile app BUTTON!"), "fix-mobile-app-button");
  assert.equal(makeSlug("../../etc/passwd"), "etc-passwd");
  assert.equal(makeSlug("héllo wörld 🎉 crash"), "hello-world-crash");
  assert.equal(makeSlug("日本語のタイトル"), "ticket");
  assert.equal(makeSlug("🎉🎉"), "ticket");
  assert.equal(makeSlug(""), "ticket");
  const long = makeSlug("a".repeat(500));
  assert.ok(long.length <= 40);
  assert.match(makeSlug("word ".repeat(30)), /^[a-z0-9-]+$/);
  assert.ok(!makeSlug("word ".repeat(30)).endsWith("-"));
});

test("cleanText strips zero-width, bidi, tag chars and hidden markdown", () => {
  assert.equal(cleanText("ad​min‍﻿"), "admin");
  assert.equal(cleanText("a‮b⁦c⁩"), "abc");
  assert.equal(cleanText("hi" + String.fromCodePoint(0xe0041, 0xe0042) + "!"), "hi!");
  assert.equal(cleanText("see [the docs](https://evil.example/x) now"), "see the docs now");
  assert.equal(cleanText("![pic](https://evil.example/p.png)"), "pic");
  assert.equal(cleanText("[[a](u)](v)"), "a");
  assert.equal(cleanText("x <b>bold</b> <img src=x onerror=y> <https://e.example>"), "x bold");
  assert.equal(cleanText("||secret|| plain"), "secret plain");
  assert.equal(cleanText("  line1\n\nline2\t end "), "line1 line2 end");
});

test("createTicket cleans title and summary and returns the cleaned slug", () => {
  const db = setup();
  const t = createTicket(db, { projectId: "p1", type: "bug", title: "Fix [button](http://e.example)​!", summary: "||x|| <i>y</i>", text: "raw [t](u)" });
  const row = db.prepare("SELECT title, summary, text, slug, state FROM tickets WHERE id = ?").get(t.id) as any;
  assert.deepEqual(row, { title: "Fix button!", summary: "x y", text: "raw [t](u)", slug: "fix-button", state: "proposed" });
  assert.equal(t.slug, "fix-button");
});

test("merge moves events and attachments, refuses across projects and bad states", () => {
  const db = setup();
  const a = mk(db), b = mk(db), other = mk(db, "p2");
  db.prepare("INSERT INTO ticket_attachments (id, ticket_id, name, size, mime, path, created_at) VALUES ('f1', ?, 'n', 1, 'x', '/p', 't')").run(a.id);
  mk(db, "p2");
  const far = mk(db, "p2"); // p2 #3 does not exist in p1
  assert.equal(other.number, 1);
  assert.deepEqual(mergeTickets(db, "p1", a.number, far.number, "o"), { ok: false, error: "not_found" });
  assert.deepEqual(mergeTickets(db, "p1", a.number, 99, "o"), { ok: false, error: "not_found" });
  assert.deepEqual(mergeTickets(db, "p1", a.number, a.number, "o"), { ok: false, error: "bad_request" });
  const r = mergeTickets(db, "p1", a.number, b.number, "o");
  assert.deepEqual(r, { ok: true, moved: 1 }); // a's creation event
  assert.equal(getTicket(db, "p1", a.number)!.state, "merged");
  assert.equal(getTicket(db, "p1", a.number)!.merged_into, b.number);
  assert.equal((db.prepare("SELECT ticket_id FROM ticket_attachments WHERE id = 'f1'").get() as any).ticket_id, b.id);
  assert.deepEqual(mergeTickets(db, "p1", a.number, b.number, "o"), { ok: false, error: "bad_transition" });
  // The bot's close flow learns the `into` ticket from search hits.
  assert.equal(searchTickets(db, "p1", undefined, "merged")[0].merged_into, b.number);
  assert.equal(searchTickets(db, "p1", undefined, "open")[0].merged_into, null);
});

test("search: `before` pages the newest-first list by number", () => {
  const db = setup();
  const nums = [1, 2, 3, 4, 5].map(() => mk(db, "p1", { title: "t", summary: "", text: "" }).number);
  assert.deepEqual(searchTickets(db, "p1", undefined, "open", 2).map((h) => h.number), [nums[4], nums[3]]);
  assert.deepEqual(searchTickets(db, "p1", undefined, "open", 2, nums[3]).map((h) => h.number), [nums[2], nums[1]]);
  assert.deepEqual(searchTickets(db, "p1", undefined, "open", 50, nums[0]), []);
});

test("search: FTS keeps in sync, state filter, open = non-terminal, syntax is escaped", () => {
  const db = setup();
  const a = mk(db, "p1", { title: "Crash on login", summary: "app crashes", text: "tap login" });
  const b = mk(db, "p1", { title: "Dark mode", summary: "want dark", text: "theme" });
  mk(db, "p2", { title: "Crash elsewhere", summary: "", text: "" });
  changeState(db, getTicket(db, "p1", b.number)!, "rejected", "owner", "o");
  assert.deepEqual(searchTickets(db, "p1", "crash", undefined).map((h) => h.number), [a.number]);
  assert.deepEqual(searchTickets(db, "p1", "dark", "open"), []);
  assert.deepEqual(searchTickets(db, "p1", "dark", "rejected").map((h) => h.number), [b.number]);
  assert.equal(searchTickets(db, "p1", undefined, "open").length, 1);
  db.prepare("UPDATE tickets SET title = 'Renamed thing' WHERE id = ?").run(a.id);
  assert.equal(searchTickets(db, "p1", "crash", undefined).length, 0); // the trigger re-indexed the old title away
  assert.equal(searchTickets(db, "p1", "renamed", undefined).length, 1);
  for (const evil of ['"', 'crash OR', "NEAR(a b)", "title:crash", "cra*", "(((", "a AND NOT", "'; DROP TABLE tickets;--", "\u0000"]) {
    assert.doesNotThrow(() => searchTickets(db, "p1", evil, undefined), evil);
  }
  assert.equal(ftsQuery("title:crash NEAR(a b) \"x\" *"), '"title" AND "crash" AND "near" AND "a" AND "b" AND "x"');
  assert.equal(ftsQuery("*** ()"), null);
  assert.equal(searchTickets(db, "p1", "***", undefined).length, 0);
  assert.equal(searchTickets(db, "p1", "", undefined, 500).length <= 50, true);
});

test("file names are reduced to a safe suffix", () => {
  for (const n of ["../../etc/passwd", "a/b\\c.png", "..", "", "x".repeat(300) + ".png", "héllo wörld.txt", "\u0000evil"]) {
    const s = safeFileName(n);
    assert.match(s, /^[A-Za-z0-9._-]+$/, n);
    assert.ok(s.length <= 80);
    assert.ok(!s.startsWith("."));
  }
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.ok(safeFileName("x".repeat(300) + ".png").endsWith(".png"));
});

test("migration: an existing tickets table gains priority = 'none' and keeps its rows; ticket_sessions appears", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibe-ticket-mig-"));
  const file = join(dir, "old.db");
  // The tickets table as it was before 79 U1b (no priority column).
  const raw = new Database(file);
  raw.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, name TEXT, type TEXT, git_branch TEXT, last_active TEXT);
    CREATE TABLE tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, number INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('bug','feature','update')), state TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL,
      text TEXT NOT NULL, slug TEXT NOT NULL, guild_id TEXT, channel_id TEXT, origin_msg TEXT, author TEXT, related INTEGER,
      regression_of INTEGER, promoted_from_note TEXT, task_id TEXT, merged_into INTEGER, still_broken INTEGER NOT NULL DEFAULT 0,
      built_at TEXT, approved_event_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, state_changed_at TEXT NOT NULL,
      UNIQUE (project_id, number));
    INSERT INTO projects (id, path) VALUES ('p1', '/home/user/p1');
    INSERT INTO tickets (project_id, number, type, state, title, summary, text, slug, created_at, updated_at, state_changed_at)
      VALUES ('p1', 1, 'bug', 'proposed', 'Old one', 's', 't', 'old-one', 'x', 'x', 'x');`);
  raw.close();
  const db = openDb(file);
  try {
    const rows = db.prepare("SELECT number, title, priority FROM tickets").all();
    assert.deepEqual(rows, [{ number: 1, title: "Old one", priority: "none" }]);
    assert.throws(() => db.prepare("UPDATE tickets SET priority = 'low'").run(), /CHECK/);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ticket_sessions'").get());
    db.close();
    // Idempotent: a second open changes nothing.
    const again = openDb(file);
    assert.equal((again.prepare("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n, 1);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("search hits and new tickets carry priority (default none)", () => {
  const db = setup();
  mk(db);
  assert.equal(searchTickets(db, "p1", undefined, undefined)[0].priority, "none");
  assert.equal(searchTickets(db, "p1", "button", undefined)[0].priority, "none");
});
