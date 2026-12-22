// Drain mode (proposal 82, daemon half): bring busy chat sessions to a safe point before an
// owner-initiated restart. Owner-only: the three routes sit behind the global device-bearer gate
// and no peer tool, run worker or Discord path calls into this module.
//
// While draining the governor refuses AUTOMATIC starts (run steps, schedules, continue-after-limit)
// and the merge queue starts no new test run; owner actions (a phone dispatch) still work.
// Work already in motion (a verification, a merge test already claimed) finishes normally.
// State is in memory only: a restart ends the drain. There is deliberately no restart endpoint.

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { logEvent, type Device } from "./auth.js";
import type { EngineRegistry, EngineSession } from "./engine.js";
import { governor } from "./governor.js";
import { resumeQueues } from "./merge-queue.js";
import { DRAIN_REASON, isDraining, setDraining } from "./drain-flag.js";

export { DRAIN_REASON, isDraining };
const DEFAULT_SEC = 600;
const MIN_SEC = 60;
const MAX_SEC = 3600;
export const TICK_MS = 2_000;
export const SAFE_MS = 30_000; // a session is safe only after this long continuously idle
// A notice is confirmed once its own turn has been seen: two turns ended since it was sent (the running one, then
// the notice's), or a tick saw the session go idle and then busy again. Until then a longer idle is required: the
// notice may be absorbed into the running turn, or its turn may take a while to start.
export const UNCONFIRMED_SAFE_MS = 120_000;
export const EXPIRE_MS = 30 * 60_000; // auto-cancel this long after the deadline

// Fixed text, never built from another session's content. Framed like the run/verify notices.
export const DRAIN_TURN = [
  "[Notice from VibeMobile — not typed by the user.]",
  "The daemon is about to restart. Bring your work to a safe point now: finish the step you are on,",
  "start no new subagents or steps, commit or stash your changes, finish or abort any rebase in progress,",
  "write a handoff if work is left, then end your turn.",
].join(" ");
export const CANCEL_TURN = "The restart was cancelled. If you stopped only because of the restart notice, continue; otherwise do nothing. (not typed by the user)";

export type DrainState = "busy" | "waiting_owner" | "safe" | "timed_out" | "terminal";
type Ctx = { db: DB; registry: EngineRegistry; now: () => number; tickMs: number };
// One notified session: the engine instance told (a restarted worker is a new instance), its finished-turn count
// then, and what the ticks saw: 0 = sent, 1 = idle afterwards, 2 = busy again (the notice turn started).
type Notified = { engine: EngineSession; turns: number; stage: 0 | 1 | 2 };
type Drain = Ctx & { startedAt: number; deadline: number; notified: Map<string, Notified>; idleSince: Map<string, number>; timer: ReturnType<typeof setInterval> };

let drain: Drain | null = null;

type Row = { id: string; project_id: string; title: string | null; kind: string };

const waiting = (s: EngineSession): boolean => {
  const p = s.pending();
  return p.permissions.length > 0 || p.dialogs.length > 0;
};
const rolling = (s: EngineSession): boolean => s.rollingOver?.() === true;
// A running turn (or a prompt waiting on the owner): what a notice is for.
const turnBusy = (s: EngineSession): boolean => s.busy?.() === true || waiting(s);
// Not safe: a turn, a prompt, a rollover, a background task, or an engine that cannot say.
const unsafe = (s: EngineSession): boolean => !s.busy || turnBusy(s) || rolling(s) || (s.backgroundTasks?.() ?? 0) > 0;

function liveRows(d: Drain): Row[] {
  return d.db.prepare("SELECT id, project_id, title, kind FROM sessions WHERE status = 'live' ORDER BY created_at").all() as Row[];
}

// One fixed-text turn, unless the governor would store it for later replay (a budget-held session).
function sendTurn(s: EngineSession, id: string, text: string): boolean {
  if (rolling(s) || governor.wouldHold(id)) return false;
  try {
    s.pushUser(text);
    return true;
  } catch {
    return false; // one session's failure must not stop the others
  }
}

const confirmed = (n: Notified): boolean => n.stage === 2 || (n.engine.turnsEnded?.() ?? 0) - n.turns >= 2;

/** Record idle time and send the notice once per drain to any busy session not yet notified. */
function tick(d: Drain): number {
  const t = d.now();
  if (t >= d.deadline + EXPIRE_MS) {
    cancel(d, "drain.expired", null);
    return 0;
  }
  let sent = 0;
  for (const r of liveRows(d)) {
    const s = r.kind === "claude" ? d.registry.get(r.id) : undefined;
    if (!s) continue;
    let n = d.notified.get(r.id);
    if (n && n.engine !== s) {
      d.notified.delete(r.id); // a restarted worker is a new engine: it is told once itself
      d.idleSince.delete(r.id);
      n = undefined;
    }
    if (unsafe(s)) {
      d.idleSince.delete(r.id);
      if (n?.stage === 1) n.stage = 2;
    } else {
      if (!d.idleSince.has(r.id)) d.idleSince.set(r.id, t);
      if (n?.stage === 0) n.stage = 1;
    }
    const turns = s.turnsEnded?.() ?? 0;
    if (!n && turnBusy(s) && sendTurn(s, r.id, DRAIN_TURN)) {
      d.notified.set(r.id, { engine: s, turns, stage: 0 });
      d.idleSince.delete(r.id);
      sent++;
    }
  }
  return sent;
}

