// Resource governor (proposal 78, step O1). Keeps automatic work inside what the box can carry:
// admission control from whole-box /proc readings, a FIFO wait queue, a heavy-job semaphore,
// and spend budgets (per task, per day) that pause, never kill.
//
// Gates AUTOMATIC starts only (schedules, continue-after-limit, task dispatch, O2 workers).
// A start the owner makes themselves is never blocked; it gets a warning when headroom is low.
// Missing readings (non-Linux, no PSI, no cgroup v2) are ignored: a signal we cannot read
// never blocks. Queue and held input live in memory only; durable resume is O9.
//
// Inactive until start() (production) so tests and tools that import other modules are
// never gated by the box they run on.

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { notify, resolve as resolveInbox } from "./inbox.js";
import { realSources, type Sources } from "./system.js";
import { workerDbView } from "./worker-db.js";

const GIB = 1024 ** 3;
const CGROUP_PCT = 90; // daemon cgroup memory.current vs memory.high
export const TICK_MS = 10_000;
export const PRESSURE_REAP_MS = 60_000; // no headroom this long -> reap idle sessions
export const WAIT_NOTE_MS = 5 * 60_000; // a queued item waits this long -> headroom_wait inbox row
const CACHE_MS = 2_000;
const WARN_EVERY_MS = 60_000;

// ---- thresholds (per box, env) ---------------------------------------------------------

export type Thresholds = {
  minAvailGb: number;
  maxSwapPct: number;
  maxMemPsi: number;
  heavySlots: number;
  taskUsd: number;
  dayUsd: number;
};

export function thresholds(env: NodeJS.ProcessEnv = process.env): Thresholds {
  const num = (k: string, d: number, min = 0) => {
    const v = env[k] === undefined || env[k] === "" ? NaN : Number(env[k]);
    return Number.isFinite(v) && v >= min ? v : d;
  };
  return {
    minAvailGb: num("VIBE_GOV_MIN_AVAIL_GB", 4),
    maxSwapPct: num("VIBE_GOV_MAX_SWAP_PCT", 50),
    maxMemPsi: num("VIBE_GOV_MAX_MEM_PSI", 20),
    heavySlots: Math.floor(num("VIBE_GOV_HEAVY_SLOTS", 2, 1)),
    taskUsd: num("VIBE_BUDGET_TASK_USD", 5),
    dayUsd: num("VIBE_BUDGET_DAY_USD", 40),
  };
}

// ---- readings (pure parsers + one reader over injectable Sources) -----------------------

export type Readings = {
  memTotal: number | null; // bytes
  memAvailable: number | null;
  swapUsedPct: number | null; // null when there is no swap
  memPsi: number | null; // /proc/pressure/memory "some avg10"
  cpuPsi: number | null; // /proc/pressure/cpu "some avg10"
  cgroup: { current: number; high: number | null } | null; // the daemon's own cgroup (v2)
};

export const parsePsi = (text: string): number | null => {
  const m = /^some\b.*\bavg10=([\d.]+)/m.exec(text);
  return m ? Number(m[1]) : null;
};

// cgroup v2 line "0::/user.slice/.../vibe-daemon.service" -> the path, else null.
export const parseCgroupPath = (text: string): string | null => /^0::(\/.*)$/m.exec(text)?.[1] ?? null;

const kb = (t: string, k: string): number | null => {
  const m = new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(t);
  return m ? Number(m[1]) * 1024 : null;
};

export function readReadings(src: Sources): Readings {
  const get = (p: string): string | null => {
    try {
      return src.read(p);
    } catch {
      return null;
    }
  };
  const mem = get("/proc/meminfo");
  const swapTotal = mem ? kb(mem, "SwapTotal") : null;
  const swapFree = mem ? kb(mem, "SwapFree") : null;
  const psi = (f: string) => {
    const t = get(`/proc/pressure/${f}`);
    return t === null ? null : parsePsi(t);
  };
  let cgroup: Readings["cgroup"] = null;
  const path = parseCgroupPath(get("/proc/self/cgroup") ?? "");
  if (path && !path.includes("..")) {
    const cur = Number((get(`/sys/fs/cgroup${path}/memory.current`) ?? "").trim());
    const high = Number((get(`/sys/fs/cgroup${path}/memory.high`) ?? "").trim()); // "max" -> NaN -> no limit
    if (Number.isFinite(cur) && cur > 0) cgroup = { current: cur, high: Number.isFinite(high) && high > 0 ? high : null };
  }
  return {
    memTotal: mem ? kb(mem, "MemTotal") : null,
    memAvailable: mem ? kb(mem, "MemAvailable") : null,
    swapUsedPct: swapTotal && swapFree !== null ? Math.round(((swapTotal - swapFree) / swapTotal) * 1000) / 10 : null,
    memPsi: psi("memory"),
    cpuPsi: psi("cpu"),
    cgroup,
  };
}

