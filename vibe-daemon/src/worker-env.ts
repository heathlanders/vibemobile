// Per-worker execution environment (proposal 78, step O1b): a port block per live worktree session,
// the project's worker settings (ports, cloned database, heavy-command patterns) and the extra env
// a worker's Claude subprocess gets. Settings are set only from a paired device (project-settings.ts)
// and hold env var NAMES, never secrets. Nothing here logs an env value.

import type { DB } from "./db.js";

// ---- env var names a project setting may inject ----------------------------------------------

export const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const DENY_EXACT = new Set(["PATH", "HOME", "NODE_OPTIONS", "SHELL", "USER", "LOGNAME", "PWD", "TMPDIR", "IFS", "BASH_ENV", "ENV", "PROMPT_COMMAND", "SSL_CERT_FILE", "SSL_CERT_DIR", "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT"]);
const DENY_PREFIX = ["LD_", "DYLD_", "CLAUDE_", "ANTHROPIC_", "VIBE_", "GIT_", "NPM_CONFIG_", "SSH_", "NODE_"];

/** null when `name` may be injected into a worker, else why not. */
export function envNameError(name: unknown): string | null {
  if (typeof name !== "string" || !ENV_NAME_RE.test(name)) return `env var name must match ${ENV_NAME_RE}`;
  if (DENY_EXACT.has(name) || /_PROXY$/i.test(name) || DENY_PREFIX.some((p) => name.startsWith(p))) return `env var '${name}' may not be set for a worker`;
  return null;
}

// ---- port blocks -------------------------------------------------------------------------------

export const portBase = (env: NodeJS.ProcessEnv = process.env): number => {
  const v = Number(env.VIBE_WORKER_PORT_BASE);
  return Number.isInteger(v) && v >= 1024 && v <= 60000 ? v : 20000;
};
export const portBlock = (env: NodeJS.ProcessEnv = process.env): number => {
  const v = Number(env.VIBE_WORKER_PORT_BLOCK);
  return Number.isInteger(v) && v >= 1 && v <= 1000 ? v : 10;
};

/**
 * The session's port block (allocated on first call). Blocks never overlap: the lowest free slot at or
 * above the base is taken inside one synchronous transaction. Null when the port space is exhausted.
 * A block is freed when its session row is deleted (ON DELETE CASCADE) and reused after.
 */
export function allocatePorts(db: DB, sessionId: string, env: NodeJS.ProcessEnv = process.env): { base: number; size: number } | null {
  return db.transaction(() => {
    const have = db.prepare("SELECT base, size FROM worker_ports WHERE session_id = ?").get(sessionId) as { base: number; size: number } | undefined;
    if (have) return have;
    const size = portBlock(env);
    const used = db.prepare("SELECT base, size FROM worker_ports ORDER BY base").all() as { base: number; size: number }[];
    for (let base = portBase(env); base + size <= 65535; base += size) {
      if (used.some((u) => base < u.base + u.size && u.base < base + size)) continue;
      db.prepare("INSERT INTO worker_ports (session_id, base, size, created_at) VALUES (?,?,?,?)").run(sessionId, base, size, new Date().toISOString());
      return { base, size };
    }
    return null;
  })();
}

export const releasePorts = (db: DB, sessionId: string): void => {
  db.prepare("DELETE FROM worker_ports WHERE session_id = ?").run(sessionId);
};

// ---- the project's stored settings -------------------------------------------------------------

export type WorkerPorts = Record<string, number>;
export type WorkerDbConfig = { template: string; admin_url_env: string; vars: Record<string, string> };

export const MAX_PORT_VARS = 16;
export const PG_ENV_RE = /^VIBE_PG_[A-Z0-9_]{1,40}$/;
export const DB_NAME_RE = /^[a-z][a-z0-9_]{0,40}$/;
export const WORKER_DB_PREFIX = "vibe_w_";

