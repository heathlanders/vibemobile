// Resource governor (proposal 78, step O1). Keeps automatic work inside what the box can carry:
// admission control from whole-box /proc readings, a FIFO wait queue, a heavy-job semaphore,
// the plan's own usage limits (5-hour and weekly windows), and a per-task spend budget that pauses, never kills.
//
// Gates AUTOMATIC starts only (schedules, continue-after-limit, task dispatch, O2 workers).
// A start the owner makes themselves is never blocked; it gets a warning when headroom is low.
// Missing readings (non-Linux, no PSI, no cgroup v2) are ignored: a signal we cannot read
// never blocks. Queue and held input live in memory only; durable resume is O9.
//
// Inactive until start() (production) so tests and tools that import other modules are
// never gated by the box they run on. Likewise the env (VIBE_GOV_*, VIBE_BUDGET_*) is read only
// by start() or when passed in: tests never see the box's own settings.
//
// Memory signal (proposal 80 G1): the daemon cgroup gates on pinned memory (anon + shmem + kernel
// from memory.stat), not memory.current, which page cache fills to memory.high by design.

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { notify, resolve as resolveInbox } from "./inbox.js";
import { realSources, type Sources } from "./system.js";
import { readEnvironHead, SAMPLE_MS, UsageSampler } from "./governor-usage.js";
import { cachedUsage, type Usage } from "./usage.js";
import { workerDbView } from "./worker-db.js";
import { DRAIN_REASON, isDraining } from "./drain-flag.js";

const GIB = 1024 ** 3;
const PINNED_PCT = 80; // daemon cgroup anon + shmem + kernel vs memory.high
export const TICK_MS = 10_000;
export const PRESSURE_REAP_MS = 60_000; // no headroom this long -> reap idle sessions
export const WAIT_NOTE_MS = 5 * 60_000; // a queued item waits this long -> headroom_wait inbox row
// Automatic starts refused while draining. task_dispatch is a phone action (the owner), so it is not here.
const DRAIN_REFUSED = new Set(["run_step", "schedule", "continue"]);
const CACHE_MS = 2_000;
const WARN_EVERY_MS = 60_000;

// ---- thresholds (per box, env) ---------------------------------------------------------

export type Thresholds = {
  minAvailGb: number;
  maxSwapPct: number;
  swapMinAvailGb: number;
  maxMemPsi: number;
  heavySlots: number;
  taskUsd: number;
  maxPlanPct: number;
};

export function thresholds(env: NodeJS.ProcessEnv = process.env): Thresholds {
  const num = (k: string, d: number, min = 0) => {
    const v = env[k] === undefined || env[k] === "" ? NaN : Number(env[k]);
    return Number.isFinite(v) && v >= min ? v : d;
  };
  return {
    minAvailGb: num("VIBE_GOV_MIN_AVAIL_GB", 4),
    maxSwapPct: num("VIBE_GOV_MAX_SWAP_PCT", 90),
    swapMinAvailGb: num("VIBE_GOV_SWAP_MIN_AVAIL_GB", 8),
    maxMemPsi: num("VIBE_GOV_MAX_MEM_PSI", 20),
    heavySlots: Math.floor(num("VIBE_GOV_HEAVY_SLOTS", 2, 1)),
    taskUsd: num("VIBE_BUDGET_TASK_USD", 5),
    maxPlanPct: num("VIBE_GOV_MAX_PLAN_PCT", 90),
  };
}

// ---- readings (pure parsers + one reader over injectable Sources) -----------------------

