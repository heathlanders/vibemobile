// The daemon's HTTP surface (M1). Bearer token required on every route except
// the public allowlist (/health, /pair). buildApp(db) returns a configured
// Fastify instance with no network bind, so tests drive it via app.inject().
// Listening is server.ts's job (localhost only — PLAN §5).

import Fastify, { type FastifyInstance } from "fastify";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import type { DB } from "./db.js";
import { authenticate, createPairingCode, pairDevice, recordPairFailure, logEvent, PAIR_TTL_MIN, type Device } from "./auth.js";
import { devicePaired, deviceSeen, forgetDevice, loadKnownDevices } from "./device-alert.js";
import type { PushSender } from "./inbox.js";
import { scanProjects, upsertProjects, projectRoots } from "./scanner.js";
import { realTmux, type Tmux } from "./tmux.js";
import { createSession, registerSessionRoutes } from "./sessions.js";
import { registerAttachmentRoutes } from "./attachments.js";
import { registerFileEditRoutes } from "./file-edits.js";
import { registerSessionImageRoute } from "./session-image.js";
import { registerProjectTreeRoute } from "./project-tree.js";
import { registerPtyWs } from "./pty-ws.js";
import { registerSessionWs } from "./session-ws.js";
import { eventsWsHandler } from "./events-ws.js";
import { registerInboxRoutes } from "./inbox-routes.js";
import { registerPromptRoutes } from "./prompts.js";
import { registerNoteRoutes } from "./notes.js";
import { registerTicketAdminRoutes } from "./ticket-admin-routes.js";
import { registerTicketRoutes } from "./ticket-routes.js";
import { registerTicketOwnerRoutes } from "./ticket-owner-routes.js";
import { registerTaskRoutes } from "./task-routes.js";
import { registerRunRoutes } from "./run-routes.js";
import { configureRuns } from "./runs.js";
import { registerMergeQueueRoutes } from "./merge-queue-routes.js";
import { bounceTask, enqueue as enqueueMerge } from "./merge-queue.js";
import { registerProjectSettingsRoutes } from "./project-settings.js";
import { registerScaffoldRoutes } from "./scaffolds.js";
import { registerProjectCreateRoute } from "./projects.js";
import { registerGitRoutes } from "./git.js";
import { registerRewindRoute } from "./checkpoints.js";
import { registerGitWriteRoutes } from "./git-write.js";
import { registerSettingsRoutes } from "./settings.js";
import { registerForkRoute } from "./fork.js";
import { registerScheduleRoutes } from "./schedule.js";
import { registerCiRoutes } from "./ci.js";
import { registerBrowseRoutes } from "./browse.js";
import { registerProjectFilesRoutes } from "./project-files.js";
import { getOrStart } from "./session-ws.js";
import { registerSpendRoutes } from "./spend.js";
import { registerSystemRoutes } from "./system.js";
import { governor, registerGovernorRoutes } from "./governor.js";
import { registerPlanUsageRoute } from "./usage.js";
import { registerDrainRoutes } from "./drain.js";
import type { ClaudeRegistry } from "./claude.js";

const PUBLIC = new Set(["/health", "/pair"]);

// Failed-auth limiter (security.md #5, user decision 2026-10-06). Tokens are too
// long to guess, so this only caps noise/abuse from one client: after
// AUTH_MAX_FAILS bad tokens in AUTH_WINDOW_MS, that IP gets 429 until the window
// ends. Keyed by req.ip — the tailnet client's address, see trustProxy below.
const AUTH_MAX_FAILS = 20;
const AUTH_WINDOW_MS = 10 * 60_000;
export function authFailLimiter(max = AUTH_MAX_FAILS, windowMs = AUTH_WINDOW_MS, now = () => Date.now()) {
  const fails = new Map<string, { n: number; since: number }>();
  const current = (ip: string) => {
    const f = fails.get(ip);
    if (f && now() - f.since >= windowMs) fails.delete(ip);
    return fails.get(ip);
  };
  return {
    blocked: (ip: string) => (current(ip)?.n ?? 0) >= max,
    // → true exactly when this failure trips the limit (audit once per window).
    fail(ip: string): boolean {
      const f = current(ip) ?? { n: 0, since: now() };
      f.n++;
      fails.set(ip, f);
      return f.n === max;
    },
  };
}

