// Owner actions on tickets from the app (proposal 75 Q1, Q2, Q10, Q11, G1, T2; step C2).
// Behind the app-wide device auth hook; the actor is `owner-app` (the owner). Ticket text
// is hostile (it came from Discord), so the rules here are the trust boundary:
//   - a ticket reaches a session only through "Build in chat": a NEW session, plan mode
//     always (no mode parameter exists), the text framed as untrusted data;
//   - a Task is made only from text the owner typed or edited in the app, plus a
//     `Ticket #N` reference line; no ticket text is copied in by the daemon;
//   - the Discord bot only ever sees `ticket.state`, `ticket.needs_channel`, `outbox.pending`.
// Docs: protocols/discord-socket.md "App REST (owner actions)".

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import type { Tmux } from "./tmux.js";
import { logEvent, type Device } from "./auth.js";
import { emitDiscordEvent } from "./discord-events.js";
import { isNativeProvider, providerFor } from "./gateway.js";
import { createSession } from "./sessions.js";
import { MAX_BODY_CHARS, MAX_TITLE_CHARS, insertTask } from "./tasks.js";
import { addEvent, changeState, cleanText, clearBuilt, createTicket, frameTicketData, linkSession, setPriority, STATE_OPS, TYPES, type StateOp, type Ticket } from "./tickets.js";

const TICKET_ID = /^\d{1,9}$/;
const MAX_REPLY_CHARS = 8000; // the socket's `post` cap
const MAX_TEXT_CHARS = 8000;
const BUILD_MESSAGES = 10; // latest N mirrored messages in the build prompt
const BUILD_MESSAGE_CHARS = 600;
const BUILD_FIELD_CHARS = 4000;
const BUILD_PROMPT_CHARS = 12_000;
const REF_ROOM = 40; // room kept for the `Ticket #N` line in a Task body
const WHO = "owner-app";
const BATCH_MAX = 100;
const BATCH_ACTIONS = ["close", "send_review", "not_done"] as const;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}… (truncated)` : s);

/** The Discord server mapped to the project, if any. Events for the bot need it. */
const guildOf = (db: DB, projectId: string): string | null =>
  (db.prepare("SELECT guild_id FROM discord_servers WHERE project_id = ?").get(projectId) as { guild_id: string } | undefined)?.guild_id ?? null;

/** First prompt of a Build-in-chat session: the ticket as framed, untrusted data. */
export function buildPrompt(db: DB, t: Ticket): string {
  // Only messages written BEFORE the owner approved the ticket (tickets.approved_event_id: set once by the
  // move to approved, untouched by a merge): what the owner reviewed, not what was added since. An
  // app-filed ticket starts approved, so its cutoff is its creation.
  const msgs = t.approved_event_id != null
    ? (
        db
          .prepare("SELECT text FROM ticket_events WHERE ticket_id = ? AND kind = 'message' AND id < ? AND text IS NOT NULL AND text != '' ORDER BY id DESC LIMIT ?")
          .all(t.id, t.approved_event_id, BUILD_MESSAGES) as { text: string }[]
      ).reverse()
    : [];
  const data = [
    `Ticket #${t.number} (${t.type}, state ${t.state})`,
    `Title: ${t.title}`,
    `Summary: ${t.summary}`,
    `Original text:\n${clip(t.text, BUILD_FIELD_CHARS)}`,
    msgs.length ? `Latest messages:\n${msgs.map((m) => `- ${clip(m.text, BUILD_MESSAGE_CHARS).replace(/\n/g, "\n  ")}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const head = `The project owner asked you to work on ticket #${t.number}. You are in plan mode: read the code and propose a plan; the owner decides whether to leave plan mode.`;
  const tail =
    `When the work is built and tested, call the resolve_ticket tool with number ${t.number}. That only flags the ticket as "built, awaiting the owner's review"; it does not close it.`;
  return `${head}\n\n${frameTicketData(clip(data, BUILD_PROMPT_CHARS - 1500))}\n\n${tail}`;
}