/** Which box signals say "no headroom". A null reading never blocks. */
export function memoryReasons(r: Readings, t: Thresholds): string[] {
  const out: string[] = [];
  if (r.memAvailable !== null && r.memAvailable < t.minAvailGb * GIB) {
    out.push(`available memory ${(r.memAvailable / GIB).toFixed(1)} GB is under ${t.minAvailGb} GB`);
  }
  if (r.swapUsedPct !== null && r.swapUsedPct >= t.maxSwapPct) out.push(`swap ${r.swapUsedPct}% used (limit ${t.maxSwapPct}%)`);
  if (r.memPsi !== null && r.memPsi >= t.maxMemPsi) out.push(`memory pressure ${r.memPsi} (limit ${t.maxMemPsi})`);
  if (r.cgroup?.high && r.cgroup.current >= (r.cgroup.high * CGROUP_PCT) / 100) {
    out.push(`daemon memory at ${Math.round((r.cgroup.current / r.cgroup.high) * 100)}% of its limit`);
  }
  return out;
}

// ---- budgets ------------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");
/** The box's local calendar day, "YYYY-MM-DD". */
export const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const dayStartIso = (ms: number): string => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
};

export const daySpend = (db: DB, ms: number): number =>
  (db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage_events WHERE ts >= ?").get(dayStartIso(ms)) as { c: number }).c;

const DAY_KEY = "gov.day_cap"; // {day:"YYYY-MM-DD", usd} -- a raise applies to that day only

type TaskSpend = { id: string; project_id: string; session_id: string; cap: number; spent: number };
// A task's spend is the sum over every session that worked on it (sessions.task_id, set at dispatch/claim),
// plus its current session: a re-dispatched task keeps what earlier sessions cost.
const SPENT_SQL = "(SELECT COALESCE(SUM(s.total_cost_usd), 0) FROM sessions s WHERE s.task_id = t.id OR s.id = t.session_id)";
const TASK_SPEND_SQL = `SELECT t.id, t.project_id, t.session_id, COALESCE(t.budget_usd, ?) AS cap, ${SPENT_SQL} AS spent
  FROM tasks t WHERE t.state IN ('running','review')`;

/** What a task has cost so far, across all its sessions. */
export const taskSpend = (db: DB, taskId: string): number =>
  (db.prepare(`SELECT ${SPENT_SQL} AS c FROM tasks t WHERE t.id = ?`).get(taskId) as { c: number } | undefined)?.c ?? 0;

const openRow = (db: DB, targetKind: string, targetId: string): boolean =>
  !!db
    .prepare("SELECT 1 FROM inbox WHERE target_kind = ? AND target_id = ? AND kind = 'budget_paused' AND done_at IS NULL")
    .get(targetKind, targetId);

// ---- the governor -------------------------------------------------------------------------

export type Admit = { ok: true } | { ok: false; reason: string };
type Reap = () => string | null;
type Queued = { kind: string; id?: string; since: number; start: () => void };

export type GovernorOpts = { src?: Sources; now?: () => number; env?: NodeJS.ProcessEnv };

export class Governor {
  readonly th: Thresholds;
  private readonly src: Sources;
  private readonly now: () => number;
  private db: DB | null = null;
  private reap: Reap | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cached: { at: number; r: Readings } | null = null;
  private queue: Queued[] = [];
  private heavyUsed = 0;
  private heavyWaiters: { go: () => void; onAbort: () => void }[] = [];
  private pressureSince: number | null = null;
  private waitNoted = false;
  private lastWarn = -Infinity;
  private held = new Map<string, (() => void)[]>(); // sessionId -> input to replay after a raise
  private dayNoted = false;

  constructor(o: GovernorOpts = {}) {
    this.src = o.src ?? realSources;
    this.now = o.now ?? Date.now;
    this.th = thresholds(o.env);
  }

  get enabled(): boolean {
    return this.db !== null;
  }

  /** Turn gating on (production, tests). `reap` frees one idle session under sustained pressure. */
  enable(db: DB, reap: Reap | null = null): void {
    this.db = db;
    this.reap = reap;
  }

  /** Enable and run the 10 s tick. Returns stop(). */
  start(db: DB, reap: Reap | null = null, tickMs = TICK_MS): () => void {
    this.enable(db, reap);
    this.timer = setInterval(() => this.tick(), tickMs);
    this.timer.unref?.();
    return () => this.stop();
  }

  /** The queue is memory-only: a restart drops it, so say so. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.queue.length && this.db) {
      console.warn(`[governor] dropping ${this.queue.length} queued item(s) on shutdown (not durable until O9)`);
      logEvent(this.db, "governor.queue_dropped", null, String(this.queue.length));
    }
  }

  // ---- readings + gate ----

  readings(): Readings {
    const t = this.now();
    if (!this.cached || t - this.cached.at >= CACHE_MS) this.cached = { at: t, r: readReadings(this.src) };
    return this.cached.r;
  }

  /** Box headroom, plus the day budget. Pure read: no side effects. */
  headroom(): { ok: boolean; reasons: string[]; memoryOk: boolean; dayCapped: boolean } {
    const reasons = memoryReasons(this.readings(), this.th);
    const memoryOk = reasons.length === 0;
    const dayCapped = this.db ? daySpend(this.db, this.now()) >= this.dayCap(this.db) : false;
    if (dayCapped) reasons.push(`day budget reached ($${this.dayCap(this.db!)})`);
    return { ok: reasons.length === 0, reasons, memoryOk, dayCapped };
  }

  private gate(): Admit {
    if (!this.enabled) return { ok: true };
    const h = this.headroom();
    if (h.dayCapped) this.pauseDay();
    return h.ok ? { ok: true } : { ok: false, reason: h.reasons.join("; ") };
  }

  /** Can an automatic start begin now? Refuses while others wait, so the queue stays FIFO. */
  admit(_kind: string, _meta: { id?: string } = {}): Admit {
    if (this.queue.length) return { ok: false, reason: "waiting behind earlier work for headroom" };
    return this.gate();
  }

  /** Run `start` now if there is headroom, else queue it (FIFO, one start per tick). */
  whenAdmitted(kind: string, meta: { id?: string }, start: () => void): "started" | "queued" {
    if (!this.queue.length && this.gate().ok) {
      start();
      return "started";
    }
    this.queue.push({ kind, id: meta.id, since: this.now(), start });
    return "queued";
  }

  /** Owner-made starts are never blocked; when headroom is low, say so (audited at most once a minute). */
  warnIfLow(deviceId: string | null, what: string): { ok: false; reasons: string[] } | null {
    if (!this.db) return null;
    const h = this.headroom();
    if (h.ok) return null;
    if (this.now() - this.lastWarn >= WARN_EVERY_MS) {
      this.lastWarn = this.now();
      logEvent(this.db, "governor.low_headroom", deviceId, `${what}: ${h.reasons.join("; ")}`);
    }
    return { ok: false, reasons: h.reasons };
  }

  // ---- heavy jobs (builds/tests) ----

  /**
   * Take one of VIBE_GOV_HEAVY_SLOTS global slots, then wait for box headroom. The wait is recorded
   * (governor_waits; audit `governor.heavy_wait` when it was noticeable). `signal` cancels the request:
   * a queued wait is dropped and the call rejects; a slot already handed over is given back.
   * The caller MUST call release() (idempotent).
   */
  async acquireHeavy(id?: string, signal?: AbortSignal): Promise<{ release: () => void; waitedMs: number }> {
    if (!this.enabled) return { release() {}, waitedMs: 0 };
    const t0 = this.now();
    await this.takeSlot(signal);
    try {
      await this.admitted("heavy", id, signal);
      if (signal?.aborted) throw new Error("cancelled");
    } catch (e) {
      this.giveSlot();
      throw e;
    }
    const waitedMs = this.now() - t0;
    this.recordWait("heavy", id ?? null, waitedMs);
    let done = false;
    return {
      waitedMs,
      release: () => {
        if (done) return;
        done = true;
        this.giveSlot();
      },
    };
  }

  /** Run `fn` in one of VIBE_GOV_HEAVY_SLOTS global slots, after the box has headroom. */
  async heavy<T>(fn: () => Promise<T>, id?: string): Promise<T> {
    if (!this.enabled) return fn();
    const slot = await this.acquireHeavy(id);
    try {
      return await fn();
    } finally {
      slot.release();
    }
  }

  private takeSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Error("cancelled"));
    if (this.heavyUsed < this.th.heavySlots) {
      this.heavyUsed++;
      return Promise.resolve();
    }
    return new Promise<void>((go, no) => {
      const w = { go, onAbort: () => {} };
      w.onAbort = () => {
        const i = this.heavyWaiters.indexOf(w);
        if (i >= 0) {
          this.heavyWaiters.splice(i, 1);
          no(new Error("cancelled"));
        }
      };
      signal?.addEventListener("abort", w.onAbort, { once: true });
      this.heavyWaiters.push(w); // when a slot frees it is handed over: heavyUsed stays
    });
  }

  private giveSlot(): void {
    const next = this.heavyWaiters.shift();
    if (next) next.go();
    else this.heavyUsed--;
  }

  /** Like whenAdmitted, but the wait can be cancelled: the queue entry is removed and the promise rejects. */
  private admitted(kind: string, id: string | undefined, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Error("cancelled"));
    return new Promise<void>((go, no) => {
      if (!this.queue.length && this.gate().ok) return go();
      const q: Queued = { kind, id, since: this.now(), start: go };
      this.queue.push(q);
      signal?.addEventListener(
        "abort",
        () => {
          const i = this.queue.indexOf(q);
          if (i >= 0) {
            this.queue.splice(i, 1);
            no(new Error("cancelled"));
          }
        },
        { once: true },
      );
    });
  }

  private recordWait(kind: "heavy" | "admission", ref: string | null, ms: number): void {
    if (!this.db) return;
    try {
      this.db.prepare("INSERT INTO governor_waits (ts, kind, ref, wait_ms) VALUES (?,?,?,?)").run(new Date(this.now()).toISOString(), kind, ref, Math.round(ms));
      if (kind === "heavy" && ms >= 1000) logEvent(this.db, "governor.heavy_wait", null, `${ref ?? "-"}:${Math.round(ms / 1000)}s`);
    } catch (e) {
      console.error("[governor] recordWait failed", (e as Error)?.message ?? e);
    }
  }

  // ---- tick: queue, pressure, notes ----

  tick(): void {
    if (!this.db) return;
    try {
      const h = this.headroom();
      // 1. Stop starting first: at most one queued item per tick, so its memory shows in the next reading.
      if (this.queue.length) {
        if (this.gate().ok) {
          const q = this.queue.shift()!;
          this.cached = null;
          logEvent(this.db, "governor.start_queued", null, `${q.kind}${q.id ? ":" + q.id : ""}:${Math.round((this.now() - q.since) / 1000)}s`);
          this.recordWait("admission", `${q.kind}${q.id ? ":" + q.id : ""}`, this.now() - q.since);
          q.start();
        }
        if (this.queue.length && this.now() - this.queue[0].since >= WAIT_NOTE_MS && !this.waitNoted) {
          this.waitNoted = true;
          notify(this.db, { kind: "headroom_wait", projectId: null, target: { kind: "system", id: "governor" } });
        }
      }
      if (!this.queue.length && this.waitNoted) {
        this.waitNoted = false;
        resolveInbox(this.db, { targetKind: "system", targetId: "governor", kind: "headroom_wait" });
      }
      // 2. Then free idle workers once the box has been short of memory for a minute.
      if (h.memoryOk) this.pressureSince = null;
      else {
        this.pressureSince ??= this.now();
        if (this.reap && this.now() - this.pressureSince >= PRESSURE_REAP_MS) {
          const id = this.reap();
          if (id) {
            this.cached = null;
            logEvent(this.db, "governor.reap", null, `${id}: ${h.reasons.join("; ")}`);
          }
        }
      }
      // 3. A new day (or a raise) lifts the day pause.
      if (this.dayNoted && !h.dayCapped) {
        this.dayNoted = false;
        resolveInbox(this.db, { targetKind: "system", targetId: "budget-day", kind: "budget_paused" });
      }
    } catch (e) {
      console.error("[governor] tick failed", (e as Error)?.message ?? e);
    }
  }

  // ---- budgets ----

  dayCap(db: DB): number {
    const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(DAY_KEY) as { value: string } | undefined;
    try {
      const v = row ? JSON.parse(row.value) : null;
      if (v && v.day === localDay(this.now()) && Number.isFinite(v.usd)) return v.usd;
    } catch {
      /* fall through to the default */
    }
    return this.th.dayUsd;
  }

  private pauseDay(): void {
    if (!this.db || openRow(this.db, "system", "budget-day")) return;
    this.dayNoted = true;
    logEvent(this.db, "governor.pause_day", null, `cap=${this.dayCap(this.db)}`);
    notify(this.db, { kind: "budget_paused", projectId: null, target: { kind: "system", id: "budget-day" } });
  }

  private taskOf(sessionId: string): TaskSpend | undefined {
    if (!this.db) return undefined;
    return (this.db.prepare(`${TASK_SPEND_SQL} AND t.session_id = ?`).get(this.th.taskUsd, sessionId) as TaskSpend | undefined);
  }

  private pauseTask(t: TaskSpend): void {
    if (!this.db || openRow(this.db, "task", t.id)) return;
    logEvent(this.db, "governor.pause_task", null, `${t.id}:${t.spent.toFixed(2)}/${t.cap}`);
    notify(this.db, { kind: "budget_paused", projectId: t.project_id, target: { kind: "task", id: t.id }, sessionId: t.session_id });
  }

  /** After a turn's cost is recorded: raise the Inbox item when a cap was crossed. Never stops the turn. */
  afterTurn(sessionId: string): void {
    if (!this.db) return;
    try {
      const t = this.taskOf(sessionId);
      if (t && t.spent >= t.cap) this.pauseTask(t);
      if (daySpend(this.db, this.now()) >= this.dayCap(this.db)) this.pauseDay();
    } catch (e) {
      console.error("[governor] afterTurn failed", (e as Error)?.message ?? e);
    }
  }

  /**
   * Automatic input (not typed by the owner) for a session whose task is over its cap: keep `replay`
   * and return true. The owner's own input never comes here: it goes through and counts.
   */
  holdTurn(sessionId: string, replay: () => void): boolean {
    if (!this.db) return false;
    const t = this.taskOf(sessionId);
    if (!t || t.spent < t.cap) return false;
    const list = this.held.get(sessionId) ?? [];
    list.push(replay);
    this.held.set(sessionId, list);
    this.pauseTask(t);
    return true;
  }

  hasHeld(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  /** A paired device raises a cap. Returns the new state, or an error for the route. */
  raise(
    q: { scope: "day" | "task"; usd: number; taskId?: string },
    deviceId: string | null,
  ): { ok: true; scope: string; capUsd: number; spentUsd: number; paused: boolean } | { ok: false; status: number; error: string } {
    const db = this.db;
    if (!db) return { ok: false, status: 503, error: "the governor is not running" };
    if (!Number.isFinite(q.usd) || q.usd <= 0 || q.usd > 100_000) return { ok: false, status: 400, error: "usd must be a positive number" };
    if (q.scope === "day") {
      const cap = this.dayCap(db);
      if (q.usd <= cap) return { ok: false, status: 400, error: `usd must be above today's cap ($${cap})` };
      db.prepare(
        "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by",
      ).run(DAY_KEY, JSON.stringify({ day: localDay(this.now()), usd: q.usd }), new Date().toISOString(), deviceId);
      logEvent(db, "governor.budget_raise", deviceId, `day:${q.usd}`);
      const spent = daySpend(db, this.now());
      const paused = spent >= q.usd;
      if (!paused) {
        this.dayNoted = false;
        resolveInbox(db, { targetKind: "system", targetId: "budget-day", kind: "budget_paused" });
        this.tick(); // queued starts resume now, not at the next timer
      }
      return { ok: true, scope: "day", capUsd: q.usd, spentUsd: spent, paused };
    }
    const row = db.prepare("SELECT id, session_id, COALESCE(budget_usd, ?) AS cap FROM tasks WHERE id = ?").get(this.th.taskUsd, q.taskId ?? "") as
      | { id: string; session_id: string | null; cap: number }
      | undefined;
    if (!row) return { ok: false, status: 404, error: "no such task" };
    if (q.usd <= row.cap) return { ok: false, status: 400, error: `usd must be above the task's cap ($${row.cap})` };
    db.prepare("UPDATE tasks SET budget_usd = ?, updated_at = ? WHERE id = ?").run(q.usd, new Date().toISOString(), row.id);
    logEvent(db, "governor.budget_raise", deviceId, `task:${row.id}:${q.usd}`);
    const spent = taskSpend(db, row.id);
    const paused = spent >= q.usd;
    if (!paused) {
      resolveInbox(db, { targetKind: "task", targetId: row.id, kind: "budget_paused" });
      if (row.session_id) this.release(row.session_id);
    }
    return { ok: true, scope: "task", capUsd: q.usd, spentUsd: spent, paused };
  }

  private release(sessionId: string): void {
    const list = this.held.get(sessionId) ?? [];
    this.held.delete(sessionId);
    for (const f of list) {
      try {
        f();
      } catch (e) {
        console.error("[governor] replay failed", (e as Error)?.message ?? e);
      }
    }
  }

  metricsView(days: number): { days: DayMetrics[] } {
    return this.db ? metrics(this.db, days, this.now()) : { days: [] };
  }

  // ---- read model for GET /governor ----

  view() {
    const r = this.readings();
    const h = this.headroom();
    const db = this.db;
    const now = this.now();
    const tasks = db ? (db.prepare(TASK_SPEND_SQL).all(this.th.taskUsd) as TaskSpend[]) : [];
    return {
      enabled: this.enabled,
      readings: { ...r, cgroupPct: r.cgroup?.high ? Math.round((r.cgroup.current / r.cgroup.high) * 100) : null },
      thresholds: { ...this.th, cgroupPct: CGROUP_PCT },
      headroom: { ok: h.ok, reasons: h.reasons },
      heavy: { used: this.heavyUsed, total: this.th.heavySlots, waiting: this.heavyWaiters.length },
      queue: this.queue.map((q) => ({ kind: q.kind, since: new Date(q.since).toISOString() })),
      workerDbs: db ? workerDbView(db) : { ready: 0, failed: [] },
      spend: {
        day: db ? { spentUsd: daySpend(db, now), capUsd: this.dayCap(db), paused: h.dayCapped } : null,
        pausedTasks: tasks.filter((t) => t.spent >= t.cap).map((t) => ({ taskId: t.id, spentUsd: t.spent, capUsd: t.cap })),
      },
    };
  }
}

