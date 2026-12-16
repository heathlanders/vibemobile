// A database per worker (proposal 78, step O1b). On a worktree session's creation the daemon clones the
// project's template database on the shared Postgres (CREATE DATABASE ... TEMPLATE ...) and points the
// worker's DATABASE_URL-style vars at the clone; the clone is dropped when the session goes.
//
// Guards (security.md #39): the setting holds env var NAMES only (worker-env.ts), the admin URL is read
// from the daemon's own environment, identifiers are matched against a strict pattern before they are
// quoted into SQL, and the daemon may only DROP a database whose name starts with `vibe_w_` AND that is
// recorded in its own `worker_dbs` table as created by it. It never lists or drops by name pattern.
// A clone that fails never blocks the session: it starts without the DB vars, and the failure is audited
// and shown on GET /governor.

import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { DB_NAME_RE, WORKER_DB_PREFIX, getWorkerDb } from "./worker-env.js";

/** The slice of a `pg` client we use; tests inject a fake. */
export type PgClient = { query(sql: string): Promise<unknown>; end(): Promise<void> };
export type PgConnect = (url: string) => Promise<PgClient>;

export const CLONE_TIMEOUT_MS = 30_000;

export const realPgConnect: PgConnect = async (url) => {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5_000, statement_timeout: CLONE_TIMEOUT_MS });
  await c.connect();
  return c as unknown as PgClient;
};

export type CloneDeps = { connect?: PgConnect; env?: NodeJS.ProcessEnv; now?: () => number };

// Tests (and the routes, which take no deps) swap the connector here instead of reaching a real server.
let connector: PgConnect = realPgConnect;
export function _setPgConnectForTest(c: PgConnect | null): void {
  connector = c ?? realPgConnect;
}

/** `s_a1b2c3d4e5f6` -> `vibe_w_a1b2c3d4e5f6`; null if the id would not make a safe identifier. */
export function cloneName(sessionId: string): string | null {
  const name = WORKER_DB_PREFIX + sessionId.replace(/^s_/, "").toLowerCase();
  return DB_NAME_RE.test(name) && name.length <= 63 ? name : null;
}

const quote = (ident: string): string => {
  if (!DB_NAME_RE.test(ident)) throw new Error("unsafe identifier"); // never reached with validated input
  return `"${ident}"`;
};

// Error text for the audit log and GET /governor: no URLs (they can carry credentials), bounded length.
const safeError = (e: unknown): string =>
  String((e as Error)?.message ?? e)
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\s+/g, " ")
    .slice(0, 200);

export type CloneResult = { ok: true; name: string; ms: number } | { ok: false; error: string };

/**
 * Clone the project's template for a new worktree session. Never throws. Returns ok:false without any
 * audit noise when the project has no worker_db setting (the common case).
 */
export async function createClone(db: DB, sessionId: string, projectId: string, deps: CloneDeps = {}): Promise<CloneResult | null> {
  const cfg = getWorkerDb(db, projectId);
  if (!cfg) return null;
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const name = cloneName(sessionId);
  // state 'failed': the CREATE may have succeeded (timeout, connection lost), so the row stays droppable.
  // state 'refused': it did not run or the server said no (e.g. 42P04, the name already exists), so the
  // database is not ours: the row is never dropped, only shown.
  const fail = (error: string, state: "failed" | "refused", recorded: boolean): CloneResult => {
    if (recorded) db.prepare("UPDATE worker_dbs SET state = ?, error = ? WHERE session_id = ?").run(state, error, sessionId);
    else {
      db.prepare("INSERT OR REPLACE INTO worker_dbs (session_id, project_id, name, state, error, created_at) VALUES (?,?,?,?,?,?)").run(
        sessionId, projectId, name ?? `${WORKER_DB_PREFIX}invalid_${Date.now().toString(36)}`, state, error, new Date().toISOString(),
      );
    }
    logEvent(db, "worker_db.clone_failed", null, `${sessionId}:${error}`);
    return { ok: false, error };
  };
  if (!name) return fail("session id does not make a safe database name", "refused", false);
  const adminUrl = env[cfg.admin_url_env];
  if (!adminUrl) return fail(`${cfg.admin_url_env} is not set in the daemon environment`, "refused", false);
  // Recorded BEFORE the statement runs: a crash in between leaves a row the startup sweep can clean up.
  db.prepare("INSERT OR REPLACE INTO worker_dbs (session_id, project_id, name, state, created_at) VALUES (?,?,?,?,?)").run(
    sessionId, projectId, name, "creating", new Date().toISOString(),
  );
  const t0 = now();
  let client: PgClient | null = null;
  let sent = false;
  try {
    client = await (deps.connect ?? connector)(adminUrl);
    sent = true;
    await client.query(`CREATE DATABASE ${quote(name)} TEMPLATE ${quote(cfg.template)}`);
  } catch (e) {
    await client?.end().catch(() => {});
    return fail(safeError(e), sent && mayHaveCreated(e) ? "failed" : "refused", true);
  }
  await client.end().catch(() => {});
  const ms = now() - t0;
  const up = db.prepare("UPDATE worker_dbs SET state = 'ready', clone_ms = ?, error = NULL WHERE session_id = ?").run(ms, sessionId);
  if (up.changes === 0) {
    // The session was deleted while the CREATE ran: nobody will ever drop this one, so do it now.
    try {
      const c = await (deps.connect ?? connector)(adminUrl);
      await c.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
      await c.end().catch(() => {});
      logEvent(db, "worker_db.drop", null, `${sessionId}:${name}:session gone during clone`);
    } catch (e) {
      logEvent(db, "worker_db.drop_failed", null, `${sessionId}:${name}:${safeError(e)}`);
    }
    return { ok: false, error: "the session was deleted while its database was being cloned" };
  }
  logEvent(db, "worker_db.create", null, `${sessionId}:${name}:${ms}ms`);
  return { ok: true, name, ms };
}

