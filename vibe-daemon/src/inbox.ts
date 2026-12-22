// Inbox (ADR 0033, protocols/inbox.md): the daemon's list of things that need the
// owner. EVERY notification goes through notify(): it writes or stacks an inbox
// row, tells the connected /events sockets, then (push kinds only, and only when no
// client reports focus) sends the content-free FCM push (push.ts, ADR 0013).
//
// Rows and frames carry ids, kinds, counts and timestamps, never message text; the
// client builds display text from the target's own REST data.
//
// Rule for the ticket kinds (tickets.ts): an action the owner took themselves (in the
// app, or from their own Discord ID) writes a row at most and never pushes: a push kind
// gets its row with `push: false`, a feed kind gets no row.

import { randomBytes } from "node:crypto";
import type { DB } from "./db.js";
import { notifyDevices } from "./push.js";

export type InboxKind =
  | "permission"
  | "question"
  | "done"
  | "task_review"
  | "merge_ready"
  | "merge_bounced"
  | "cli_permission"
  | "cli_question"
  | "cli_waiting"
  | "system_alert"
  | "usage_reset"
  | "limit_paused"
  | "limit_continued"
  | "limit_gave_up"
  | "ticket_awaiting_approval"
  | "ticket_still_broken"
  | "ticket_urgent"
  | "ticket_reply"
  | "ticket_confirmed"
  | "ticket_auto_closed"
  | "budget_paused"
  | "headroom_wait"
  | "run_stalled"
  | "verify_failed"
  | "orphan_process";

export type TargetKind = "session" | "ticket" | "task" | "merge" | "system" | "run";

// Push kinds (also shown in the feed). Everything else in InboxKind is feed-only.
export const PUSH_KINDS: ReadonlySet<InboxKind> = new Set<InboxKind>([
  "permission",
  "question",
  "cli_permission",
  "cli_question",
  "ticket_awaiting_approval",
  "ticket_still_broken",
  "ticket_urgent",
  "merge_ready",
  "merge_bounced",
  "limit_paused",
  "limit_gave_up",
  "system_alert",
  "budget_paused",
  "verify_failed",
]);

// A permission request is denied after 120 s, so a later delivery is noise.
const SHORT_TTL_KINDS: ReadonlySet<InboxKind> = new Set<InboxKind>(["permission", "cli_permission"]);
const SHORT_TTL_MS = 120_000;
const LONG_TTL_MS = 3_600_000;

// Inbox sections (proposal 79 U1b), computed from the kind: needs_you = blocking,
// review = finished work to look at (`done` included), fyi = everything else.
export type Section = "needs_you" | "review" | "fyi";
const REVIEW_KINDS: ReadonlySet<InboxKind> = new Set<InboxKind>(["task_review", "done"]);
const FYI_KINDS: ReadonlySet<InboxKind> = new Set<InboxKind>([
  "ticket_reply",
  "ticket_confirmed",
  "ticket_auto_closed",
  "usage_reset",
  "headroom_wait",
  "limit_continued", // auto-continued: nothing to do
  "orphan_process",
]);
export const sectionOf = (kind: InboxKind): Section => (REVIEW_KINDS.has(kind) ? "review" : FYI_KINDS.has(kind) ? "fyi" : "needs_you");

export type InboxItem = {
  id: string;
  kind: InboxKind;
  section: Section;
  projectId: string | null;
  targetKind: TargetKind;
  targetId: string;
  count: number;
  createdAt: string;
  updatedAt: string;
  readAt: string | null;
  doneAt: string | null;
  snoozedUntil: string | null;
};

export type InboxRow = {
  id: string;
  kind: InboxKind;
  project_id: string | null;
  target_kind: TargetKind;
  target_id: string;
  count: number;
  created_at: string;
  updated_at: string;
  read_at: string | null;
  done_at: string | null;
  snoozed_until: string | null;
};