export type Readings = {
  memTotal: number | null; // bytes
  memAvailable: number | null;
  swapUsedPct: number | null; // null when there is no swap
  swapIn: number | null; // /proc/vmstat pswpin, a running total
  swapInPerS: number | null; // pages swapped in per second since the previous reading (the Governor fills it); shown, never gates
  memPsi: number | null; // /proc/pressure/memory "some avg10"
  cpuPsi: number | null; // /proc/pressure/cpu "some avg10"
  cgroup: {
    current: number; // memory.current, includes page cache: display only
    high: number | null; // memory.high; null = "max"
    pinned: number | null; // memory.stat anon + shmem + kernel: what reclaim cannot drop without swap
    psi: number | null; // the cgroup's own memory.pressure "some avg10"
    swapMax: number | "max" | null; // memory.swap.max
  } | null; // the daemon's own cgroup (v2)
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

// "key value" lines (/proc/vmstat, memory.stat) -> the value, else null.
const field = (text: string, k: string): number | null => {
  const m = new RegExp(`^${k}\\s+(\\d+)`, "m").exec(text);
  return m ? Number(m[1]) : null;
};

/** pswpin from /proc/vmstat text, else null. */
export const swapIn = (text: string | null): number | null => (text ? field(text, "pswpin") : null);

/** anon + shmem + kernel from a cgroup v2 memory.stat, else null (any of the three missing). */
export function pinnedBytes(text: string | null): number | null {
  if (!text) return null;
  const [a, s, k] = ["anon", "shmem", "kernel"].map((key) => field(text, key));
  return a === null || s === null || k === null ? null : a + s + k;
}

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
    const cg = (f: string) => get(`/sys/fs/cgroup${path}/${f}`);
    const cur = Number((cg("memory.current") ?? "").trim());
    const high = Number((cg("memory.high") ?? "").trim()); // "max" -> NaN -> no limit
    const swapMaxText = cg("memory.swap.max")?.trim();
    const swapMax = swapMaxText === "max" ? "max" : swapMaxText && Number.isFinite(Number(swapMaxText)) ? Number(swapMaxText) : null;
    const pressure = cg("memory.pressure");
    if (Number.isFinite(cur) && cur > 0) {
      cgroup = {
        current: cur,
        high: Number.isFinite(high) && high > 0 ? high : null,
        pinned: pinnedBytes(cg("memory.stat")),
        psi: pressure === null ? null : parsePsi(pressure),
        swapMax,
      };
    }
  }
  return {
    memTotal: mem ? kb(mem, "MemTotal") : null,
    memAvailable: mem ? kb(mem, "MemAvailable") : null,
    swapUsedPct: swapTotal && swapFree !== null ? Math.round(((swapTotal - swapFree) / swapTotal) * 1000) / 10 : null,
    swapIn: swapIn(get("/proc/vmstat")),
    swapInPerS: null,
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
  // Swap is a backstop with earlyoom's both-conditions rule: full swap alone is cold pages from idle
  // services (they stay until touched), so it counts only while available memory is also low.
  if (r.swapUsedPct !== null && r.swapUsedPct >= t.maxSwapPct && r.memAvailable !== null && r.memAvailable < t.swapMinAvailGb * GIB) {
    out.push(`swap ${r.swapUsedPct}% used (limit ${t.maxSwapPct}%) with available memory ${(r.memAvailable / GIB).toFixed(1)} GB under ${t.swapMinAvailGb} GB`);
  }
  if (r.memPsi !== null && r.memPsi >= t.maxMemPsi) out.push(`memory pressure ${r.memPsi} (limit ${t.maxMemPsi})`);
  const cg = r.cgroup;
  if (cg?.psi != null && cg.psi >= t.maxMemPsi) out.push(`daemon memory pressure ${cg.psi} (limit ${t.maxMemPsi})`);
  if (cg?.high && cg.pinned !== null && cg.pinned >= (cg.high * PINNED_PCT) / 100) {
    out.push(`daemon pinned memory ${(cg.pinned / GIB).toFixed(1)} GB (anon+shmem+kernel) at ${Math.round((cg.pinned / cg.high) * 100)}% of its limit (limit ${PINNED_PCT}%)`);
  }
  return out;
}

// ---- budgets ------------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, "0");

// ---- the plan's own limits (Max subscription) ------------------------------------------------

export type PlanWindow = { pct: number; resetsAt: string | null };
export type PlanState = { fiveHour: PlanWindow | null; weekly: PlanWindow | null };

