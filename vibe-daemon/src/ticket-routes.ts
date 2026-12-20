// Ticket read routes for the app (75 Q9, G5, G9): list per project, counts, detail + events,
// attachment download, search. Behind the app-wide device auth hook. All ticket text is
// hostile: returned as data only; files are streamed as downloads, never rendered or run.
// Docs: protocols/discord-socket.md "App REST (read)".

import { createReadStream, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { ftsQuery, safeFileName, ticketFilesDir } from "./tickets.js";

const RECENT_MS = 14 * 24 * 3600_000;
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const TICKET_ID = /^\d{1,9}$/;
const FILE_ID = /^[A-Za-z0-9-]{1,64}$/;

type Row = {
  id: number; project_id: string; number: number; type: string; state: string; title: string; created_at: string;
  updated_at: string; merged_into: number | null; channel_id: string | null; still_broken: number; priority: string;
  built_at: string | null;
};

const LIST_COLS = `t.id, t.project_id, t.number, t.type, t.state, t.title, t.created_at, t.updated_at, t.merged_into, t.channel_id, t.still_broken, t.priority, t.built_at`;

// Kept on the ticket row (set by the still_broken transition, cleared on leaving in_progress), not
// derived from events, which a merge moves between tickets.
const stillBroken = (r: Row) => r.state === "in_progress" && r.still_broken === 1;
const listRow = (r: Row) => ({
  id: r.id, number: r.number, type: r.type, state: r.state, title: r.title, createdAt: r.created_at, updatedAt: r.updated_at,
  mergedInto: r.merged_into, hasChannel: r.channel_id !== null, stillBroken: stillBroken(r), priority: r.priority,
  builtAt: r.built_at,
});

const OPEN = "t.state NOT IN ('rejected','done_confirmed','done_unconfirmed','merged')";

export function registerTicketRoutes(app: FastifyInstance, db: DB): void {
  app.get("/projects/:id/tickets", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)) return reply.code(404).send({ error: "project not found" });
    const rejected = (req.query as { include?: string }).include === "rejected";
    const cutoff = new Date(Date.now() - RECENT_MS).toISOString();
    const rows = db
      .prepare(
        `SELECT ${LIST_COLS} FROM tickets t
          WHERE t.project_id = ?
            AND (${OPEN}
                 OR (t.state IN ('done_confirmed','done_unconfirmed','merged') AND t.state_changed_at >= ?)
                 OR (? AND t.state = 'rejected'))
          ORDER BY t.number DESC`,
      )
      .all(id, cutoff, rejected ? 1 : 0) as Row[];
    return rows.map(listRow);
  });

  // Projects with at least one open ticket; a project not listed has none.
  app.get("/tickets/counts", async () => {
    const rows = db
      .prepare(`SELECT ${LIST_COLS} FROM tickets t WHERE ${OPEN}`)
      .all() as Row[];
    const by = new Map<string, { projectId: string; open: number; waiting: number; built: number }>();
    for (const r of rows) {
      const c = by.get(r.project_id) ?? { projectId: r.project_id, open: 0, waiting: 0, built: 0 };
      c.open++;
      if (r.built_at) c.built++;
      if (r.state === "proposed" || r.state === "in_review" || stillBroken(r)) c.waiting++;
      by.set(r.project_id, c);
    }
    return [...by.values()];
  });

  app.get("/tickets/search", async (req, reply) => {
    const q = req.query as { q?: string; project?: string; limit?: string };
    const m = typeof q.q === "string" ? ftsQuery(q.q) : null;
    if (!m) return reply.code(400).send({ error: "q required" });
    const limit = Math.min(Math.max(Math.floor(Number(q.limit)) || 20, 1), 50);
    const project = typeof q.project === "string" && q.project ? q.project : null;
    const rows = db
      .prepare(
        `SELECT ${LIST_COLS} FROM tickets_fts f JOIN tickets t ON t.id = f.rowid
          WHERE tickets_fts MATCH ? AND (? IS NULL OR t.project_id = ?) ORDER BY bm25(tickets_fts) LIMIT ?`,
      )
      .all(m, project, project, limit) as Row[];
    return rows.map((r) => ({ ...listRow(r), projectId: r.project_id }));
  });

  app.get("/tickets/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!TICKET_ID.test(id)) return reply.code(400).send({ error: "bad id" });
    const t = db
      .prepare(`SELECT ${LIST_COLS}, t.summary, t.text, t.author, t.related, t.regression_of, t.state_changed_at,
                       (SELECT m.id FROM tickets m WHERE m.project_id = t.project_id AND m.number = t.merged_into) AS merged_into_id,
                       t.built_note, t.task_id,
                       (SELECT k.state FROM tasks k WHERE k.id = t.task_id) AS task_state,
                       EXISTS (SELECT 1 FROM discord_servers s WHERE s.project_id = t.project_id) AS mapped
                  FROM tickets t WHERE t.id = ?`)
      .get(Number(id)) as (Row & { summary: string; text: string; author: string | null; related: number | null; regression_of: number | null; state_changed_at: string; merged_into_id: number | null; built_note: string | null; task_id: string | null; task_state: string | null; mapped: number }) | undefined;
    if (!t) return reply.code(404).send({ error: "ticket not found" });
    const qs = req.query as { before?: string; limit?: string };
    const before = qs.before === undefined ? null : Number(qs.before);
    if (before !== null && !(Number.isInteger(before) && before > 0)) return reply.code(400).send({ error: "bad before" });
    const limit = Math.min(Math.max(Math.floor(Number(qs.limit)) || 200, 1), 500);
    const page = db
      .prepare("SELECT id, kind, author, text, files, created_at FROM ticket_events WHERE ticket_id = ? AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?")
      .all(t.id, before, before, limit + 1) as { id: number; kind: string; author: string | null; text: string | null; files: string | null; created_at: string }[];
    const hasMore = page.length > limit;
    const events = page.slice(0, limit).reverse().map((e) => ({
      id: e.id, kind: e.kind, author: e.author, text: e.text, files: e.files ? (JSON.parse(e.files) as string[]) : [], createdAt: e.created_at,
    }));
    const attachments = (
      db.prepare("SELECT id, name, size, mime, event_id FROM ticket_attachments WHERE ticket_id = ? AND event_id IS NOT NULL ORDER BY created_at, id").all(t.id) as {
        id: string; name: string; size: number; mime: string; event_id: number;
      }[]
    ).map((a) => ({ id: a.id, name: a.name, size: a.size, mime: a.mime, eventId: a.event_id }));
    // App replies the bot has not posted yet (or failed to); posted ones show up as `outbox` events.
    const outbox = (
      db.prepare("SELECT id, text, state, error, created_at FROM ticket_outbox WHERE ticket_id = ? AND state != 'sent' ORDER BY id DESC LIMIT 50").all(t.id) as {
        id: number; text: string; state: string; error: string | null; created_at: string;
      }[]
    ).reverse().map((o) => ({ id: o.id, text: o.text, state: o.state, error: o.error, createdAt: o.created_at }));
    // Links the daemon fills (79 U1b): build sessions (ticket_sessions) and the Task's sessions; merge
    // queue items of the Task or of those sessions, with their commits.
    const sessions = (
      db.prepare(
        `SELECT l.session_id AS id, s.title, s.status FROM (
             SELECT session_id, created_at FROM ticket_sessions WHERE ticket_id = ?
             UNION SELECT id, created_at FROM sessions WHERE ? IS NOT NULL AND task_id = ?) l
           LEFT JOIN sessions s ON s.id = l.session_id GROUP BY l.session_id ORDER BY MIN(l.created_at), l.session_id`,
      ).all(t.id, t.task_id, t.task_id) as { id: string; title: string | null; status: string | null }[]
    ).map((s) => ({ id: s.id, title: s.title, status: s.status ?? "deleted" }));
    const merges = (
      db.prepare(
        `SELECT id, state, target, tested_sha, result, updated_at FROM merge_queue
          WHERE (? IS NOT NULL AND task_id = ?) OR session_id IN (SELECT session_id FROM ticket_sessions WHERE ticket_id = ?)
          ORDER BY created_at, id`,
      ).all(t.task_id, t.task_id, t.id) as { id: string; state: string; target: string; tested_sha: string | null; result: string | null; updated_at: string }[]
    ).map((m) => {
      let commits: string[] = [];
      try {
        const c = (JSON.parse(m.result ?? "{}") as { commits?: unknown }).commits;
        if (Array.isArray(c)) commits = c.filter((x): x is string => typeof x === "string");
      } catch {
        /* no result yet */
      }
      return { id: m.id, state: m.state, target: m.target, sha: m.tested_sha, commits, updatedAt: m.updated_at };
    });
    return {
      ticket: {
        ...listRow(t), projectId: t.project_id, summary: t.summary, text: t.text, author: t.author, stateChangedAt: t.state_changed_at,
        links: {
          related: t.related, regressionOf: t.regression_of, sessions, merges,
          task: t.task_id ? { id: t.task_id, state: t.task_state } : null,
        },
        mergedIntoId: t.merged_into_id,
        builtAt: t.built_at, builtNote: t.built_note, taskId: t.task_id, taskMerged: t.task_state === "done", discordMapped: t.mapped === 1,
      },
      events, hasMore, attachments, outbox,
    };
  });

  app.get("/tickets/:id/attachments/:fileId", async (req, reply) => {
    const { id, fileId } = req.params as { id: string; fileId: string };
    const nf = () => reply.code(404).send({ error: "not found" });
    if (!TICKET_ID.test(id) || !FILE_ID.test(fileId)) return nf();
    const a = db.prepare("SELECT name, mime, path FROM ticket_attachments WHERE id = ? AND ticket_id = ? AND event_id IS NOT NULL").get(fileId, Number(id)) as
      | { name: string; mime: string; path: string }
      | undefined;
    const dir = ticketFilesDir();
    if (!a || !dir) return nf();
    let file: string, size: number;
    try {
      const root = realpathSync(dir) + sep;
      file = realpathSync(a.path);
      if (!file.startsWith(root)) return nf();
      const st = statSync(file);
      if (!st.isFile()) return nf();
      size = st.size;
    } catch {
      return nf();
    }
    return reply
      .header("Content-Type", IMAGE_MIMES.has(a.mime) ? a.mime : "application/octet-stream")
      .header("Content-Disposition", `attachment; filename="${safeFileName(a.name)}"`)
      .header("Content-Length", size)
      .header("X-Content-Type-Options", "nosniff")
      .header("Cache-Control", "private, no-store")
      .send(createReadStream(file));
  });
}
