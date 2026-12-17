// Usage and orphans (proposal 80 G2, security.md #43). Every 30 s, on the governor tick: for each pid
// in the daemon cgroup's cgroup.procs, read /proc/<pid>/stat and, from /proc/<pid>/environ, ONLY
// CLAUDE_CODE_SESSION_ID and CLAUDE_PID. Sums CPU% and RSS per session and per project (approximate:
// shared pages double-count, page cache is not per process). Shows `comm`, never the cmdline.
//
// Orphan: parent not in cgroup.procs, not the daemon's main pid, age >= 1 h, average CPU over the
// last 10 min >= 50% of one core. One Inbox item per pid, resolved when the pid exits.
// Read-only: no kill, no push, nothing from environ is logged or returned beyond the two tags.

import type { DB } from "./db.js";
import { notify, resolve as resolveInbox, type InboxKind } from "./inbox.js";
import type { Sources } from "./system.js";

export const SAMPLE_MS = 30_000;
const HZ = 100; // USER_HZ: /proc/<pid>/stat CPU and start times are in 1/100 s on Linux
const PAGE = 4096; // rss is in pages
const ORPHAN_AGE_S = 3600;
const ORPHAN_WINDOW_MS = 10 * 60_000;
const ORPHAN_CPU_PCT = 50;
// Not in InboxKind yet (inbox.ts is outside this change): feed-only, never pushed.
const ORPHAN_KIND = "orphan_process" as string as InboxKind;
const TAG = /^[0-9A-Za-z-]{8,64}$/;

// ---- pure parsers ---------------------------------------------------------------------------

export type Stat = { comm: string; ppid: number; ticks: number; start: number; rssPages: number };

/** /proc/<pid>/stat -> the fields we use, else null. comm may hold spaces and ')': split after the LAST ')' (as external.ts does). */
export function parseStat(text: string): Stat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const f = text.slice(close + 2).split(" "); // f[0] = field 3 (state)
  const [ppid, utime, stime, start, rss] = [f[1], f[11], f[12], f[19], f[21]].map(Number);
  if (![ppid, utime, stime, start, rss].every(Number.isFinite)) return null;
  return { comm: text.slice(open + 1, close), ppid, ticks: utime + stime, start, rssPages: rss };
}

export type EnvTags = { sessionTag: string | null; claudePid: number | null };

/** The two tags from /proc/<pid>/environ text. Every other variable is skipped unread. */
export function envTags(text: string): EnvTags {
  const out: EnvTags = { sessionTag: null, claudePid: null };
  for (const kv of text.split("\0")) {
    if (kv.startsWith("CLAUDE_CODE_SESSION_ID=")) {
      const v = kv.slice("CLAUDE_CODE_SESSION_ID=".length);
      if (TAG.test(v)) out.sessionTag = v;
    } else if (kv.startsWith("CLAUDE_PID=")) {
      const v = kv.slice("CLAUDE_PID=".length);
      if (/^\d{1,10}$/.test(v)) out.claudePid = Number(v);
    }
  }
  return out;
}

export type Proc = Stat & EnvTags & { pid: number };

/** Every readable pid in the cgroup. A pid whose stat cannot be read (gone, no permission) is skipped; unreadable environ = untagged. */
export function readProcs(src: Sources, cgroupPath: string): Proc[] {
  const get = (p: string): string | null => {
    try {
      return src.read(p);
    } catch {
      return null; // never log: the error is all we would have, and environ must stay unlogged
    }
  };
  const out: Proc[] = [];
  for (const line of (get(`/sys/fs/cgroup${cgroupPath}/cgroup.procs`) ?? "").split("\n")) {
    if (!/^\d{1,10}$/.test(line.trim())) continue;
    const pid = Number(line);
    const text = get(`/proc/${pid}/stat`);
    const st = text === null ? null : parseStat(text);
    if (!st) continue;
    const env = get(`/proc/${pid}/environ`);
    out.push({ pid, ...st, ...(env === null ? { sessionTag: null, claudePid: null } : envTags(env)) });
  }
  return out;
}

// ---- the sampler ----------------------------------------------------------------------------

export type UsageRow = {
  scope: "session" | "project" | "unattributed";
  sessionId: string | null;
  projectId: string | null;
  cpuPct: number | null; // % of one core over the last sample interval; null on the first sample
  rssBytes: number;
  procs: number;
  comms: string[]; // up to 5 process names, largest RSS first
  approximate: true;
};

export type Orphan = { pid: number; comm: string; sessionId: string | null; projectId: string | null; cpuPct: number; rssBytes: number; ageS: number; inboxTargetId: string };

type Seen = { t: number; ticks: number }[];
const r1 = (n: number) => Math.round(n * 10) / 10;

export class UsageSampler {
  private hist = new Map<string, Seen>(); // "pid:start" -> samples, oldest first, ~10 min deep
  private last: { usage: UsageRow[]; orphans: Orphan[] } = { usage: [], orphans: [] };

  constructor(private readonly src: Sources, private readonly daemonPid: number) {}

  view(): { usage: UsageRow[]; orphans: Orphan[] } {
    return this.last;
  }

