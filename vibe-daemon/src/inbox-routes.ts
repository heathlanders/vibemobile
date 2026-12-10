// Inbox REST (protocols/inbox.md, ADR 0033). Behind the app-wide device auth hook.
// Answers to permissions/questions stay on the session routes; this is read/done/snooze.

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { broadcast, getRow, toItem, type InboxRow } from "./inbox.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const STATES = new Set(["unread", "open", "done", "snoozed"]);
const iso = (s: unknown): string | null => {
  if (typeof s !== "string") return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
// A snooze target must be a plain four-digit-year ISO time (no +275760-year or negative-year forms).
const FOUR_DIGIT_YEAR = /^\d{4}-\d{2}-\d{2}T/;

export function registerInboxRoutes(app: FastifyInstance, db: DB): void {
  // open = not done and not currently snoozed; snoozed = snoozed_until in the future;
  // unread = open and never read.
  app.get("/inbox", async (req, reply) => {
    const q = req.query as { state?: string; project?: string; before?: string; limit?: string };
    if (q.state !== undefined && !STATES.has(q.state)) return reply.code(400).send({ error: "bad state" });
    const before = q.before === undefined ? null : iso(q.before);
    if (q.before !== undefined && !before) return reply.code(400).send({ error: "bad before" });
    const limit = Math.min(Math.max(Math.floor(Number(q.limit)) || DEFAULT_LIMIT, 1), MAX_LIMIT);
    const rows = db
      .prepare(
        `SELECT * FROM inbox
          WHERE (:state IS NULL
                 OR (:state = 'done' AND done_at IS NOT NULL)
                 OR (:state = 'snoozed' AND done_at IS NULL AND snoozed_until > :now)
                 OR (:state IN ('open','unread') AND done_at IS NULL AND (snoozed_until IS NULL OR snoozed_until <= :now)
                     AND (:state = 'open' OR read_at IS NULL)))
            AND (:project IS NULL OR project_id = :project)
            AND (:before IS NULL OR updated_at < :before)
          ORDER BY updated_at DESC, id LIMIT :limit`,
      )
      .all({ state: q.state ?? null, now: new Date().toISOString(), project: q.project ?? null, before, limit }) as InboxRow[];
    return rows.map(toItem);
  });

  app.get("/inbox/:id", async (req, reply) => {
    const row = getRow(db, (req.params as { id: string }).id);
    return row ? toItem(row) : reply.code(404).send({ error: "not found" });
  });

  const upsert = (id: string) => broadcast(db, { t: "inbox.upsert", item: toItem(getRow(db, id)!) });

  app.post("/inbox/:id/read", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getRow(db, id);
    if (!row) return reply.code(404).send({ error: "not found" });
    if (row.done_at) return reply.code(409).send({ error: "already done" });
    db.prepare("UPDATE inbox SET read_at = COALESCE(read_at, ?) WHERE id = ?").run(new Date().toISOString(), id);
    upsert(id);
    return reply.code(204).send();
  });

  app.post("/inbox/:id/done", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!getRow(db, id)) return reply.code(404).send({ error: "not found" });
    db.prepare("UPDATE inbox SET done_at = COALESCE(done_at, ?) WHERE id = ?").run(new Date().toISOString(), id);
    broadcast(db, { t: "inbox.remove", id });
    return reply.code(204).send();
  });

  app.post("/inbox/:id/snooze", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getRow(db, id);
    if (!row) return reply.code(404).send({ error: "not found" });
    if (row.done_at) return reply.code(409).send({ error: "already done" });
    const raw = ((req.body ?? {}) as { until?: unknown }).until;
    const until = iso(raw);
    if (!until || !FOUR_DIGIT_YEAR.test(String(raw)) || Date.parse(until) <= Date.now())
      return reply.code(400).send({ error: "until must be a future ISO time" });
    db.prepare("UPDATE inbox SET snoozed_until = ? WHERE id = ?").run(until, id);
    upsert(id);
    return reply.code(204).send();
  });
}
