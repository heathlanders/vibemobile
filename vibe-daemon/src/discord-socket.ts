// The `vibe-discord` bot's door into the daemon (ADR 0034, docs/protocols/discord-socket.md).
// A Unix socket, mode 600, same Unix user: filesystem access is the auth, like hook.sock.
// NDJSON requests, a fixed allowlist of ops. The bot reads hostile Discord text, so the
// surface is deliberately small: NO op creates a Task or session, runs a command, reads a
// file outside the ticket-files dir, or edits servers, members, projects or settings
// (admin is app-only REST, ticket-admin-routes.ts). The daemon enforces roles itself from
// `discord_members`; every op is audited (op, guild, actor, result; never ticket text).

import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { z, type ZodType } from "zod";
import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { discordEvents, emitDiscordEvent, type DiscordEvent } from "./discord-events.js";
import { triage } from "./triage.js";
import {
  addEvent, autoCloseStale, changeState, createTicket, getTicket, mergeTickets, randomPrefix, safeFileName,
  checkTicketFilesSize, purgeUnclaimedAttachments, TERMINAL, raiseReply, requestUrgent, searchTickets, STATE_OPS, STATES, TYPES, ticketFileMax, ticketFilesDir, ticketQuotaDay,
  ticketQuotaTicket, type Actor,
} from "./tickets.js";

export { emitDiscordEvent };

export const discordSocketPath = () =>
  process.env.VIBE_DISCORD_SOCKET ?? join(homedir(), ".config", "vibe-daemon", "discord", "discord.sock");

const MAX_LINE = 256 * 1024;
const MAX_CONNS = 4;
const RATE_PER_MIN = 60;
const GLOBAL_RATE_FACTOR = 4; // whole-server cap = 4 x the per-connection cap (= MAX_CONNS)
const TRIAGE_PER_MIN = 10;
const BODY_TIMEOUT_MS = 30_000;
const NOT_AUDITED = new Set(["rate_limited", "bad_request", "unknown_op"]);
const PING_MS = 30_000;

type Resp = Record<string, unknown>;
type Role = "owner" | "collaborator";
class OpError extends Error {
  constructor(public code: string) {
    super(code);
  }
}

const sf = z.string().regex(/^\d{17,20}$/);
const num = z.number().int().min(1).max(2_147_483_647);
const lim = z.number().int().min(1).max(1000).optional();
const post = z.string().min(1).max(8000);

type Upload = { upload: { size: number; ticketId: number; projectId: string; name: string; mime: string; path: string } };
type Ctx = { db: DB; projectId: string; guild: string; conn: Conn };
type Def = {
  schema: ZodType<any>;
  guild?: "required" | "optional" | "none"; // default required: unmapped guild → unknown_guild
  run: (ctx: Ctx, a: any) => Resp | Promise<Resp> | Upload;
};

// ---------------------------------------------------------------------------

export type DiscordOpts = {
  now?: () => Date;
  fetchFn?: typeof fetch;
  rateMax?: number;
  globalRateMax?: number;
  triageMax?: number;
  maxConnections?: number;
  pingMs?: number;
  bodyTimeoutMs?: number;
  writeFn?: typeof writeSync; // tests: simulate ENOSPC
};
export type DiscordSocket = { server: Server; ops: string[]; close(): Promise<void> };

type Conn = { socket: Socket; sub: { guild?: string } | null };