/** Test hook: run one tick now. */
export const _tick = (): number => (drain ? tick(drain) : 0);

function cancel(d: Drain, kind: string, deviceId: string | null): void {
  clearInterval(d.timer);
  drain = null;
  setDraining(false);
  let sent = 0;
  for (const r of liveRows(d)) {
    const s = d.registry.get(r.id);
    if (s && d.notified.get(r.id)?.engine === s && sendTurn(s, r.id, CANCEL_TURN)) sent++;
  }
  logEvent(d.db, kind, deviceId, `notified=${d.notified.size} resumed=${sent}`);
  resumeQueues(d.db); // items left queued while draining proceed
}

type Work = { kind: "verify" | "merge"; id: string; projectId: string; title: string | null; state: string };
// Work with no live session row: verification of a step of a running run (a cancelled run leaves the step marked), and merge items being rebased, tested or merged.
function workOf(db: DB): Work[] {
  const v = db.prepare("SELECT t.id, t.project_id AS projectId, t.title, t.step_state AS state FROM tasks t JOIN runs r ON r.id = t.run_id WHERE t.step_state = 'verifying' AND r.state = 'running'").all() as Omit<Work, "kind">[];
  const m = db
    .prepare(
      "SELECT q.id, q.project_id AS projectId, t.title, q.state FROM merge_queue q LEFT JOIN tasks t ON t.id = q.task_id WHERE q.state IN ('rebasing','testing','merging')",
    )
    .all() as Omit<Work, "kind">[];
  return [...v.map((w) => ({ kind: "verify" as const, ...w })), ...m.map((w) => ({ kind: "merge" as const, ...w }))];
}

function view() {
  const d = drain;
  if (!d) return { active: false, startedAt: null, deadline: null, ready: false, forced: false, sessions: [], work: [] };
  const t = d.now();
  const past = t >= d.deadline;
  const sessions = liveRows(d).map((r) => {
    let state: DrainState = "terminal";
    if (r.kind === "claude") {
      const s = d.registry.get(r.id);
      const n = d.notified.get(r.id);
      if (!s) state = "safe";
      else if (!unsafe(s) && t - (d.idleSince.get(r.id) ?? t) >= (n && n.engine === s && !confirmed(n) ? UNCONFIRMED_SAFE_MS : SAFE_MS)) state = "safe";
      else state = waiting(s) ? "waiting_owner" : "busy";
      if (state !== "safe" && past) state = "timed_out";
    }
    return { id: r.id, projectId: r.project_id, title: r.title, kind: r.kind, state };
  });
  const work = workOf(d.db);
  const natural = work.length === 0 && sessions.every((s) => s.state === "safe" || s.state === "terminal");
  return { active: true, startedAt: new Date(d.startedAt).toISOString(), deadline: new Date(d.deadline).toISOString(), ready: natural || past, forced: past && !natural, sessions, work };
}

export function registerDrainRoutes(app: FastifyInstance, db: DB, registry: EngineRegistry, opts: { now?: () => number; tickMs?: number } = {}): void {
  const device = (req: unknown) => (req as { device?: Device }).device?.id ?? null;
  const ctx: Ctx = { db, registry, now: opts.now ?? Date.now, tickMs: opts.tickMs ?? TICK_MS };

  app.get("/drain", async () => view());

  app.post("/drain", async (req) => {
    if (drain) return view(); // idempotent: no second turn
    const raw = ((req.body ?? {}) as { timeoutSec?: unknown }).timeoutSec;
    const sec = typeof raw === "number" && Number.isFinite(raw) ? Math.min(MAX_SEC, Math.max(MIN_SEC, Math.round(raw))) : DEFAULT_SEC;
    const startedAt = ctx.now();
    const d: Drain = { ...ctx, startedAt, deadline: startedAt + sec * 1000, notified: new Map(), idleSince: new Map(), timer: undefined as never };
    d.timer = setInterval(() => tick(d), ctx.tickMs);
    d.timer.unref?.();
    drain = d;
    setDraining(true);
    const sent = tick(d); // sessions busy right now are told at once; later ones by the ticker
    logEvent(db, "drain.start", device(req), `timeout=${sec}s sent=${sent}`);
    return view();
  });

  app.delete("/drain", async (req) => {
    if (drain) cancel(drain, "drain.cancel", device(req));
    return view();
  });
}