export async function buildApp(
  db: DB,
  tmux: Tmux = realTmux(),
  registry: ClaudeRegistry = new Map(),
  queryFn?: unknown, // injectable Agent SDK query (tests); default = real SDK
  streamTextFn?: unknown, // injectable Vercel AI SDK streamText (native tests); default = real
  // logger: server.ts turns it on (pino → stdout → journald); tests stay quiet. push: the new-device alert's sender (tests).
  opts: { logger?: boolean; push?: PushSender } = {},
): Promise<FastifyInstance> {
  // The daemon binds localhost and `tailscale serve` is the only ingress, so the
  // socket peer is always 127.0.0.1. Trust X-Forwarded-For from loopback ONLY:
  // req.ip becomes the tailnet client's address (the hop tailscale appended),
  // so per-IP limits (/pair, failed auth) are per client, not one shared bucket.
  // Request lines off (/system is polled every few seconds); errors are logged below.
  const app = Fastify({ logger: opts.logger ?? false, disableRequestLogging: true, trustProxy: "127.0.0.1" });
  // A 5xx is logged with its stack and answered without its message (it can carry
  // paths or command text). 4xx (validation, rate limit) keep their own reply.
  app.setErrorHandler((err: { statusCode?: number; message: string }, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) {
      req.log.error({ err, url: req.url }, "request failed");
      return reply.code(500).send({ error: "internal error" });
    }
    return reply.code(status).send({ error: err.message });
  });
  loadKnownDevices(db); // any device that appears later without a pairing raises an alert
  const authLimit = authFailLimiter();
  await app.register(rateLimit, { global: false }); // opt-in per route
  await app.register(websocket);

  // WS auth happens once, at upgrade, so revoking a device must also close its
  // open sockets (proposal 68 A1). Every WS route upgrades through this server.
  const deviceOf = new WeakMap<IncomingMessage, string>();
  const socketsOf = new Map<string, Set<WebSocket>>();
  app.websocketServer.on("connection", (socket: WebSocket, raw: IncomingMessage) => {
    const id = deviceOf.get(raw);
    if (!id) return;
    const set = socketsOf.get(id) ?? new Set();
    socketsOf.set(id, set.add(socket));
    socket.on("close", () => {
      set.delete(socket);
      if (!set.size && socketsOf.get(id) === set) socketsOf.delete(id);
    });
  });

  // Auth gate: reject anything outside PUBLIC without a valid device token.
  app.addHook("onRequest", async (req, reply) => {
    if (PUBLIC.has(req.routeOptions.url ?? "")) return;
    if (authLimit.blocked(req.ip)) return reply.code(429).send({ error: "too many failed attempts" });
    const device = authenticate(db, req.headers.authorization);
    if (!device) {
      logEvent(db, "auth.reject", null, req.url);
      if (authLimit.fail(req.ip)) logEvent(db, "auth.ratelimit", null, req.ip);
      return reply.code(401).send({ error: "unauthorized" });
    }
    deviceSeen(db, device.id, opts.push);
    (req as { device?: Device }).device = device;
    deviceOf.set(req.raw, device.id);
  });

  // Public (no token): liveness for a probe or the owner. 503 if the DB stopped answering.
  app.get("/health", async (_req, reply) => {
    let dbOk = false;
    try {
      dbOk = db.prepare("SELECT 1 AS x").get() !== undefined;
    } catch {
      /* closed or broken */
    }
    const body = { ok: dbOk, db: dbOk, uptimeSec: Math.round(process.uptime()), sessions: registry.size };
    return reply.code(dbOk ? 200 : 503).send(body);
  });

  // Pairing (security #3): redeem a terminal-printed code for a device token.
  // Rate-limited so the 8-digit code can't be brute-forced over the tunnel.
  app.post(
    "/pair",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const { code, device_name: rawName } = (req.body ?? {}) as { code?: unknown; device_name?: unknown };
      // Strings only; the name is stored and logged, so it is capped (proposal 68 A5).
      const device_name = typeof rawName === "string" ? rawName.trim().slice(0, 64) : "";
      if (typeof code !== "string" || !code || !device_name) return reply.code(400).send({ error: "code and device_name required" });
      const result = pairDevice(db, code, device_name);
      if (!result) {
        recordPairFailure(db, device_name);
        return reply.code(401).send({ error: "invalid or expired code" });
      }
      devicePaired(db, result.device_id, opts.push);
      return reply.code(201).send(result); // { device_id, token } — token shown once
    },
  );

  // Device list for the management screen. `current` marks the caller's own
  // device so the client can warn before revoking the phone it's running on.
  app.get("/devices", async (req) => {
    const me = (req as { device?: Device }).device?.id ?? null;
    const rows = db.prepare("SELECT id, name, paired_at, last_seen, expired_at FROM devices ORDER BY paired_at").all() as {
      id: string;
    }[];
    return rows.map((r) => ({ ...r, current: r.id === me }));
  });

  // Register the caller's FCM token so it gets session pushes (push.ts, ADR 0013).
  // Only ever the caller's own row; revoking the device drops the token with it.
  app.post("/devices/fcm", async (req, reply) => {
    const me = (req as { device?: Device }).device?.id;
    const { token } = (req.body ?? {}) as { token?: unknown };
    if (!me) return reply.code(401).send({ error: "unauthorized" });
    if (typeof token !== "string" || !token.trim() || token.length > 4096) {
      return reply.code(400).send({ error: "token required" });
    }
    // One phone, one row: a token can't stay on a revoked-then-re-paired device.
    db.prepare("UPDATE devices SET fcm_token = NULL WHERE fcm_token = ? AND id != ?").run(token, me);
    db.prepare("UPDATE devices SET fcm_token = ? WHERE id = ?").run(token, me);
    logEvent(db, "device.fcm", me, "");
    return reply.code(204).send();
  });

  // Audit-log read (security.md #14). Read-only by design: an audit log the
  // client can mutate isn't an audit log, so there is no DELETE/PATCH here.
  // Deliberately NOT itself audited — logging every read of the log would
  // amplify without adding information.
  // The same path is the global events WebSocket (inbox.upsert/remove + focus, ADR 0033):
  // one route, plain GET = audit read, upgrade = socket, both behind the auth hook above.
  app.route({
    method: "GET",
    url: "/events",
    wsHandler: eventsWsHandler(db),
    handler: async (req) => {
      const { limit, before, kind } = req.query as { limit?: string; before?: string; kind?: string };
      const cap = Math.min(Number(limit) || 100, 200);
      return db
        .prepare(
          `SELECT id, kind, device_id, detail, ts FROM events
            WHERE (:before IS NULL OR ts < :before)
              AND (:kind IS NULL OR kind LIKE :kind || '%')
            ORDER BY ts DESC LIMIT :cap`,
        )
        .all({ before: before ?? null, kind: kind ?? null, cap });
    },
  });

  // Scan the project roots, sync the catalog, return it (auth-gated by the hook
  // above; never add to PUBLIC). Filesystem-only — no shell-out (scanner.ts).
  app.get("/projects", async (req) => {
    const rows = upsertProjects(db, scanProjects(projectRoots()));
    logEvent(db, "projects.scan", (req as { device?: Device }).device?.id ?? null, String(rows.length));
    return rows;
  });

  // Pair a new device from an already-paired one (security #3b, ADR 0029): the
  // same single-use, 10-minute code `npm run pair:new` prints at the server.
  // Auth-gated (never add to PUBLIC) and audited with the issuing device, so a
  // code always traces back to who minted it. Rate-limited like /pair.
  app.post(
    "/devices/pairing-code",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const me = (req as { device?: Device }).device?.id;
      if (!me) return reply.code(401).send({ error: "unauthorized" });
      const code = createPairingCode(db, PAIR_TTL_MIN, me);
      logEvent(db, "pair.code", me, "");
      const expires_at = new Date(Date.now() + PAIR_TTL_MIN * 60_000).toISOString();
      return reply.code(201).send({ code: `${code.slice(0, 4)}-${code.slice(4)}`, expires_at });
    },
  );

  // Per-device revoke (security #4): delete the row → its token stops resolving.
  app.delete("/devices/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const info = db.prepare("DELETE FROM devices WHERE id = ?").run(id);
    if (info.changes === 0) return reply.code(404).send({ error: "not found" });
    forgetDevice(db, id);
    // Codes a lost device minted die with it, or they'd outlive the revoke (ADR 0029).
    db.prepare("UPDATE pairing_codes SET used = 1 WHERE issued_by = ? AND used = 0").run(id);
    logEvent(db, "device.revoked", id, `by ${(req as { device?: Device }).device?.id ?? "unknown"}`);
    // Stop handling its frames now (ws still emits messages while closing), then close.
    for (const socket of socketsOf.get(id) ?? []) {
      socket.removeAllListeners("message");
      socket.close(4401, "device revoked");
    }
    return reply.code(204).send();
  });

  // Session lifecycle (REST) + attach-only byte/event channels (WS). All behind
  // the auth gate above. tmux + the claude registry are injected so tests can
  // drive REST and the Agent SDK without spawning real subprocesses.
  registerSessionRoutes(app, db, tmux, registry);
  registerScheduleRoutes(app, db, registry, { start: (row) => void getOrStart(registry, db, row, queryFn, streamTextFn) }); // scheduled prompts — /schedules (proposal 44)
  registerForkRoute(app, db, registry); // branch a conversation — POST /sessions/:id/fork (proposal 42)
  registerRewindRoute(app, db, registry); // file rewind — POST /sessions/:id/rewind (ADR 0023)
  registerAttachmentRoutes(app, db); // image upload/fetch — /sessions/:id/attachments, /attachments/:id
  registerFileEditRoutes(app, db); // session file viewer — /sessions/:id/file-edits[/diff], /sessions/:id/file (proposal 20)
  registerProjectTreeRoute(app, db); // @file autocomplete — GET /sessions/:id/tree (ADR 0010, names only)
  registerSessionImageRoute(app, db); // chat image preview — GET /sessions/:id/image (ADR 0021, images only)
  registerPtyWs(app, db, tmux); // terminal bytes — WS /pty/:id
  registerSessionWs(app, db, registry, queryFn, streamTextFn); // claude + native events — WS /session/:id
  registerInboxRoutes(app, db); // inbox list/read/done/snooze — /inbox (ADR 0033)
  registerPromptRoutes(app, db); // prompt library CRUD — /prompts
  registerNoteRoutes(app, db); // project notes/TODOs — /projects/:id/notes, /notes/:id (proposal 31)
  registerTicketAdminRoutes(app, db); // Discord server + member admin — /projects/:id/discord[/members/:user] (75 G10, ADR 0034)
  registerTicketRoutes(app, db); // ticket list/counts/detail/attachments/search for the app — /projects/:id/tickets, /tickets/* (75 Q9, G5, G9)
  registerTicketOwnerRoutes(app, db, tmux); // owner actions on tickets — /tickets/:id/{state,build,task,reply}, POST /projects/:id/tickets, /notes/:id/promote (75 Q1, Q2, Q10, Q11, G1, T2)
  registerTaskRoutes(app, db, tmux, { start: (row) => void getOrStart(registry, db, row, queryFn, streamTextFn), registry }); // swarm tasks — /projects/:id/tasks, /tasks/:id[/dispatch] (proposal 65)
  registerRunRoutes(app, db); // orchestration runs — /runs, /runs/:id[/cancel], PUT /sessions/:id/orchestrator (proposal 78, O2)
  configureRuns({
    spawn: (input) => createSession(db, tmux, input, null),
    start: (row) => void getOrStart(registry, db, row, queryFn, streamTextFn),
    inject: (id, text) => {
      const row = db.prepare("SELECT * FROM sessions WHERE id = ? AND kind = 'claude'").get(id) as Record<string, unknown> | undefined;
      if (!row) return false;
      getOrStart(registry, db, row, queryFn, streamTextFn).pushUser(text);
      return true;
    },
    // A finished worker's engine is freed (it no longer counts as live); its row and worktree stay for review and merge.
    bounceMerge: (taskId, reason) => bounceTask({ db, registry }, taskId, reason),
    stopWorker: (id) => {
      const s = registry.get(id);
      if (s && !s.isReapable(0)) return false; // mid-turn or a client is attached
      s?.stop();
      registry.delete(id);
      db.prepare("UPDATE sessions SET status = 'stale' WHERE id = ? AND status = 'live'").run(id); // out of the live cap; a reattach revives it
      logEvent(db, "session.reap", null, id);
      return true;
    },
    // Resource governor (78 O1): headroom + plan limits; a refused step is deferred and retried by the run.
    admit: (s) => governor.admit("run_step", { id: s.taskId }),
    // Verification gate (78 O3): fresh read-only reviewers, then the same enqueue as POST /tasks/:id/enqueue (approval stays on the phone).
    verify: { queryFn: queryFn as any },
    enqueueMerge: async (taskId) => {
      const r = await enqueueMerge({ db, registry }, taskId, null);
      return r.ok ? null : r.error;
    },
  });
  registerMergeQueueRoutes(app, db, { registry }); // swarm merge queue — /tasks/:id/enqueue, /projects/:id/merge-queue, /merge-queue/:id/* (ADR 0032)
  registerProjectSettingsRoutes(app, db); // GET/PUT /projects/:id/settings — merge-queue test command (ADR 0032 §5)
  registerScaffoldRoutes(app, db); // foundation templates CRUD — /scaffolds (proposal 17)
  registerProjectCreateRoute(app, db); // POST /projects — new dir + scaffold + git (proposal 17)
  registerGitRoutes(app, db); // GET /projects/:id/git-status — read-only (ADR 0011)
  registerBrowseRoutes(app, db); // read-only file browser — /sessions/:id/browse[/file] (proposal 46)
  registerProjectFilesRoutes(app, db); // project files: list/text save/download/upload — /projects|sessions/:id/files… (ADR 0030)
  registerCiRoutes(app, db); // GET /projects|sessions/:id/ci — read-only PR + CI status (proposal 45)
  registerGitWriteRoutes(app, db); // stage / commit / branch, no push (ADR 0024)
  registerSpendRoutes(app, db); // GET /spend — token/cost ledger aggregates (ADR 0017)
  registerSettingsRoutes(app, db); // GET/PUT /settings — session rules + disk limits (ADR 0026)
  registerSystemRoutes(app, db); // GET /system — read-only box health (ADR 0019)
  registerGovernorRoutes(app); // GET /governor, POST /governor/budget — admission + budgets (proposal 78 O1)
  registerDrainRoutes(app, db, registry); // owner-only drain before a restart — /drain (proposal 82)
  registerPlanUsageRoute(app); // GET /usage/plan — Max-plan 5h/weekly meters (ADR 0020)

  return app;
}
