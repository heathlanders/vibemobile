// Inbox REST (protocols/inbox.md, ADR 0033). Behind the app-wide device auth hook.
// Answers to permissions/questions stay on the session routes; this is read/done/snooze.

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { taskSpend, thresholds } from "./governor.js";
import { broadcast, getRow, toItem, type InboxRow } from "./inbox.js";
import { INVISIBLE } from "./tickets.js";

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

// ---- title + context, joined at read time (proposal 79 U1b) ------------------------------
// The row stays text-free (ADR 0033); REST adds the target's title and one line of context.
// Ticket text is hostile: returned as data, like the ticket routes. A gone target = empty strings.

const oneLine = (s: unknown, max = 120): string => {
  const t = String(s ?? "").replace(INVISIBLE, "").replace(/\s+/g, " ").trim(); // no bidi/zero-width tricks in a row
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" · ");
const json = (s: string | null | undefined): Record<string, unknown> => {
  try {
    const v = JSON.parse(s ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
};
const usd = (n: number) => `$${n.toFixed(2)}`;

// "3 files changed, 84 insertions(+), 3 deletions(-)" -> "3 files +84 −3".
const shortStat = (diffstat: unknown): string | null => {
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(String(diffstat ?? ""));
  return m ? `${m[1]} file${m[1] === "1" ? "" : "s"} +${m[2] ?? 0} −${m[3] ?? 0}` : null;
};

const SYSTEM_TITLES: Record<string, string> = {
  system: "System alert",
  ticket_files: "Ticket files are large",
  usage: "Plan usage",
  governor: "Waiting for headroom",
  "device-paired": "A new device was paired",
};

type Described = { title: string; context: string };

function describe(db: DB, r: InboxRow): Described {
  const get = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as T | undefined;
  switch (r.target_kind) {
    case "ticket": {
      const t = get<{ number: number; type: string; title: string; summary: string; author: string | null; priority: string }>(
        "SELECT number, type, title, summary, author, priority FROM tickets WHERE id = ?", Number(r.target_id));
      if (!t) break;
      const author = t.author === "owner-app" ? "owner" : t.author;
      return { title: oneLine(t.title), context: join(`#${t.number}`, t.type, author, oneLine(t.summary, 100), t.priority !== "none" && t.priority) };
    }
    case "merge": {
      const m = get<{ state: string; target: string; result: string | null; branch: string | null; title: string | null }>(
        `SELECT m.state, m.target, m.result, s.worktree_branch AS branch, k.title FROM merge_queue m
           LEFT JOIN sessions s ON s.id = m.session_id LEFT JOIN tasks k ON k.id = m.task_id WHERE m.id = ?`, r.target_id);
      if (!m) break;
      const res = json(m.result);
      const tests = res.test_ok === true ? "tests passed" : res.test_ok === false ? "tests failed" : res.untested ? "untested" : null;
      const reason = m.state === "bounced" && typeof res.reason === "string" ? oneLine(res.reason, 100) : null;
      return { title: oneLine(m.title ?? m.branch ?? m.target), context: join(m.branch ? `${m.branch} → ${m.target}` : `→ ${m.target}`, shortStat(res.diffstat), tests, reason) };
    }
    case "task": {
      const k = get<{ title: string; state: string; step_key: string | null; budget_usd: number | null }>(
        "SELECT title, state, step_key, budget_usd FROM tasks WHERE id = ?", r.target_id);
      if (!k) break;
      let context = k.state;
      if (r.kind === "budget_paused") {
        context = `${usd(taskSpend(db, r.target_id))} / ${usd(k.budget_usd ?? thresholds().taskUsd)}`;
      } else if (r.kind === "verify_failed") {
        const e = get<{ data: string }>(
          "SELECT data FROM run_events WHERE task_id = ? AND kind IN ('verify_result','step_incomplete','step_failed') ORDER BY id DESC LIMIT 1", r.target_id);
        context = join(k.step_key, oneLine(json(e?.data).reason, 100));
      }
      return { title: oneLine(k.title), context };
    }
    case "run": {
      const run = get<{ title: string; state: string }>("SELECT title, state FROM runs WHERE id = ?", r.target_id);
      if (!run) break;
      const e = get<{ data: string }>("SELECT data FROM run_events WHERE run_id = ? AND kind = 'step_deferred' ORDER BY id DESC LIMIT 1", r.target_id);
      const d = json(e?.data);
      return { title: oneLine(run.title), context: join(run.state, typeof d.key === "string" && d.key, oneLine(d.reason, 100)) };
    }
    case "session": {
      const s = get<{ title: string | null }>("SELECT title FROM sessions WHERE id = ?", r.target_id);
      if (!s) break;
      // The pending question or tool. Parallel tool calls are stored together before any approval is asked,
      // so only calls still without a result count, and the row names a tool only when exactly one waits:
      // an Approve button must never sit next to the wrong tool's name.
      let context = "";
      if (r.kind === "question" || r.kind === "cli_question" || r.kind === "permission" || r.kind === "cli_permission") {
        const recent = (db.prepare("SELECT tool_json FROM messages WHERE session_id = ? AND role = 'tool' ORDER BY ts DESC, rowid DESC LIMIT 20")
          .all(r.target_id) as { tool_json: string }[]).map((m) => json(m.tool_json));
        const waiting = recent.filter((t) => !("result" in t));
        if (r.kind.endsWith("question")) {
          const q = (waiting.find((t) => t.name === "AskUserQuestion")?.input as { questions?: { question?: unknown }[] } | undefined)?.questions?.[0]?.question;
          context = q ? oneLine(q) : "";
        } else if (waiting.length === 1) context = oneLine(waiting[0].name, 60);
        else if (waiting.length > 1) context = `${waiting.length} tools waiting`;
      }
      return { title: oneLine(s.title ?? ""), context };
    }
    case "system":
      return { title: SYSTEM_TITLES[r.target_id] ?? "", context: "" };
  }
  return { title: "", context: "" };
}

const withText = (db: DB, r: InboxRow) => {
  let d: Described = { title: "", context: "" };
  try {
    d = describe(db, r);
  } catch {
    /* a target that cannot be read still lists */
  }
  return { ...toItem(r), ...d };
};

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
    return rows.map((r) => withText(db, r));
  });

  app.get("/inbox/:id", async (req, reply) => {
    const row = getRow(db, (req.params as { id: string }).id);
    return row ? withText(db, row) : reply.code(404).send({ error: "not found" });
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