export function registerTicketOwnerRoutes(app: FastifyInstance, db: DB, tmux: Tmux): void {
  const device = (req: unknown) => (req as { device?: Device }).device?.id ?? null;

  const load = (id: string): Ticket | null =>
    TICKET_ID.test(id) ? ((db.prepare("SELECT * FROM tickets WHERE id = ?").get(Number(id)) as Ticket | undefined) ?? null) : null;

  const emitState = (t: Ticket, state: string) => {
    const guild = guildOf(db, t.project_id);
    if (guild) emitDiscordEvent({ event: "ticket.state", guild, number: t.number, state, actor: WHO });
  };

  // Shared by "file from the app" (Q10) and "promote a note" (Q1): a ticket at `approved`,
  // the bot told to make a channel when the project has a mapped server.
  const file = (projectId: string, b: { type: Ticket["type"]; title: string; summary: string; text: string }) => {
    const guild = guildOf(db, projectId);
    const made = createTicket(db, { projectId, guildId: guild, author: WHO, state: "approved", ...b });
    return { made, announce: () => guild && emitDiscordEvent({ event: "ticket.needs_channel", guild, number: made.number, slug: made.slug, type: b.type, title: (db.prepare("SELECT title FROM tickets WHERE id = ?").get(made.id) as { title: string }).title, state: "approved" }) };
  };

  const fields = (b: Record<string, unknown>): { type: Ticket["type"]; title: string; summary: string; text: string } | string => {
    if (typeof b.type !== "string" || !(TYPES as readonly string[]).includes(b.type)) return "type must be bug, feature or update";
    if (typeof b.title !== "string" || !cleanText(b.title)) return "title required";
    if (b.title.length > 120) return "title too long";
    if (b.summary !== undefined && (typeof b.summary !== "string" || b.summary.length > 1000)) return "summary must be a string of at most 1000 chars";
    if (typeof b.text !== "string" || !b.text.trim()) return "text required";
    if (b.text.length > MAX_TEXT_CHARS) return "text too long";
    return { type: b.type as Ticket["type"], title: b.title, summary: (b.summary as string | undefined) ?? "", text: b.text };
  };

  // One state change as the owner: shared by the single route and the batch (85), so both write the
  // same ticket event, audit row, Inbox settle/raise (inside changeState) and Discord `ticket.state`.
  const applyState = (t: Ticket, op: StateOp, dev: string | null) => {
    const r = changeState(db, t, op, WHO, WHO);
    if (!r.ok) return r;
    logEvent(db, "ticket.state", dev, `${t.id}:${op}`);
    emitState(t, r.to);
    return r;
  };

  // "Not done" (85): the built flag and note go; the state stays, nothing goes to Discord.
  const applyClear = (t: Ticket, dev: string | null) => {
    const r = clearBuilt(db, t, WHO);
    if (r.ok) logEvent(db, "ticket.built_clear", dev, `${t.id}`);
    return r;
  };

  // 1. State changes (any owner op in planTransition).
  app.post("/tickets/:id/state", async (req, reply) => {
    const t = load((req.params as { id: string }).id);
    if (!t) return reply.code(404).send({ error: "ticket not found" });
    const op = ((req.body ?? {}) as { op?: unknown }).op;
    if (typeof op !== "string" || !(STATE_OPS as readonly string[]).includes(op)) return reply.code(400).send({ error: "bad op" });
    const r = applyState(t, op as StateOp, device(req));
    if (!r.ok) return reply.code(r.error === "forbidden" ? 403 : 409).send({ error: r.error });
    return { state: r.to };
  });

  // 1b. Clear the built flag ("Not done", 85).
  app.post("/tickets/:id/built/clear", async (req, reply) => {
    const t = load((req.params as { id: string }).id);
    if (!t) return reply.code(404).send({ error: "ticket not found" });
    const r = applyClear(t, device(req));
    if (!r.ok) return reply.code(409).send({ error: r.error });
    return { ok: true };
  });

  // 1c. Batch (85): one project, 1-100 unique ticket ids, each one through the same path as 1 / 1b,
  // one at a time. A failing ticket never stops the others; results come back in request order.
  app.post("/projects/:id/tickets/batch", async (req, reply) => {
    const { id: projectId } = req.params as { id: string };
    const b = (req.body ?? {}) as { action?: unknown; ids?: unknown };
    const action = b.action;
    if (typeof action !== "string" || !(BATCH_ACTIONS as readonly string[]).includes(action)) return reply.code(400).send({ error: "action must be close, send_review or not_done" });
    const ids = b.ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > BATCH_MAX || !ids.every((x) => Number.isInteger(x) && x > 0 && x <= 999_999_999) || new Set(ids).size !== ids.length)
      return reply.code(400).send({ error: `ids must be 1-${BATCH_MAX} unique ticket ids` });
    if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) return reply.code(404).send({ error: "project not found" });
    const dev = device(req);
    const results = (ids as number[]).map((tid) => {
      const t = load(String(tid));
      if (!t || t.project_id !== projectId) return { id: tid, ok: false as const, error: "not_found" };
      if (action === "not_done") {
        const r = applyClear(t, dev);
        return r.ok ? { id: tid, ok: true as const, state: t.state } : { id: tid, ok: false as const, error: r.error };
      }
      const op: StateOp = action === "send_review" ? "ready_for_review" : t.state === "ready_for_review" ? "confirmed" : "close_built";
      const r = applyState(t, op, dev);
      return r.ok ? { id: tid, ok: true as const, state: r.to } : { id: tid, ok: false as const, error: r.error };
    });
    logEvent(db, "ticket.batch", dev, `${projectId}:${action}:${results.filter((r) => r.ok).length}/${results.length}`);
    return { results };
  });

  // 2. Build in chat (T2): a new plan-mode session. Nothing in the body can change that.
  app.post("/tickets/:id/build", async (req, reply) => {
    const t = load((req.params as { id: string }).id);
    if (!t) return reply.code(404).send({ error: "ticket not found" });
    if (t.state !== "approved" && t.state !== "in_progress") return reply.code(409).send({ error: "bad_transition" });
    // The only field read: the model picker, as for Notes. Claude-engine models only (a native engine has no
    // plan-mode lock), validated like the live model switch.
    const raw = ((req.body ?? {}) as { model?: unknown }).model;
    let model: string | undefined;
    if (raw !== undefined && raw !== null) {
      const m = typeof raw === "string" ? raw.trim() : "";
      if (!m || m.length > 128 || /[\s\u0000-\u001f]/.test(m)) return reply.code(400).send({ error: "bad model" });
      if (isNativeProvider(providerFor(m))) return reply.code(400).send({ error: "native models can't build from a ticket: pick a Claude model" });
      model = m;
    }
    const res = await createSession(
      db,
      tmux,
      { project_id: t.project_id, kind: "claude", title: `Ticket #${t.number}`, initialPrompt: buildPrompt(db, t), mode: "plan", model, origin: "ticket" },
      device(req),
    ).catch((e: unknown) => ({ ok: false as const, status: 500, error: e instanceof Error ? e.message : "could not create the session" }));
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    logEvent(db, "ticket.build", device(req), `${t.id}:${res.body.id}`);
    linkSession(db, t.id, res.body.id);
    addEvent(db, t.id, { kind: "note", author: WHO, text: `build started: session ${res.body.id}` });
    if (t.state === "approved") {
      const r = changeState(db, t, "in_progress", WHO, WHO);
      if (r.ok) emitState(t, r.to);
    }
    return reply.code(201).send(res.body);
  });

  // 3. Make Task (Q2): the owner's own text. The daemon adds only a reference line.
  app.post("/tickets/:id/task", async (req, reply) => {
    const t = load((req.params as { id: string }).id);
    if (!t) return reply.code(404).send({ error: "ticket not found" });
    const b = (req.body ?? {}) as { title?: unknown; body?: unknown };
    if (typeof b.title !== "string" || !b.title.trim()) return reply.code(400).send({ error: "title required" });
    if (b.title.trim().length > MAX_TITLE_CHARS) return reply.code(400).send({ error: "title too long" });
    if (typeof b.body !== "string") return reply.code(400).send({ error: "body must be a string" });
    if (b.body.length > MAX_BODY_CHARS - REF_ROOM) return reply.code(400).send({ error: "body too long" });
    if (t.state !== "approved" && t.state !== "in_progress") return reply.code(409).send({ error: "bad_transition" });
    if (t.task_id) return reply.code(409).send({ error: "task_exists" });
    const ref = `Ticket #${t.number}`;
    const taskId = insertTask(db, t.project_id, b.title.trim(), b.body.trim() ? `${b.body.trim()}\n\n${ref}` : ref, [], []);
    db.prepare("UPDATE tickets SET task_id = ?, updated_at = ? WHERE id = ?").run(taskId, new Date().toISOString(), t.id);
    logEvent(db, "task.create", device(req), taskId);
    logEvent(db, "ticket.task", device(req), `${t.id}:${taskId}`);
    addEvent(db, t.id, { kind: "note", author: WHO, text: `task created: ${taskId}` });
    let state = t.state as string;
    if (t.state === "approved") {
      const r = changeState(db, t, "in_progress", WHO, WHO);
      if (r.ok) {
        state = r.to;
        emitState(t, r.to);
      }
    }
    return reply.code(201).send({ taskId, state });
  });

  // 4. Priority (79 U1b): owner only. Any value settles an open `ticket_urgent` request.
  app.post("/tickets/:id/priority", async (req, reply) => {
    const t = load((req.params as { id: string }).id);
    if (!t) return reply.code(404).send({ error: "ticket not found" });
    const p = ((req.body ?? {}) as { priority?: unknown }).priority;
    const r = setPriority(db, t, typeof p === "string" ? p : "", WHO);
    if (!r.ok) return reply.code(r.error === "forbidden" ? 403 : 400).send({ error: r.error === "forbidden" ? r.error : "priority must be none, urgent, high or normal" });
    logEvent(db, "ticket.priority", device(req), `${t.id}:${r.priority}`);
    return { priority: r.priority };
  });

  // 6. Reply via the outbox (Q11): text only; the bot posts it and acks.
  app.post("/tickets/:id/reply", async (req, reply) => {
    const t = load((req.params as { id: string }).id);
    if (!t) return reply.code(404).send({ error: "ticket not found" });
    const text = ((req.body ?? {}) as { text?: unknown }).text;
    if (typeof text !== "string" || !text.trim()) return reply.code(400).send({ error: "text required" });
    if (text.length > MAX_REPLY_CHARS) return reply.code(400).send({ error: "text too long" });
    const guild = guildOf(db, t.project_id);
    if (!guild || !t.channel_id) return reply.code(409).send({ error: "no_channel" });
    const info = db.prepare("INSERT INTO ticket_outbox (ticket_id, text, state, created_at) VALUES (?,?,'pending',?)").run(t.id, text.trim(), new Date().toISOString());
    const id = Number(info.lastInsertRowid);
    logEvent(db, "ticket.reply", device(req), `${t.id}:${id}`);
    emitDiscordEvent({ event: "outbox.pending", guild, id, number: t.number });
    return reply.code(201).send({ id, state: "pending" });
  });

  // 7. File from the app (Q10): starts approved; the duplicate check is the app's search call.
  app.post("/projects/:id/tickets", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id)) return reply.code(404).send({ error: "project not found" });
    const f = fields((req.body ?? {}) as Record<string, unknown>);
    if (typeof f === "string") return reply.code(400).send({ error: f });
    const { made, announce } = file(id, f);
    logEvent(db, "ticket.create", device(req), `${made.id}`);
    announce();
    return reply.code(201).send({ id: made.id, number: made.number, slug: made.slug });
  });

  // 8. Promote a Note (Q1): same as 7 from the note's text; the note is marked done and linked.
  app.post("/notes/:id/promote", async (req, reply) => {
    const { id } = req.params as { id: string };
    const note = db.prepare("SELECT id, project_id, text FROM notes WHERE id = ?").get(id) as { id: string; project_id: string; text: string } | undefined;
    if (!note) return reply.code(404).send({ error: "not found" });
    const b = (req.body ?? {}) as { type?: unknown; title?: unknown };
    const title = b.title === undefined ? note.text.split("\n")[0].slice(0, 120) : b.title;
    const f = fields({ type: b.type, title, summary: cleanText(note.text).slice(0, 1000), text: note.text });
    if (typeof f === "string") return reply.code(400).send({ error: f });
    if (db.prepare("SELECT 1 FROM tickets WHERE promoted_from_note = ?").get(id)) return reply.code(409).send({ error: "already promoted" });
    const { made, announce } = db.transaction(() => {
      const r = file(note.project_id, f);
      db.prepare("UPDATE tickets SET promoted_from_note = ? WHERE id = ?").run(id, r.made.id);
      db.prepare("UPDATE notes SET done = 1, updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
      return r;
    })();
    logEvent(db, "note.promote", device(req), `${id}:${made.id}`);
    announce();
    return reply.code(201).send({ id: made.id, number: made.number, slug: made.slug });
  });
}