// ---- throughput metrics (GET /governor/metrics) ---------------------------------------------

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const secs = (ms: number | null): number | null => (ms === null ? null : Math.round(ms / 100) / 10);
const round2 = (n: number): number => Math.round(n * 100) / 100;

export type DayMetrics = {
  day: string;
  stepsMerged: number;
  costPerMergedStepUsd: number | null; // sum of the merged steps' task spend / steps merged
  heavyWaits: number;
  heavyWaitMedianS: number | null;
  heavyWaitMaxS: number | null;
  admissionWaits: number;
  admissionWaitMedianS: number | null;
  admissionWaitMaxS: number | null;
  reviewMedianS: number | null; // owner review time: awaiting_approval -> merged
  reviewMaxS: number | null;
};

/** One row per local day, oldest first, `days` days ending today (empty days included). */
export function metrics(db: DB, days: number, nowMs: number = Date.now()): { days: DayMetrics[] } {
  const n = Math.min(90, Math.max(1, Math.floor(days)));
  const keys: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(nowMs);
    keys.push(localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - i, 12).getTime()));
  }
  const since = new Date(new Date(`${keys[0]}T00:00:00`).getTime()).toISOString();
  const by = <T>(rows: T[], tsOf: (r: T) => string): Map<string, T[]> => {
    const m = new Map<string, T[]>();
    for (const r of rows) {
      const k = localDay(Date.parse(tsOf(r)));
      (m.get(k) ?? m.set(k, []).get(k)!).push(r);
    }
    return m;
  };
  const waits = db.prepare("SELECT ts, kind, wait_ms FROM governor_waits WHERE ts >= ?").all(since) as { ts: string; kind: string; wait_ms: number }[];
  const merged = db
    .prepare("SELECT m.updated_at AS ts, m.ready_at, (SELECT COALESCE(SUM(s.total_cost_usd), 0) FROM sessions s WHERE s.task_id = m.task_id OR s.id = m.session_id) AS cost FROM merge_queue m WHERE m.state = 'merged' AND m.updated_at >= ?")
    .all(since) as { ts: string; ready_at: string | null; cost: number }[];
  const w = by(waits, (r) => r.ts);
  const g = by(merged, (r) => r.ts);
  return {
    days: keys.map((day) => {
      const ws = w.get(day) ?? [];
      const heavy = ws.filter((x) => x.kind === "heavy").map((x) => x.wait_ms);
      const adm = ws.filter((x) => x.kind === "admission").map((x) => x.wait_ms);
      const ms = g.get(day) ?? [];
      const review = ms.filter((x) => x.ready_at).map((x) => Math.max(0, Date.parse(x.ts) - Date.parse(x.ready_at!)));
      return {
        day,
        stepsMerged: ms.length,
        costPerMergedStepUsd: ms.length ? round2(ms.reduce((a, x) => a + x.cost, 0) / ms.length) : null,
        heavyWaits: heavy.length,
        heavyWaitMedianS: secs(median(heavy)),
        heavyWaitMaxS: secs(heavy.length ? Math.max(...heavy) : null),
        admissionWaits: adm.length,
        admissionWaitMedianS: secs(median(adm)),
        admissionWaitMaxS: secs(adm.length ? Math.max(...adm) : null),
        reviewMedianS: secs(median(review)),
        reviewMaxS: secs(review.length ? Math.max(...review) : null),
      };
    }),
  };
}