export function startDiscordSocket(db: DB, path = discordSocketPath(), o: DiscordOpts = {}): DiscordSocket {
  const now = o.now ?? (() => new Date());
  const rateMax = o.rateMax ?? RATE_PER_MIN;
  const triageMax = o.triageMax ?? TRIAGE_PER_MIN;
  const globalRateMax = o.globalRateMax ?? rateMax * GLOBAL_RATE_FACTOR;
  const triageTimes: number[] = [];
  const allReqTimes: number[] = []; // every connection together: reconnecting does not reset a budget
  // Declared bytes of uploads in progress, so parallel uploads cannot each pass the quota check alone.
  const inflightTicket = new Map<number, number>();
  const inflightProject = new Map<string, number>();
  const bump = (m: Map<any, number>, k: any, by: number) => {
    const v = (m.get(k) ?? 0) + by;
    if (v > 0) m.set(k, v);
    else m.delete(k);
  };

  const roleOf = (guild: string, user: string): Role | null =>
    (db.prepare("SELECT role FROM discord_members WHERE guild_id = ? AND user_id = ?").get(guild, user) as { role: Role } | undefined)?.role ?? null;
  const need = (guild: string, user: string, owner = false): Role => {
    const r = roleOf(guild, user);
    if (!r || (owner && r !== "owner")) throw new OpError("forbidden");
    return r;
  };
  const ticket = (ctx: Ctx, number: number) => {
    const t = getTicket(db, ctx.projectId, number);
    if (!t) throw new OpError("not_found");
    return t;
  };

  const ops: Record<string, Def> = {
    "server.lookup": {
      schema: z.object({ guild: sf }),
      guild: "none",
      run: (_c, a) => {
        const p = db
          .prepare("SELECT p.id, p.name FROM discord_servers s JOIN projects p ON p.id = s.project_id WHERE s.guild_id = ?")
          .get(a.guild) as { id: string; name: string | null } | undefined;
        return p ? { project: { id: p.id, name: p.name } } : { unknown: true };
      },
    },
    "member.role": {
      schema: z.object({ guild: sf, user: sf }),
      run: (c, a) => ({ role: roleOf(c.guild, a.user) ?? "none" }),
    },
    triage: {
      schema: z.object({ guild: sf, text: post, author: sf }),
      run: async (c, a) => {
        need(c.guild, a.author);
        const t = now().getTime();
        while (triageTimes.length && t - triageTimes[0] >= 60_000) triageTimes.shift();
        if (triageTimes.length >= triageMax) throw new OpError("rate_limited");
        triageTimes.push(t);
        const r = await triage(db, c.projectId, a.text, { fetchFn: o.fetchFn, now: now() });
        if (!r.ok) throw new OpError(r.error);
        const { ok: _ok, ...verdict } = r;
        return verdict;
      },
    },
    "ticket.create": {
      schema: z.object({
        guild: sf,
        author: sf,
        type: z.enum(TYPES),
        title: z.string().min(1).max(120),
        summary: z.string().max(1000),
        text: post,
        origin_msg: sf.nullish(),
        links: z.object({ related: num.nullish(), regression_of: num.nullish() }).optional(),
      }),
      run: (c, a) => {
        need(c.guild, a.author);
        for (const n of [a.links?.related, a.links?.regression_of]) if (n != null && !getTicket(db, c.projectId, n)) throw new OpError("bad_request");
        const t = createTicket(
          db,
          {
            projectId: c.projectId, guildId: c.guild, author: a.author, type: a.type, title: a.title, summary: a.summary,
            text: a.text, originMsg: a.origin_msg ?? null, related: a.links?.related ?? null, regressionOf: a.links?.regression_of ?? null,
          },
          now().toISOString(),
        );
        // The cleaned text: the bot shows this, not its own copy of what it sent.
        const row = db.prepare("SELECT title, summary FROM tickets WHERE id = ?").get(t.id) as { title: string; summary: string };
        return { number: t.number, slug: t.slug, title: row.title, summary: row.summary };
      },
    },
    "ticket.channel": {
      schema: z.object({ guild: sf, number: num, channel: sf }),
      run: (c, a) => {
        const t = ticket(c, a.number);
        db.prepare("UPDATE tickets SET channel_id = ?, updated_at = ? WHERE id = ? AND channel_id IS NULL").run(a.channel, now().toISOString(), t.id);
        return { channel: (db.prepare("SELECT channel_id FROM tickets WHERE id = ?").get(t.id) as { channel_id: string }).channel_id };
      },
    },
    "ticket.state": {
      schema: z.object({ guild: sf, number: num, state: z.enum(STATE_OPS), actor: sf }),
      run: (c, a) => {
        const role = need(c.guild, a.actor);
        const r = changeState(db, ticket(c, a.number), a.state, role as Actor, a.actor, now().toISOString());
        if (!r.ok) throw new OpError(r.error);
        return { state: r.to };
      },
    },
    // A collaborator asks for priority urgent (79 U1b): only a ticket_urgent Inbox row for the owner,
    // who sets the priority in the app. The priority itself is never set from Discord.
    "ticket.urgent": {
      schema: z.object({ guild: sf, number: num, actor: sf }),
      run: (c, a) => {
        const role = need(c.guild, a.actor);
        const r = requestUrgent(db, ticket(c, a.number), role as Actor, a.actor, now().toISOString());
        if (!r.ok) throw new OpError(r.error);
        return { raised: r.raised };
      },
    },
    "event.append": {
      schema: z.object({
        guild: sf, number: num, author: sf, text: z.string().max(8000), msg: sf.nullish(),
        files: z.array(z.string().max(64)).max(10).default([]), kind: z.enum(["message", "note"]).default("message"),
      }),
      run: (c, a) => {
        need(c.guild, a.author);
        const t = ticket(c, a.number);
        if (a.kind === "message" && TERMINAL.has(t.state)) throw new OpError("ticket_closed");
        const out = db.transaction(() => {
          // A mirrored message is stored once: a bot retry gets the existing event back (its files stay unclaimed and are purged).
          if (a.kind === "message" && a.msg) {
            const dup = db.prepare("SELECT id FROM ticket_events WHERE ticket_id = ? AND msg_id = ? AND kind = 'message'").get(t.id, a.msg) as { id: number } | undefined;
            if (dup) return { event: dup.id, dup: true };
          }
          for (const f of a.files as string[]) {
            if (!db.prepare("SELECT 1 FROM ticket_attachments WHERE id = ? AND ticket_id = ? AND event_id IS NULL").get(f, t.id)) throw new OpError("bad_request");
          }
          const id = addEvent(db, t.id, { kind: a.kind, author: a.author, text: a.text, msg: a.msg ?? null, files: a.files }, now().toISOString());
          for (const f of a.files as string[]) db.prepare("UPDATE ticket_attachments SET event_id = ? WHERE id = ?").run(id, f);
          return { event: id };
        })();
        // After the commit: a notification must not be raised for a write that could still roll back.
        if (a.kind === "message" && !("dup" in out)) raiseReply(db, t.id, a.author);
        return out;
      },
    },
    "event.missing": {
      // Read-only: which of these Discord message ids are not yet mirrored on the ticket (ids in, ids out).
      schema: z.object({ guild: sf, number: num, msgs: z.array(sf).max(100) }),
      run: (c, a) => {
        const t = ticket(c, a.number);
        const have = new Set(
          (db.prepare(`SELECT msg_id FROM ticket_events WHERE ticket_id = ? AND msg_id IN (${a.msgs.map(() => "?").join(",") || "NULL"})`).all(t.id, ...a.msgs) as { msg_id: string }[]).map((r) => r.msg_id),
        );
        return { missing: [...new Set<string>(a.msgs)].filter((m) => !have.has(m)) };
      },
    },
    "attachment.put": {
      schema: z
        .object({
          guild: sf, author: sf, number: num, name: z.string().min(1).max(300), size: z.number().int().min(1), bytes: z.number().int().optional(),
          mime: z.string().max(200),
        })
        .refine((v) => v.bytes === undefined || v.bytes === v.size),
      run: (c, a) => {
        need(c.guild, a.author);
        const t = ticket(c, a.number);
        const dir = ticketFilesDir();
        if (!dir) throw new OpError("no_store");
        if (a.size > ticketFileMax()) throw new OpError("too_large");
        // Quotas from what is already stored; checked before a single byte is read.
        const stored = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
        if (stored("SELECT COALESCE(SUM(size),0) AS n FROM ticket_attachments WHERE ticket_id = ?", t.id) + (inflightTicket.get(t.id) ?? 0) + a.size > ticketQuotaTicket()) throw new OpError("quota");
        const day = new Date(now().getTime() - 24 * 3600_000).toISOString();
        if (
          stored(
            "SELECT COALESCE(SUM(a.size),0) AS n FROM ticket_attachments a JOIN tickets t ON t.id = a.ticket_id WHERE t.project_id = ? AND a.created_at >= ?",
            c.projectId, day,
          ) + (inflightProject.get(c.projectId) ?? 0) + a.size > ticketQuotaDay()
        ) throw new OpError("quota");
        const seg = (s: string) => (/^\.*$/.test(s) ? "_" : s.replace(/[^A-Za-z0-9._-]/g, "_"));
        const path = join(dir, seg(c.projectId), String(t.number), `${randomPrefix()}-${safeFileName(a.name)}`);
        if (!resolve(path).startsWith(resolve(dir) + sep)) throw new OpError("bad_request");
        const mime = String(a.mime).replace(/[^A-Za-z0-9.+/_-]/g, "").slice(0, 100) || "application/octet-stream";
        return { upload: { size: a.size, ticketId: t.id, projectId: c.projectId, name: safeFileName(a.name), mime, path } };
      },
    },
    "outbox.list": {
      schema: z.object({ guild: sf, limit: lim }),
      run: (c, a) => {
        const rows = db
          .prepare(
            `SELECT o.id, t.number, o.text, o.files, t.author FROM ticket_outbox o JOIN tickets t ON t.id = o.ticket_id
              WHERE t.project_id = ? AND o.state = 'pending' ORDER BY o.id LIMIT ?`,
          )
          .all(c.projectId, Math.min(a.limit ?? 50, 100)) as { id: number; number: number; text: string; files: string | null; author: string | null }[];
        // `owner`: an owner member's Discord id (lowest id; null if none), so the bot can look up a display name.
        const owner = (db.prepare("SELECT user_id FROM discord_members WHERE guild_id = ? AND role = 'owner' ORDER BY user_id LIMIT 1").get(c.guild) as { user_id: string } | undefined)?.user_id ?? null;
        return { rows: rows.map((r) => ({ id: r.id, number: r.number, text: r.text, files: r.files ? JSON.parse(r.files) : [], author: r.author, owner })) };
      },
    },
    "outbox.ack": {
      schema: z
        .object({ guild: sf, row: num, msg: sf.optional(), error: z.string().min(1).max(200).optional() })
        .refine((v) => (v.msg === undefined) !== (v.error === undefined)),
      run: (c, a) => {
        const row = db
          .prepare("SELECT o.* FROM ticket_outbox o JOIN tickets t ON t.id = o.ticket_id WHERE o.id = ? AND t.project_id = ?")
          .get(a.row, c.projectId) as
          | { id: number; ticket_id: number; text: string; state: string }
          | undefined;
        if (!row) throw new OpError("not_found");
        if (row.state !== "pending") return {}; // acked once; a retry is a no-op
        const at = now().toISOString();
        db.transaction(() => {
          if (a.msg) {
            db.prepare("UPDATE ticket_outbox SET state = 'sent', msg_id = ?, sent_at = ? WHERE id = ?").run(a.msg, at, row.id);
            addEvent(db, row.ticket_id, { kind: "outbox", text: row.text, msg: a.msg }, at);
          } else {
            db.prepare("UPDATE ticket_outbox SET state = 'error', error = ?, sent_at = ? WHERE id = ?").run(a.error, at, row.id);
          }
        })();
        return {};
      },
    },
    merge: {
      schema: z.object({ guild: sf, from: num, into: num, actor: sf }),
      run: (c, a) => {
        need(c.guild, a.actor, true);
        const r = mergeTickets(db, c.projectId, a.from, a.into, a.actor, now().toISOString());
        if (!r.ok) throw new OpError(r.error);
        return { number: a.into, moved: r.moved };
      },
    },
    "ticket.search": {
      schema: z.object({
        guild: sf, q: z.string().max(500).optional(), limit: lim, before: num.optional(),
        state: z.union([z.enum(STATES), z.literal("open")]).optional(),
      }),
      run: (c, a) => ({ tickets: searchTickets(db, c.projectId, a.q, a.state, a.limit ?? 20, a.before) }),
    },
    "ticket.get": {
      // Read-only: the stored post, so the bot can repost it in the ticket channel (proposal 76 T1).
      schema: z.object({ guild: sf, number: num }),
      run: (c, a) => {
        const t = ticket(c, a.number);
        const row = db.prepare("SELECT author, origin_msg FROM tickets WHERE id = ?").get(t.id) as { author: string | null; origin_msg: string | null };
        return { number: t.number, title: t.title, text: t.text, author: row.author, origin_msg: row.origin_msg };
      },
    },
    subscribe: {
      schema: z.object({ guild: sf.optional() }),
      guild: "optional",
      run: (c, a) => {
        c.conn.sub = { guild: a.guild };
        return { stream: true };
      },
    },
  };

  // -------------------------------------------------------------------------

  const conns = new Set<Conn>();
  const timers = new Set<NodeJS.Timeout>();
  const audit = (op: string, guild: string, actor: string, result: string) =>
    logEvent(db, `discord.${op}`, null, `guild=${guild} actor=${actor} result=${result}`);

  const server = createServer((socket) => {
    const conn: Conn = { socket, sub: null };
    conns.add(conn);
    let buf: Buffer = Buffer.alloc(0);
    const reqTimes: number[] = [];
    let ping: NodeJS.Timeout | null = null;
    let up = null as { fd: number; got: number; def: Upload["upload"]; timer: NodeJS.Timeout; id: string; guild: string } | null;
    let done = false; // an upload connection carries one put; after the reply it is closed

    const send = (o: object) => {
      if (socket.destroyed) return;
      if (socket.writableLength > 4 * MAX_LINE) return void socket.destroy(); // a stalled reader
      socket.write(JSON.stringify(o) + "\n");
    };
    const onEvent = (e: DiscordEvent) => {
      if (conn.sub && (!conn.sub.guild || conn.sub.guild === e.guild)) send(e);
    };
    discordEvents.on("event", onEvent);

    const dropUpload = () => {
      if (!up) return;
      clearTimeout(up.timer);
      try {
        closeSync(up.fd);
      } catch {}
      rmSync(up.def.path, { force: true });
      release(up.def);
      up = null;
    };
    const release = (u: Upload["upload"]) => {
      bump(inflightTicket, u.ticketId, -u.size);
      bump(inflightProject, u.projectId, -u.size);
    };
    const cleanup = () => {
      dropUpload();
      discordEvents.off("event", onEvent);
      if (ping) {
        clearInterval(ping);
        timers.delete(ping);
      }
      conns.delete(conn);
    };
    socket.on("close", cleanup);
    socket.on("error", () => socket.destroy());

    const reply = (req: { id?: unknown; op?: unknown }, guild: string, actor: string, out: Resp | OpError) => {
      const id = typeof req.id === "string" ? req.id : undefined;
      const op = typeof req.op === "string" && Object.hasOwn(ops, req.op) ? req.op : "unknown_op";
      const body = out instanceof OpError ? { id, ok: false, error: out.code } : { id, ok: true, ...out };
      // Replies a client can produce at will are not audited: a flood must not fill the table.
      if (!(out instanceof OpError && NOT_AUDITED.has(out.code))) audit(op, guild, actor, out instanceof OpError ? out.code : "ok");
      send(body);
      if (!(out instanceof OpError) && out.stream && !ping) {
        ping = setInterval(() => send({ event: "ping" }), o.pingMs ?? PING_MS);
        ping.unref();
        timers.add(ping);
      }
    };

    const startUpload = (req: { id?: unknown }, ctx: Ctx, u: Upload["upload"]) => {
      let fd: number;
      try {
        mkdirSync(dirname(u.path), { recursive: true, mode: 0o700 });
        fd = openSync(u.path, "wx", 0o600);
      } catch {
        return reply({ ...req, op: "attachment.put" }, ctx.guild, "-", new OpError("internal"));
      }
      const timer = setTimeout(() => {
        audit("attachment.put", ctx.guild, "-", "timeout");
        socket.destroy(); // 'close' → cleanup deletes the partial file
      }, o.bodyTimeoutMs ?? BODY_TIMEOUT_MS);
      bump(inflightTicket, u.ticketId, u.size);
      bump(inflightProject, u.projectId, u.size);
      up = { fd, got: 0, def: u, timer, id: typeof req.id === "string" ? req.id : "", guild: ctx.guild };
      send({ id: req.id, ok: true, ready: true });
    };

    const onBody = (chunk: Buffer) => {
      const u = up!;
      if (u.got + chunk.length > u.def.size) {
        audit("attachment.put", u.guild, "-", "long_body");
        return void socket.destroy(); // extra bytes: close and delete
      }
      try {
        (o.writeFn ?? writeSync)(u.fd, chunk);
      } catch {
        audit("attachment.put", u.guild, "-", "write_error"); // ENOSPC etc.
        return void socket.destroy(); // 'close' → cleanup deletes the partial file
      }
      u.got += chunk.length;
      if (u.got < u.def.size) return;
      clearTimeout(u.timer);
      closeSync(u.fd);
      const id = randomUUID();
      try {
        db.prepare("INSERT INTO ticket_attachments (id, ticket_id, name, size, mime, path, created_at) VALUES (?,?,?,?,?,?,?)").run(
          id, u.def.ticketId, u.def.name, u.def.size, u.def.mime, u.def.path, now().toISOString(),
        );
        audit("attachment.put", u.guild, "-", "ok");
        socket.end(JSON.stringify({ id: u.id, ok: true, file: id }) + "\n");
      } catch {
        rmSync(u.def.path, { force: true });
        audit("attachment.put", u.guild, "-", "internal");
        socket.end(JSON.stringify({ id: u.id, ok: false, error: "internal" }) + "\n");
      }
      release(u.def);
      up = null;
      done = true;
    };

    const handle = (line: Buffer) => {
      const t = now().getTime();
      while (reqTimes.length && t - reqTimes[0] >= 60_000) reqTimes.shift();
      while (allReqTimes.length && t - allReqTimes[0] >= 60_000) allReqTimes.shift();
      let req: any;
      try {
        req = JSON.parse(line.toString("utf8"));
      } catch {
        req = null;
      }
      const bare = req && typeof req === "object" && !Array.isArray(req) ? req : null;
      if (reqTimes.length >= rateMax || allReqTimes.length >= globalRateMax) return reply(bare ?? {}, "-", "-", new OpError("rate_limited"));
      reqTimes.push(t);
      allReqTimes.push(t);
      if (!bare) return reply({}, "-", "-", new OpError("bad_request"));
      const def = typeof bare.op === "string" && Object.hasOwn(ops, bare.op) ? ops[bare.op] : null;
      if (!def) return reply(bare, "-", "-", new OpError("unknown_op"));
      const parsed = def.schema.safeParse(bare);
      const guild = typeof bare.guild === "string" && sf.safeParse(bare.guild).success ? bare.guild : "-";
      const who = [bare.actor, bare.author, bare.user].find((v) => typeof v === "string" && sf.safeParse(v).success) ?? "-";
      if (!parsed.success) return reply(bare, guild, who, new OpError("bad_request"));
      const a = parsed.data;
      let projectId = "";
      if ((def.guild ?? "required") !== "none") {
        if (a.guild !== undefined) {
          const p = db.prepare("SELECT project_id FROM discord_servers WHERE guild_id = ?").get(a.guild) as { project_id: string } | undefined;
          if (!p) return reply(bare, guild, who, new OpError("unknown_guild"));
          projectId = p.project_id;
        } else if (def.guild !== "optional") return reply(bare, guild, who, new OpError("bad_request"));
      }
      const ctx: Ctx = { db, projectId, guild: a.guild ?? "-", conn };
      const fail = (e: unknown) => {
        if (!(e instanceof OpError)) console.error("[vibe-daemon] discord op failed:", (e as Error)?.message ?? e);
        reply(bare, guild, who, e instanceof OpError ? e : new OpError("internal"));
      };
      try {
        const out = def.run(ctx, a);
        if (out instanceof Promise) out.then((r) => reply(bare, guild, who, r), fail);
        else if ("upload" in out) startUpload(bare, ctx, (out as Upload).upload);
        else reply(bare, guild, who, out);
      } catch (e) {
        fail(e);
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (done) return;
      if (up) return onBody(chunk);
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        const nl = buf.indexOf(10);
        if (nl < 0 ? buf.length > MAX_LINE : nl > MAX_LINE) return void socket.destroy();
        if (nl < 0) return;
        const line = buf.subarray(0, nl);
        buf = buf.subarray(nl + 1);
        handle(line);
        if (up) {
          // Bytes that arrived with the request line are the start of the body.
          const rest = buf;
          buf = Buffer.alloc(0);
          if (rest.length) onBody(rest);
          return;
        }
      }
    });
  });
  server.maxConnections = o.maxConnections ?? MAX_CONNS;

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  rmSync(path, { force: true }); // stale socket from a previous run
  // umask so the socket is born 600 — no window where group/other can connect.
  const prev = process.umask(0o177);
  try {
    server.listen(path, () => chmodSync(path, 0o600));
  } finally {
    process.umask(prev);
  }

  return {
    server,
    ops: Object.keys(ops), // the allowlist; discord-socket.test.ts pins it to the protocol doc
    close: () =>
      new Promise<void>((res) => {
        for (const t of timers) clearInterval(t);
        for (const c of conns) c.socket.destroy();
        server.close(() => res());
      }),
  };
}

// ---------------------------------------------------------------------------
// Auto-close: ready_for_review untouched for 3 days → done_unconfirmed (74 Q4).

export function runAutoClose(db: DB, now = new Date()): number {
  const closed = autoCloseStale(db, now);
  for (const c of closed) if (c.guild) emitDiscordEvent({ event: "ticket.state", guild: c.guild, number: c.number, state: c.state, actor: "system" });
  return closed.length;
}

export function startTicketAutoClose(db: DB, everyMs = 3600_000, now: () => Date = () => new Date()): { stop(): void } {
  const timer = setInterval(() => {
    try {
      runAutoClose(db, now());
      purgeUnclaimedAttachments(db, now());
    } catch (e) {
      console.error("[vibe-daemon] ticket auto-close failed:", (e as Error)?.message ?? e);
    }
    try {
      checkTicketFilesSize(db); // 75 G7; its own try so one failure skips nothing else
    } catch (e) {
      console.error("[vibe-daemon] ticket files size check failed:", (e as Error)?.message ?? e);
    }
  }, everyMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