/** The cached meter (usage.ts): the 5-hour session and the all-models weekly window. A window whose reset time has passed is stale, so it reads as unknown. */
export function planState(u: Usage | null, nowMs: number): PlanState {
  const live = (l: { pct: number; resetsAt: string | null } | null | undefined): PlanWindow | null => {
    if (!l || !Number.isFinite(l.pct)) return null;
    if (l.resetsAt && Date.parse(l.resetsAt) <= nowMs) return null;
    return { pct: l.pct, resetsAt: l.resetsAt };
  };
  return { fiveHour: live(u?.session), weekly: live(u?.weekly.find((l) => l.label === "All models")) };
}

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const utcHm = (d: Date) => `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;

/** Which plan window says "no room". Unknown usage never blocks. */
export function planReasons(p: PlanState, t: Thresholds): string[] {
  const out: string[] = [];
  const one = (w: PlanWindow | null, name: string, weekly: boolean) => {
    if (!w || w.pct < t.maxPlanPct) return;
    const d = w.resetsAt ? new Date(w.resetsAt) : null;
    const at = d && Number.isFinite(d.getTime()) ? ` (resets ${weekly ? DOW[d.getUTCDay()] + " " : ""}${utcHm(d)})` : "";
    out.push(`plan ${name} window ${Math.round(w.pct)}%${at}`);
  };
  one(p.fiveHour, "5-hour", false);
  one(p.weekly, "weekly", true);
  return out;
}


/** The box's local calendar day, "YYYY-MM-DD". */
export const localDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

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

export type GovernorOpts = { src?: Sources; now?: () => number; env?: NodeJS.ProcessEnv; usage?: () => Usage | null; pid?: number; ppid?: number };

export class Governor {
  th: Thresholds; // from opts.env, else defaults until start() reads process.env
  private readonly src: Sources;
  private readonly now: () => number;
  private readonly usage: () => Usage | null;
  private db: DB | null = null;
  private reap: Reap | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cached: { at: number; r: Readings } | null = null;
  private readonly envGiven: boolean;
  private swapPrev: { at: number; pages: number } | null = null;
  private swapRate: number | null = null;
  private queue: Queued[] = [];
  private heavyUsed = 0;
  private heavyWaiters: { go: () => void; onAbort: () => void }[] = [];
  private pressureSince: number | null = null;
  private waitNoted = false;
  private lastWarn = -Infinity;
  private held = new Map<string, (() => void)[]>(); // sessionId -> input to replay after a raise
  private readonly sampler: UsageSampler;
  private lastSample = -Infinity;

  constructor(o: GovernorOpts = {}) {
    this.src = o.src ?? realSources;
    this.now = o.now ?? Date.now;
    this.usage = o.usage ?? cachedUsage;
    this.envGiven = o.env !== undefined;
    this.th = thresholds(o.env ?? {});
    // process.ppid: under systemd the unit's main pid is the tsx wrapper, whose parent is outside the cgroup.
    this.sampler = new UsageSampler(this.src, [o.pid ?? process.pid, o.ppid ?? process.ppid], this.src === realSources ? readEnvironHead : undefined);
  }

  get enabled(): boolean {
    return this.db !== null;
  }

  /** Turn gating on (production, tests). `reap` frees one idle session under sustained pressure. */
  enable(db: DB, reap: Reap | null = null): void {
    this.db = db;
    this.reap = reap;
    // The old day-budget item can no longer be cleared by a raise (the day cap is gone): close it.
    try {
      resolveInbox(db, { targetKind: "system", targetId: "budget-day", kind: "budget_paused" });
    } catch (e) {
      console.error("[governor] closing the old day-budget item failed", (e as Error)?.message ?? e);
    }
  }

  /** Enable and run the 10 s tick. Returns stop(). */
  start(db: DB, reap: Reap | null = null, tickMs = TICK_MS): () => void {
    if (!this.envGiven) this.th = thresholds(process.env);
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
    if (!this.cached || t - this.cached.at >= CACHE_MS) {
      const r = readReadings(this.src);
      this.cached = { at: t, r: { ...r, swapInPerS: this.swapRateAt(t, r.swapIn) } };
    }
    return this.cached.r;
  }

  /** Pages/s swapped in between this reading and the last one; null until there are two samples. */
  private swapRateAt(t: number, pages: number | null): number | null {
    if (pages === null) {
      this.swapPrev = null;
      return (this.swapRate = null);
    }
    const p = this.swapPrev;
    this.swapPrev = { at: t, pages };
    if (!p) return (this.swapRate = null);
    if (pages < p.pages) return (this.swapRate = null); // counter reset
    if (t <= p.at) return this.swapRate;
    return (this.swapRate = (pages - p.pages) / ((t - p.at) / 1000));
  }

  /** The plan's 5-hour and weekly usage, from the cached meter (no network). */
  plan(): PlanState & { reasons: string[] } {
    const p = planState(this.usage(), this.now());
    return { ...p, reasons: planReasons(p, this.th) };
  }

  /** Box headroom, plus the plan's limits. Pure read: no side effects. */
  headroom(): { ok: boolean; reasons: string[]; memoryOk: boolean } {
    const reasons = memoryReasons(this.readings(), this.th);
    const memoryOk = reasons.length === 0;
    reasons.push(...this.plan().reasons);
    return { ok: reasons.length === 0, reasons, memoryOk };
  }

  private gate(): Admit {
    if (!this.enabled) return { ok: true };
    const h = this.headroom();
    return h.ok ? { ok: true } : { ok: false, reason: h.reasons.join("; ") };
  }

  /** Can an automatic start begin now? Refuses while others wait, so the queue stays FIFO. */
  admit(kind: string, _meta: { id?: string } = {}): Admit {
    if (isDraining() && DRAIN_REFUSED.has(kind)) return { ok: false, reason: DRAIN_REASON }; // proposal 82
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
      // 3. Usage and orphans (proposal 80 G2), every 30 s.
      if (this.now() - this.lastSample >= SAMPLE_MS) {
        this.lastSample = this.now();
        this.sampleUsage();
      }
    } catch (e) {
      console.error("[governor] tick failed", (e as Error)?.message ?? e);
    }
  }

  /** One usage sample of the daemon cgroup's processes (governor-usage.ts). */
  sampleUsage(): void {
    if (!this.db) return;
    let path: string | null = null;
    try {
      path = parseCgroupPath(this.src.read("/proc/self/cgroup"));
    } catch {
      return;
    }
    if (path && !path.includes("..")) this.sampler.sample(this.db, path, this.now());
  }

  // ---- budgets ----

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

  /** Would holdTurn store an automatic turn for this session now? (No side effects; drain skips such sessions.) */
  wouldHold(sessionId: string): boolean {
    const t = this.taskOf(sessionId);
    return !!t && t.spent >= t.cap;
  }

  hasHeld(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  /** A paired device raises a cap. Returns the new state, or an error for the route. */
  raise(
    q: { usd: number; taskId?: string },
    deviceId: string | null,
  ): { ok: true; scope: string; capUsd: number; spentUsd: number; paused: boolean } | { ok: false; status: number; error: string } {
    const db = this.db;
    if (!db) return { ok: false, status: 503, error: "the governor is not running" };
    if (!Number.isFinite(q.usd) || q.usd <= 0 || q.usd > 100_000) return { ok: false, status: 400, error: "usd must be a positive number" };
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
    const p = this.plan();
    const db = this.db;
    const tasks = db ? (db.prepare(TASK_SPEND_SQL).all(this.th.taskUsd) as TaskSpend[]) : [];
    return {
      enabled: this.enabled,
      readings: {
        ...r,
        cgroupPct: r.cgroup?.high ? Math.round((r.cgroup.current / r.cgroup.high) * 100) : null, // memory.current: display only
        pinnedPct: r.cgroup?.high && r.cgroup.pinned !== null ? Math.round((r.cgroup.pinned / r.cgroup.high) * 100) : null,
      },
      thresholds: { ...this.th, pinnedPct: PINNED_PCT },
      headroom: { ok: h.ok, reasons: h.reasons },
      plan: {
        fiveHourPct: p.fiveHour?.pct ?? null,
        fiveHourResetsAt: p.fiveHour?.resetsAt ?? null,
        weeklyPct: p.weekly?.pct ?? null,
        weeklyResetsAt: p.weekly?.resetsAt ?? null,
        maxPct: this.th.maxPlanPct,
        paused: p.reasons.length > 0,
        reasons: p.reasons,
      },
      heavy: { used: this.heavyUsed, total: this.th.heavySlots, waiting: this.heavyWaiters.length },
      queue: this.queue.map((q) => ({ kind: q.kind, since: new Date(q.since).toISOString() })),
      workerDbs: db ? workerDbView(db) : { ready: 0, failed: [] },
      ...this.sampler.view(), // usage[] + orphans[] (G2), approximate
      spend: {
        day: null, // the dollar day budget is gone (the plan's own limits gate instead); kept null for the released app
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
    if (b.scope === "day") return reply.code(400).send({ error: "the day budget was replaced by the plan's own limits; only scope 'task' can be raised" });
    if (b.scope !== "task") return reply.code(400).send({ error: "scope must be 'task'" });
    if (typeof b.usd !== "number") return reply.code(400).send({ error: "usd must be a number" });
    if (typeof b.taskId !== "string") return reply.code(400).send({ error: "taskId required" });
    const dev = (req as { device?: { id: string } }).device?.id ?? null;
    const r = governor.raise({ usd: b.usd, taskId: b.taskId as string | undefined }, dev);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    return r;
  });
}