/** A failed CREATE we cannot rule out as having happened: a timeout or a lost connection, nothing else. */
function mayHaveCreated(e: unknown): boolean {
  const x = e as { code?: string; message?: string };
  if (x?.code === "57014" || x?.code === "ECONNRESET" || x?.code === "ETIMEDOUT" || x?.code === "EPIPE") return true;
  return /timeout|timed out|terminated|connection (lost|closed|ended)|ECONNRESET|EPIPE/i.test(x?.message ?? "");
}

/**
 * Drop the clone recorded for `sessionId`. Both guards apply: a row in worker_dbs and the `vibe_w_` prefix.
 * A drop that cannot run (no setting, no admin URL, server down) keeps the row so the sweep retries.
 * Returns true when nothing is left to drop.
 */
export async function dropClone(db: DB, sessionId: string, deps: CloneDeps = {}): Promise<boolean> {
  const row = db.prepare("SELECT name, project_id, state FROM worker_dbs WHERE session_id = ?").get(sessionId) as
    | { name: string; project_id: string | null; state: string }
    | undefined;
  if (!row) return true;
  const forget = () => db.prepare("DELETE FROM worker_dbs WHERE session_id = ?").run(sessionId);
  const name = row.name;
  if (!name.startsWith(WORKER_DB_PREFIX) || !DB_NAME_RE.test(name)) {
    logEvent(db, "worker_db.drop_refused", null, `${sessionId}:name not allowed`);
    forget(); // a row we must never act on; drop the record, not the database
    return true;
  }
  const cfg = row.project_id ? getWorkerDb(db, row.project_id) : null;
  if (row.state === "refused") {
    forget(); // the CREATE did not run or was refused: this name is not ours, never drop it
    return true;
  }
  if (row.state === "failed") {
    // The CREATE did not complete, but it may have: try the drop when we can, else just forget the record.
    if (!cfg || !(deps.env ?? process.env)[cfg.admin_url_env]) {
      forget();
      return true;
    }
  }
  const adminUrl = cfg ? (deps.env ?? process.env)[cfg.admin_url_env] : undefined;
  if (!adminUrl) {
    logEvent(db, "worker_db.drop_failed", null, `${sessionId}:no admin URL configured`);
    return false;
  }
  let client: PgClient | null = null;
  try {
    client = await (deps.connect ?? connector)(adminUrl);
    await client.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
  } catch (e) {
    await client?.end().catch(() => {});
    logEvent(db, "worker_db.drop_failed", null, `${sessionId}:${safeError(e)}`);
    return false;
  }
  await client.end().catch(() => {});
  forget();
  logEvent(db, "worker_db.drop", null, `${sessionId}:${name}`);
  return true;
}

/** Startup sweep: drop clones whose session no longer exists. Only rows in worker_dbs are considered. */
export async function sweepOrphans(db: DB, deps: CloneDeps = {}): Promise<number> {
  const rows = db
    .prepare("SELECT w.session_id FROM worker_dbs w LEFT JOIN sessions s ON s.id = w.session_id WHERE s.id IS NULL")
    .all() as { session_id: string }[];
  let n = 0;
  for (const r of rows) if (await dropClone(db, r.session_id, deps)) n++;
  if (rows.length) logEvent(db, "worker_db.sweep", null, `${n}/${rows.length}`);
  return n;
}

/** What GET /governor shows: clones in use and the recent failures (no URLs, no credentials). */
export function workerDbView(db: DB) {
  const ready = (db.prepare("SELECT COUNT(*) AS n FROM worker_dbs WHERE state = 'ready'").get() as { n: number }).n;
  const failed = db
    .prepare("SELECT session_id AS sessionId, error, created_at AS at FROM worker_dbs WHERE state IN ('failed','refused') ORDER BY created_at DESC LIMIT 10")
    .all() as { sessionId: string; error: string | null; at: string }[];
  return { ready, failed };
}