export function validateWorkerPorts(v: unknown, size = portBlock()): { ok: true; value: WorkerPorts } | { ok: false; error: string } {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return { ok: false, error: "worker_ports must be an object of env var name -> port offset" };
  const entries = Object.entries(v);
  if (entries.length > MAX_PORT_VARS) return { ok: false, error: `worker_ports has too many entries (max ${MAX_PORT_VARS})` };
  const out: WorkerPorts = {};
  for (const [name, off] of entries) {
    const e = envNameError(name);
    if (e) return { ok: false, error: `worker_ports: ${e}` };
    if (typeof off !== "number" || !Number.isInteger(off) || off < 0 || off >= size) {
      return { ok: false, error: `worker_ports: offset for ${name} must be an integer from 0 to ${size - 1}` };
    }
    out[name] = off;
  }
  return { ok: true, value: out };
}

export function validateWorkerDb(v: unknown): { ok: true; value: WorkerDbConfig } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error: `worker_db: ${error}` });
  if (typeof v !== "object" || v === null || Array.isArray(v)) return bad("must be an object {template, admin_url_env, vars}");
  const b = v as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!["template", "admin_url_env", "vars"].includes(k)) return bad(`unknown field '${k}'`);
  if (typeof b.template !== "string" || !DB_NAME_RE.test(b.template) || b.template.startsWith(WORKER_DB_PREFIX)) {
    return bad(`template must match ${DB_NAME_RE} and not start with '${WORKER_DB_PREFIX}'`);
  }
  if (typeof b.admin_url_env !== "string" || !PG_ENV_RE.test(b.admin_url_env)) return bad(`admin_url_env must be an env var NAME matching ${PG_ENV_RE}`);
  if (typeof b.vars !== "object" || b.vars === null || Array.isArray(b.vars)) return bad("vars must be an object of worker env var -> daemon env var name");
  const entries = Object.entries(b.vars as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_PORT_VARS) return bad(`vars needs 1-${MAX_PORT_VARS} entries`);
  const vars: Record<string, string> = {};
  for (const [name, src] of entries) {
    const e = envNameError(name);
    if (e) return bad(e);
    if (typeof src !== "string" || !PG_ENV_RE.test(src)) return bad(`${name}: source must be an env var NAME matching ${PG_ENV_RE}`);
    if (src === b.admin_url_env) return bad(`${name}: a worker var may not take the admin URL (${src})`);
    vars[name] = src;
  }
  return { ok: true, value: { template: b.template, admin_url_env: b.admin_url_env, vars } };
}

// Run in a worker's Bash tool calls: a command that matches takes a heavy slot first (heavy-hook.ts).
export const DEFAULT_HEAVY_PATTERNS: readonly string[] = [
  "\\bnpm (run )?test\\b", "\\bnpx vitest\\b", "\\bvitest\\b", "\\bjest\\b", "\\btsc\\b", "\\bflutter (test|build|analyze)\\b",
  "\\bgradle\\b", "\\./gradlew\\b", "\\bcargo (build|test)\\b", "\\bpnpm (run )?(test|build)\\b", "\\bnpm run build\\b",
];
export const MAX_HEAVY_PATTERNS = 30;
export const MAX_PATTERN_LEN = 100;
export const MAX_TESTED_CMD = 512; // the command text a pattern is run against: bounds regex work

export function validateHeavyPatterns(v: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(v) || v.length > MAX_HEAVY_PATTERNS) return { ok: false, error: `heavy_patterns must be an array of at most ${MAX_HEAVY_PATTERNS} regex strings` };
  for (const p of v) {
    if (typeof p !== "string" || !p || p.length > MAX_PATTERN_LEN) return { ok: false, error: `heavy_patterns: each must be a non-empty string of at most ${MAX_PATTERN_LEN} chars` };
    if (/\\[1-9]|\\k</.test(p) || /\([^()]*[+*}][^()]*\)[+*{]/.test(p)) {
      return { ok: false, error: `heavy_patterns: '${p.slice(0, 40)}' uses a backreference or a nested quantifier (slow on adversarial input)` };
    }
    try {
      new RegExp(p);
    } catch {
      return { ok: false, error: `heavy_patterns: '${p.slice(0, 40)}' is not a valid regular expression` };
    }
  }
  return { ok: true, value: v as string[] };
}