export const toItem = (r: InboxRow): InboxItem => ({
  id: r.id,
  kind: r.kind,
  section: sectionOf(r.kind),
  projectId: r.project_id,
  targetKind: r.target_kind,
  targetId: r.target_id,
  count: r.count,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  readAt: r.read_at,
  doneAt: r.done_at,
  snoozedUntil: r.snoozed_until,
});

export const getRow = (db: DB, id: string): InboxRow | undefined =>
  db.prepare("SELECT * FROM inbox WHERE id = ?").get(id) as InboxRow | undefined;

// ---- /events clients + focus (protocols/inbox.md "Focus and suppression") ---------------

// Anything with send(): a ws WebSocket in production, a stub in tests.
export type EventsClient = { send(data: string): void };

// Per DB (not module-global) so two apps in one process never share clients.
const hubs = new WeakMap<DB, Map<EventsClient, boolean>>();
const hubOf = (db: DB) => {
  let h = hubs.get(db);
  if (!h) hubs.set(db, (h = new Map()));
  return h;
};

// Returns the detach function: a closed socket counts as unfocused.
export function addEventsClient(db: DB, client: EventsClient): () => void {
  const hub = hubOf(db);
  hub.set(client, false); // no focus frame yet
  return () => void hub.delete(client);
}

export function setFocus(db: DB, client: EventsClient, focused: boolean): void {
  const hub = hubOf(db);
  if (hub.has(client)) hub.set(client, focused);
}

const anyFocused = (db: DB): boolean => [...hubOf(db).values()].some(Boolean);

export type InboxFrame = { t: "inbox.upsert"; item: InboxItem } | { t: "inbox.remove"; id: string };

export function broadcast(db: DB, frame: InboxFrame): void {
  const text = JSON.stringify(frame);
  for (const c of hubOf(db).keys()) {
    try {
      c.send(text);
    } catch {
      /* a dead socket is cleaned up by its own close handler */
    }
  }
}

// ---- notify / resolve ------------------------------------------------------------------

export type PushSender = (db: DB, data: Record<string, string>, ttlMs: number) => void;

export type NotifyInput = {
  kind: InboxKind;
  projectId: string | null;
  target: { kind: TargetKind; id: string };
  // The author/owning session when the target is not itself a session (merge, task):
  // old app builds read `sessionId` from the push for one release (ADR 0033).
  sessionId?: string;
  // false = write the row but send no push (the owner's own action; protocols/inbox.md). Default true.
  push?: boolean;
  // true = push even while a client reports focus (device-alert.ts only). Default false.
  evenIfFocused?: boolean;
};

const nowIso = () => new Date().toISOString();

// Never throws: a notification problem must not reach the session that caused it.
export function notify(db: DB, input: NotifyInput, send: PushSender = notifyDevices): InboxItem | null {
  try {
    const { kind, projectId, target } = input;
    const now = nowIso();
    const existing = db
      .prepare("SELECT id FROM inbox WHERE target_kind = ? AND target_id = ? AND kind = ? AND done_at IS NULL")
      .get(target.kind, target.id, kind) as { id: string } | undefined;
    let id: string;
    if (existing) {
      id = existing.id;
      // Stack: unread and un-snoozed again.
      db.prepare("UPDATE inbox SET count = count + 1, updated_at = ?, read_at = NULL, snoozed_until = NULL WHERE id = ?").run(now, id);
    } else {
      id = `ib_${randomBytes(8).toString("hex")}`;
      db.prepare(
        "INSERT INTO inbox (id, kind, project_id, target_kind, target_id, count, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?)",
      ).run(id, kind, projectId, target.kind, target.id, now, now);
    }
    const item = toItem(getRow(db, id)!);
    broadcast(db, { t: "inbox.upsert", item });

    if (PUSH_KINDS.has(kind) && input.push !== false && (input.evenIfFocused || !anyFocused(db))) {
      // Content-free: ids and kinds only (ADR 0013). sessionId is the one-release compat field.
      const data: Record<string, string> = { type: kind, inboxId: id, target: target.kind, targetId: target.id };
      const sid = target.kind === "session" ? target.id : input.sessionId;
      if (sid) data.sessionId = sid;
      send(db, data, SHORT_TTL_KINDS.has(kind) ? SHORT_TTL_MS : LONG_TTL_MS);
    }
    return item;
  } catch (e) {
    console.error("[vibe-daemon] notify failed:", (e as Error)?.message ?? e);
    return null;
  }
}

