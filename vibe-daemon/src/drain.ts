// Drain mode (proposal 82, daemon half): bring busy SDK chat sessions to a safe point before an
// owner-initiated restart. Owner-only: the three routes sit behind the global device-bearer gate
// and no peer tool, run worker or Discord path calls into this module.
//
// While draining the governor refuses AUTOMATIC starts (run steps, schedules, continue-after-limit)
// and the merge queue starts no new test run; owner actions (a phone dispatch) still work.
// State is in memory only: a restart ends the drain. There is deliberately no restart endpoint.

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { logEvent, type Device } from "./auth.js";
import type { EngineRegistry } from "./engine.js";
import { resumeQueues } from "./merge-queue.js";

export const DRAIN_REASON = "draining before a restart";
const DEFAULT_SEC = 600;
const MIN_SEC = 60;
const MAX_SEC = 3600;

// Fixed text, never built from another session's content. Framed like the run/verify notices.
export const DRAIN_TURN = [
  "[Notice from VibeMobile — not typed by the user.]",
  "The daemon is about to restart. Bring your work to a safe point now: finish the step you are on,",
  "start no new subagents or steps, commit or stash your changes, finish or abort any rebase in progress,",
  "write a handoff if work is left, then end your turn.",
].join(" ");

export type DrainState = "busy" | "waiting_owner" | "safe" | "timed_out" | "terminal";
type Drain = { startedAt: number; deadline: number };

let drain: Drain | null = null;
export const isDraining = (): boolean => drain !== null;

type Row = { id: string; project_id: string; title: string | null; kind: string };

function view(db: DB, registry: EngineRegistry, now: number) {
  if (!drain) return { active: false, startedAt: null, deadline: null, ready: false, sessions: [] };
  const rows = db.prepare("SELECT id, project_id, title, kind FROM sessions WHERE status = 'live' ORDER BY created_at").all() as Row[];
  const sessions = rows.map((r) => {
    let state: DrainState = "terminal";
    if (r.kind === "claude") {
      const s = registry.get(r.id);
      const p = s?.pending();
      state = !s ? "safe" : p && (p.permissions.length || p.dialogs.length) ? "waiting_owner" : s.busy?.() ? "busy" : "safe";
      if (state !== "safe" && now >= drain!.deadline) state = "timed_out";
    }
    return { id: r.id, projectId: r.project_id, title: r.title, kind: r.kind, state };
  });
  const ready = now >= drain.deadline || sessions.every((s) => s.state === "safe" || s.state === "terminal");
  return { active: true, startedAt: new Date(drain.startedAt).toISOString(), deadline: new Date(drain.deadline).toISOString(), ready, sessions };
}

export function registerDrainRoutes(app: FastifyInstance, db: DB, registry: EngineRegistry, now: () => number = Date.now): void {
  const device = (req: unknown) => (req as { device?: Device }).device?.id ?? null;

  app.get("/drain", async () => view(db, registry, now()));

  app.post("/drain", async (req) => {
    if (drain) return view(db, registry, now()); // idempotent: no second turn
    const raw = ((req.body ?? {}) as { timeoutSec?: unknown }).timeoutSec;
    const sec = typeof raw === "number" && Number.isFinite(raw) ? Math.min(MAX_SEC, Math.max(MIN_SEC, Math.round(raw))) : DEFAULT_SEC;
    drain = { startedAt: now(), deadline: now() + sec * 1000 };
    // One turn to every session that is busy or waiting on the owner; idle sessions get nothing.
    let sent = 0;
    let failed = 0;
    for (const s of view(db, registry, now()).sessions) {
      if (s.kind !== "claude" || s.state === "safe") continue;
      try {
        registry.get(s.id)!.pushUser(DRAIN_TURN);
        sent++;
      } catch {
        failed++; // one session's failure must not stop the others
      }
    }
    logEvent(db, "drain.start", device(req), `timeout=${sec}s sent=${sent} failed=${failed}`);
    return view(db, registry, now());
  });

  app.delete("/drain", async (req) => {
    if (drain) {
      drain = null;
      logEvent(db, "drain.cancel", device(req));
      resumeQueues(db); // items left queued while draining proceed
    }
    return view(db, registry, now());
  });
}
