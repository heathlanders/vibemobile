// Orchestration run REST (proposal 78, O2): list/detail for the runs view (O4), cancel, and the
// per-session orchestrator flag. Bearer-gated like every route; the flag is set ONLY here, by a
// paired device, never by a session (security.md #39).

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { logEvent, type Device } from "./auth.js";
import { cancelRun, listRuns, runDetail } from "./runs.js";

export function registerRunRoutes(app: FastifyInstance, db: DB): void {
  const device = (req: unknown) => (req as { device?: Device }).device?.id ?? null;

  app.get("/runs", async (req) => listRuns(db, (req.query as { project?: string }).project || undefined));

  app.get("/runs/:id", async (req, reply) => {
    const r = runDetail(db, (req.params as { id: string }).id);
    return r ?? reply.code(404).send({ error: "not found" });
  });

  app.post("/runs/:id/cancel", async (req, reply) => {
    const r = cancelRun(db, (req.params as { id: string }).id, { deviceId: device(req) });
    if (!r.ok) return reply.code(r.error === "no such run" ? 404 : 409).send({ error: r.error });
    return { ok: true };
  });

  app.put("/sessions/:id/orchestrator", async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = db.prepare("SELECT kind FROM sessions WHERE id = ?").get(id) as { kind: string } | undefined;
    if (!row) return reply.code(404).send({ error: "not found" });
    const on = ((req.body ?? {}) as { on?: unknown }).on;
    if (typeof on !== "boolean") return reply.code(400).send({ error: "on must be a boolean" });
    if (row.kind !== "claude") return reply.code(400).send({ error: "orchestrator mode is only for Claude sessions" });
    db.prepare("UPDATE sessions SET orchestrator = ? WHERE id = ?").run(on ? 1 : 0, id);
    logEvent(db, "session.orchestrator", device(req), `${id}:${on ? "on" : "off"}`);
    return { id, orchestrator: on };
  });
}