/** Stop one idle detached session (the idle reaper's path: it resumes on the next attach). */
export function reapOneIdle(
  registry: Map<string, { isReapable(idleMs: number): boolean; stop(): void }>,
  db: DB,
  idleMs = 60_000,
): string | null {
  for (const [id, s] of registry) {
    if (!s.isReapable(idleMs)) continue; // not mid-turn, no pending dialog, nobody attached
    s.stop();
    registry.delete(id);
    logEvent(db, "session.reap", null, id);
    return id;
  }
  return null;
}

export let governor = new Governor();
/** Tests swap the singleton (fake Sources, injected clock). */
export function _setGovernorForTest(g: Governor): void {
  governor = g;
}

// ---- routes (behind the app-wide device auth hook) ----------------------------------------

export function registerGovernorRoutes(app: FastifyInstance): void {
  app.get("/governor", async () => governor.view());

  app.get("/governor/metrics", async (req, reply) => {
    const raw = (req.query as { days?: string }).days;
    const days = raw === undefined ? 7 : Number(raw);
    if (!Number.isInteger(days) || days < 1 || days > 90) return reply.code(400).send({ error: "days must be an integer from 1 to 90" });
    return governor.metricsView(days);
  });

  app.post("/governor/budget", async (req, reply) => {
    const b = (req.body ?? {}) as { scope?: unknown; usd?: unknown; taskId?: unknown };
    if (b.scope !== "day" && b.scope !== "task") return reply.code(400).send({ error: "scope must be 'day' or 'task'" });
    if (typeof b.usd !== "number") return reply.code(400).send({ error: "usd must be a number" });
    if (b.scope === "task" && typeof b.taskId !== "string") return reply.code(400).send({ error: "taskId required" });
    const dev = (req as { device?: { id: string } }).device?.id ?? null;
    const r = governor.raise({ scope: b.scope, usd: b.usd, taskId: b.taskId as string | undefined }, dev);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    return r;
  });
}