type SettingsRow = { worker_ports: string | null; worker_db: string | null; heavy_patterns: string | null };
const rowOf = (db: DB, projectId: string): SettingsRow | undefined =>
  db.prepare("SELECT worker_ports, worker_db, heavy_patterns FROM project_settings WHERE project_id = ?").get(projectId) as SettingsRow | undefined;
const parse = (s: string | null): unknown => {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

// Stored rows are re-validated on read, so a hand-edited row can never reach a worker's env or a SQL statement.
export const getWorkerPorts = (db: DB, projectId: string): WorkerPorts | null => {
  const v = parse(rowOf(db, projectId)?.worker_ports ?? null);
  const r = v === null ? null : validateWorkerPorts(v, 65535);
  return r?.ok ? r.value : null;
};
export const getWorkerDb = (db: DB, projectId: string): WorkerDbConfig | null => {
  const v = parse(rowOf(db, projectId)?.worker_db ?? null);
  const r = v === null ? null : validateWorkerDb(v);
  return r?.ok ? r.value : null;
};
export const getHeavyPatterns = (db: DB, projectId: string): string[] | null => {
  const v = parse(rowOf(db, projectId)?.heavy_patterns ?? null);
  const r = v === null ? null : validateHeavyPatterns(v);
  return r?.ok ? r.value : null;
};

/** Compiled patterns for a project: its own list, else the defaults. Invalid entries are skipped. */
export function heavyRegexes(db: DB, projectId: string | null): RegExp[] {
  const src = (projectId ? getHeavyPatterns(db, projectId) : null) ?? DEFAULT_HEAVY_PATTERNS;
  const out: RegExp[] = [];
  for (const p of src) {
    try {
      out.push(new RegExp(p));
    } catch {
      /* skip */
    }
  }
  return out;
}

export const isHeavyCommand = (res: RegExp[], command: string): boolean => {
  const c = command.slice(0, MAX_TESTED_CMD);
  return res.some((r) => r.test(c));
};

// ---- the env a worker's subprocess gets --------------------------------------------------------

/** `postgres://u:p@h:5432/db` with the database swapped for `dbName`. Null when `url` does not parse. */
export function swapDatabase(url: string, dbName: string): string | null {
  try {
    const u = new URL(url);
    u.pathname = `/${dbName}`;
    // libpq lets these override the path's database (or inject server options): never carry them over.
    u.searchParams.delete("dbname");
    u.searchParams.delete("options");
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * Extra env for a worktree session: VIBE_PORT_BASE, the project's mapped port vars, and (when a cloned
 * database is ready) the connection URLs pointed at the clone. Empty for any other session. The values
 * hold credentials: callers pass them to the subprocess only, never to a log, audit row or frame.
 */
export function workerEnv(db: DB, sessionId: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const s = db.prepare("SELECT project_id, worktree_path FROM sessions WHERE id = ?").get(sessionId) as
    | { project_id: string; worktree_path: string | null }
    | undefined;
  if (!s?.worktree_path) return {};
  const out: Record<string, string> = {};
  const ports = allocatePorts(db, sessionId, env);
  if (ports) {
    out.VIBE_PORT_BASE = String(ports.base);
    for (const [name, off] of Object.entries(getWorkerPorts(db, s.project_id) ?? {})) {
      if (off < ports.size && !envNameError(name)) out[name] = String(ports.base + off);
    }
  }
  const cfg = getWorkerDb(db, s.project_id);
  const clone = db.prepare("SELECT name FROM worker_dbs WHERE session_id = ? AND state = 'ready'").get(sessionId) as { name: string } | undefined;
  if (cfg && clone) {
    for (const [name, srcEnv] of Object.entries(cfg.vars)) {
      const src = env[srcEnv];
      const url = src ? swapDatabase(src, clone.name) : null;
      if (url && !envNameError(name)) out[name] = url;
    }
  }
  return out;
}