// Session-target convenience for the engines: the project comes from the session row.
export function notifySession(db: DB, kind: InboxKind, sessionId: string, send?: PushSender): InboxItem | null {
  let projectId: string | null = null;
  try {
    projectId = (db.prepare("SELECT project_id FROM sessions WHERE id = ?").get(sessionId) as { project_id: string | null } | undefined)?.project_id ?? null;
  } catch {
    /* unresolvable: a project-less row still notifies */
  }
  return notify(db, { kind, projectId, target: { kind: "session", id: sessionId } }, send);
}

// The seam system.ts / usage.ts expose so tests can observe what they notify.
export type SystemNotify = (db: DB, kind: InboxKind, targetId: string) => void;

// Box-level rows (system alerts, plan usage): no project, a stable targetId per source.
export function notifySystem(db: DB, kind: InboxKind, targetId: string, send?: PushSender): InboxItem | null {
  return notify(db, { kind, projectId: null, target: { kind: "system", id: targetId } }, send);
}

// Target resolved (answered, cancelled, timed out, approved, rejected): open rows go done
// and clients drop them. Never throws.
export function resolve(db: DB, q: { targetKind: TargetKind; targetId: string; kind?: InboxKind }): void {
  try {
    const rows = db
      .prepare("SELECT id FROM inbox WHERE target_kind = ? AND target_id = ? AND done_at IS NULL AND (? IS NULL OR kind = ?)")
      .all(q.targetKind, q.targetId, q.kind ?? null, q.kind ?? null) as { id: string }[];
    const now = nowIso();
    for (const { id } of rows) {
      db.prepare("UPDATE inbox SET done_at = ? WHERE id = ?").run(now, id);
      broadcast(db, { t: "inbox.remove", id });
    }
  } catch (e) {
    console.error("[vibe-daemon] inbox resolve failed:", (e as Error)?.message ?? e);
  }
}

// Startup: no permission gate or dialog survives a daemon restart, so those rows are stale.
// cli_* rows are left alone: a CLI session outside the daemon can outlive it.
export function resolveStaleOnStartup(db: DB): number {
  const rows = db
    .prepare("SELECT id FROM inbox WHERE done_at IS NULL AND target_kind = 'session' AND kind IN ('permission','question')")
    .all() as { id: string }[];
  const now = nowIso();
  for (const { id } of rows) db.prepare("UPDATE inbox SET done_at = ? WHERE id = ?").run(now, id);
  return rows.length;
}

// ---- maintenance -----------------------------------------------------------------------

const PURGE_AFTER_MS = 30 * 86_400_000;

// Snoozed rows whose time passed return as unread (no push); rows done > 30 days ago go.
export function inboxMaintenance(db: DB, now = new Date()): { woken: number; purged: number } {
  const iso = now.toISOString();
  const due = db
    .prepare("SELECT id FROM inbox WHERE done_at IS NULL AND snoozed_until IS NOT NULL AND snoozed_until <= ?")
    .all(iso) as { id: string }[];
  for (const { id } of due) {
    db.prepare("UPDATE inbox SET snoozed_until = NULL, read_at = NULL, updated_at = ? WHERE id = ?").run(iso, id);
    broadcast(db, { t: "inbox.upsert", item: toItem(getRow(db, id)!) });
  }
  const purged = db
    .prepare("DELETE FROM inbox WHERE done_at IS NOT NULL AND done_at < ?")
    .run(new Date(now.getTime() - PURGE_AFTER_MS).toISOString()).changes;
  return { woken: due.length, purged };
}

export function startInboxMaintenance(db: DB, intervalMs = 60_000): () => void {
  const tick = () => {
    try {
      inboxMaintenance(db);
    } catch (e) {
      console.error("[vibe-daemon] inbox maintenance failed:", (e as Error)?.message ?? e);
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
