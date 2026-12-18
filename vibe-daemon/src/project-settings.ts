// Per-project settings (ADR 0032 §5): the merge queue's test command, and (proposal 78 O1b) the worker
// environment: port vars, cloned-database env names, heavy-command patterns (worker-env.ts).
//
// It is set only from a paired device (these routes sit behind the global bearer gate),
// is audited, is never read from the repo and is not exposed through any peer tool. It
// runs agent-written test code, so the command line itself is held to an allowlist:
// an argv array (no shell), argv[0] a bare runner name from a fixed set that resolves,
// on a fixed PATH, to an executable OUTSIDE the project root.

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { logEvent, type Device } from "./auth.js";
import { canonical, inside } from "./file-scope.js";
import { pathInRoots } from "./paths.js";
import { getHeavyPatterns, getWorkerDb, getWorkerPorts, validateHeavyPatterns, validateWorkerDb, validateWorkerPorts } from "./worker-env.js";

export const RUNNERS: readonly string[] = ["npm", "pnpm", "yarn", "node", "npx", "dart", "flutter", "cargo", "make", "pytest", "python3", "go"];
export const MAX_ARGC = 32;
export const MAX_ARG_LEN = 256;

// The PATH runners are found on, and the PATH the test process gets. Never the repo's. The daemon's own
// Node directory comes first, so node/npm in the gate are the Node the daemon runs on, not the system's.
export const runnerPath = (): string => process.env.VIBE_TEST_PATH ?? `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;

export type Runner = { ok: true; path: string } | { ok: false; error: string };

// Absolute path of `name` on runnerPath(), refused when it (or its symlink target) lies
// inside the project. Called when the command is set AND again when it runs.
export function resolveRunner(name: string, projectPath: string): Runner {
  if (!RUNNERS.includes(name)) return { ok: false, error: `test command: '${name}' is not an allowed runner` };
  const root = canonical(projectPath);
  for (const dir of runnerPath().split(":")) {
    if (!dir || !isAbsolute(dir)) continue;
    const cand = join(dir, name);
    try {
      if (!statSync(cand).isFile()) continue;
      accessSync(cand, constants.X_OK);
      const real = realpathSync(cand);
      if (inside(canonical(cand), root) || inside(real, root)) return { ok: false, error: "test command: the runner resolves inside the project" };
      return { ok: true, path: real };
    } catch {
      /* not here: keep looking */
    }
  }
  return { ok: false, error: `test command: '${name}' was not found on the runner PATH` };
}

export function validateTestCommand(v: unknown, projectPath: string): { ok: true; argv: string[] } | { ok: false; error: string } {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ARGC) {
    return { ok: false, error: `test command must be an array of 1-${MAX_ARGC} strings (no shell string)` };
  }
  for (const a of v) {
    if (typeof a !== "string" || a.length > MAX_ARG_LEN || a.includes("\0")) {
      return { ok: false, error: `test command arguments must be strings of at most ${MAX_ARG_LEN} chars, no NUL` };
    }
  }
  const argv = v as string[];
  if (!argv[0] || argv[0].includes("/") || argv[0].includes("\\")) return { ok: false, error: "test command: argv[0] must be a bare runner name" };
  const r = resolveRunner(argv[0], projectPath);
  return r.ok ? { ok: true, argv } : r;
}

// The stored argv, or null when none is set (or a hand-edited row is no longer a string array).
export function getTestCommand(db: DB, projectId: string): string[] | null {
  const row = db.prepare("SELECT test_command FROM project_settings WHERE project_id = ?").get(projectId) as
    | { test_command: string | null }
    | undefined;
  if (!row?.test_command) return null;
  try {
    const v = JSON.parse(row.test_command);
    return Array.isArray(v) && v.length && v.every((a) => typeof a === "string") ? v : null;
  } catch {
    return null;
  }
}

const view = (db: DB, id: string) => ({
  test_command: getTestCommand(db, id),
  worker_ports: getWorkerPorts(db, id),
  worker_db: getWorkerDb(db, id),
  heavy_patterns: getHeavyPatterns(db, id),
});

export function registerProjectSettingsRoutes(app: FastifyInstance, db: DB): void {
  const projectPath = (id: string): string | undefined =>
    (db.prepare("SELECT path FROM projects WHERE id = ?").get(id) as { path: string } | undefined)?.path;

  app.get("/projects/:id/settings", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!projectPath(id)) return reply.code(404).send({ error: "not found" });
    return view(db, id);
  });

  // Each key present in the body is validated and stored (null clears it); the others are untouched.
  app.put("/projects/:id/settings", async (req, reply) => {
    const { id } = req.params as { id: string };
    const path = projectPath(id);
    if (!path) return reply.code(404).send({ error: "not found" });
    if (!pathInRoots(path)) return reply.code(403).send({ error: "path out of bounds" });
    const b = (req.body ?? {}) as Record<string, unknown>;
    const keys = ["test_command", "worker_ports", "worker_db", "heavy_patterns"].filter((k) => k in b);
    if (!keys.length) {
      return reply.code(400).send({ error: "test_command, worker_ports, worker_db or heavy_patterns required (a value, or null to clear)" });
    }
    const stored: Record<string, string | null> = {};
    for (const k of keys) {
      if (b[k] === null) {
        stored[k] = null;
        continue;
      }
      const v =
        k === "test_command"
          ? validateTestCommand(b[k], path)
          : k === "worker_ports"
            ? validateWorkerPorts(b[k])
            : k === "worker_db"
              ? validateWorkerDb(b[k])
              : validateHeavyPatterns(b[k]);
      if (!v.ok) return reply.code(400).send({ error: v.error });
      stored[k] = JSON.stringify("argv" in v ? v.argv : v.value);
    }
    const dev = (req as { device?: Device }).device?.id ?? null;
    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare("INSERT OR IGNORE INTO project_settings (project_id, updated_at) VALUES (?,?)").run(id, now);
      for (const k of keys) db.prepare(`UPDATE project_settings SET ${k} = ? WHERE project_id = ?`).run(stored[k], id); // k is from the fixed list above
      db.prepare("UPDATE project_settings SET updated_at = ?, updated_by = ? WHERE project_id = ?").run(now, dev, id);
    })();
    // The stored text holds env var NAMES and regexes only (never a URL or a secret), so it is safe to audit.
    for (const k of keys) logEvent(db, "project.settings", dev, `${id}:${k}=${stored[k] ? stored[k]!.slice(0, 200) : "null"}`);
    return view(db, id);
  });
}