  sample(db: DB, cgroupPath: string, nowMs: number): void {
    const procs = readProcs(this.src, cgroupPath);
    const uptimeS = Number((safe(() => this.src.read("/proc/uptime")) ?? "").split(" ")[0]);
    const pids = new Set(procs.map((p) => p.pid));
    const live = new Set<string>();
    const sessionOf = db.prepare("SELECT id, project_id FROM sessions WHERE claude_session_id = ?");
    const tagCache = new Map<string, { id: string; project_id: string } | undefined>();
    // The CLI itself carries no tag (it sets it for its children): a tagged child's CLAUDE_PID names it.
    const tagOfClaude = new Map<number, string>();
    for (const p of procs) if (p.sessionTag && p.claudePid !== null) tagOfClaude.set(p.claudePid, p.sessionTag);
    const attribution = (p: Proc) => {
      const tag = p.sessionTag ?? tagOfClaude.get(p.pid) ?? (p.claudePid !== null ? tagOfClaude.get(p.claudePid) : undefined);
      if (!tag) return undefined;
      if (!tagCache.has(tag)) tagCache.set(tag, sessionOf.get(tag) as { id: string; project_id: string } | undefined);
      return tagCache.get(tag);
    };

    const groups = new Map<string, UsageRow & { rss: [number, string][] }>();
    const add = (key: string, base: Pick<UsageRow, "scope" | "sessionId" | "projectId">, p: Proc, cpu: number | null) => {
      const g = groups.get(key) ?? { ...base, cpuPct: null, rssBytes: 0, procs: 0, comms: [], approximate: true as const, rss: [] };
      groups.set(key, g);
      if (cpu !== null) g.cpuPct = (g.cpuPct ?? 0) + cpu;
      g.rssBytes += p.rssPages * PAGE;
      g.procs++;
      g.rss.push([p.rssPages, p.comm]);
    };
    const orphans: Orphan[] = [];

    for (const p of procs) {
      const key = `${p.pid}:${p.start}`;
      live.add(key);
      const h = this.hist.get(key) ?? [];
      this.hist.set(key, h);
      const prev = h[h.length - 1];
      h.push({ t: nowMs, ticks: p.ticks });
      while (h.length > 2 && nowMs - h[1].t >= ORPHAN_WINDOW_MS) h.shift(); // keep one sample at/behind the window edge
      const cpu = prev && nowMs > prev.t ? (p.ticks - prev.ticks) / ((nowMs - prev.t) / 1000) : null; // ticks/s at HZ=100 = % of one core

      const s = attribution(p);
      if (s) {
        add(`s:${s.id}`, { scope: "session", sessionId: s.id, projectId: s.project_id }, p, cpu);
        add(`p:${s.project_id}`, { scope: "project", sessionId: null, projectId: s.project_id }, p, cpu);
      } else add("u", { scope: "unattributed", sessionId: null, projectId: null }, p, cpu);

      // Orphan rule: all four must hold.
      const ageS = Number.isFinite(uptimeS) ? uptimeS - p.start / HZ : NaN;
      const base = h[0];
      if (pids.has(p.ppid) || p.pid === this.daemonPid || !(ageS >= ORPHAN_AGE_S) || nowMs - base.t < ORPHAN_WINDOW_MS) continue;
      const avg = (p.ticks - base.ticks) / ((nowMs - base.t) / 1000);
      if (avg < ORPHAN_CPU_PCT) continue;
      const targetId = `orphan:${key}`;
      orphans.push({ pid: p.pid, comm: p.comm, sessionId: s?.id ?? null, projectId: s?.project_id ?? null, cpuPct: r1(avg), rssBytes: p.rssPages * PAGE, ageS: Math.round(ageS), inboxTargetId: targetId });
      // Once per pid: an item the owner dismissed stays dismissed (pid:start does not repeat within a boot).
      const seen = db.prepare("SELECT 1 FROM inbox WHERE target_kind = 'system' AND target_id = ? AND kind = ?").get(targetId, ORPHAN_KIND);
      if (!seen) notify(db, { kind: ORPHAN_KIND, projectId: s?.project_id ?? null, target: { kind: "system", id: targetId }, ...(s ? { sessionId: s.id } : {}), push: false });
    }

    for (const k of this.hist.keys()) if (!live.has(k)) this.hist.delete(k);
    // Resolve on exit, including items left open by an earlier daemon run.
    const open = db.prepare("SELECT target_id FROM inbox WHERE target_kind = 'system' AND kind = ? AND done_at IS NULL").all(ORPHAN_KIND) as { target_id: string }[];
    for (const r of open) if (!live.has(r.target_id.slice("orphan:".length))) resolveInbox(db, { targetKind: "system", targetId: r.target_id, kind: ORPHAN_KIND });

    this.last = {
      usage: [...groups.values()].map(({ rss, ...g }) => ({
        ...g,
        cpuPct: g.cpuPct === null ? null : r1(g.cpuPct),
        comms: [...new Set(rss.sort((a, b) => b[0] - a[0]).map(([, c]) => c))].slice(0, 5),
      })),
      orphans,
    };
  }
}

const safe = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch {
    return null;
  }
};
