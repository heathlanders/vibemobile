// Admin for the Discord front door (75 G10): which Discord server a project is mapped to and
// who may do what in it. App-only REST behind the device-auth gate; the bot's socket has no
// such op (discord-socket.ts). Docs: protocols/discord-socket.md "Admin REST".

import type { FastifyInstance } from "fastify";
import type { DB } from "./db.js";
import { logEvent, type Device } from "./auth.js";

const SNOWFLAKE = /^\d{17,20}$/;
const ROLES = new Set(["owner", "collaborator"]);

export function registerTicketAdminRoutes(app: FastifyInstance, db: DB): void {
  const device = (req: unknown) => (req as { device?: Device }).device?.id ?? null;
  const projectExists = (id: string) => !!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(id);
  const guildOf = (projectId: string) =>
    (db.prepare("SELECT guild_id FROM discord_servers WHERE project_id = ?").get(projectId) as { guild_id: string } | undefined)?.guild_id ?? null;

  app.get("/projects/:id/discord", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!projectExists(id)) return reply.code(404).send({ error: "project not found" });
    const guild = guildOf(id);
    const members = guild
      ? db.prepare("SELECT user_id AS user, role FROM discord_members WHERE guild_id = ? ORDER BY role, user_id").all(guild)
      : [];
    return { guild, members };
  });

  // {guild: "<snowflake>"} maps (replacing any earlier mapping); {guild: null} unmaps. Members belong to
  // a server, so they go with it when the server leaves the project.
  app.put("/projects/:id/discord", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!projectExists(id)) return reply.code(404).send({ error: "project not found" });
    const { guild } = (req.body ?? {}) as { guild?: unknown };
    if (guild !== null && (typeof guild !== "string" || !SNOWFLAKE.test(guild))) {
      return reply.code(400).send({ error: "guild must be a Discord id or null" });
    }
    const old = guildOf(id);
    if (guild !== null) {
      const other = db.prepare("SELECT project_id FROM discord_servers WHERE guild_id = ?").get(guild) as { project_id: string } | undefined;
      if (other && other.project_id !== id) return reply.code(409).send({ error: "server already mapped to another project" });
    }
    if (guild !== old) {
      db.transaction(() => {
        if (old) {
          db.prepare("DELETE FROM discord_servers WHERE project_id = ?").run(id);
          db.prepare("DELETE FROM discord_members WHERE guild_id = ?").run(old);
        }
        if (guild) {
          // Roles are never inherited from an earlier mapping of this server (e.g. one left behind by a deleted project).
          db.prepare("DELETE FROM discord_members WHERE guild_id = ?").run(guild);
          db.prepare("INSERT INTO discord_servers (guild_id, project_id, created_at) VALUES (?,?,?)").run(guild, id, new Date().toISOString());
        }
      })();
      logEvent(db, "discord.map", device(req), `project=${id} guild=${guild ?? "none"}`);
    }
    return { guild };
  });

  app.put("/projects/:id/discord/members/:user", async (req, reply) => {
    const { id, user } = req.params as { id: string; user: string };
    if (!projectExists(id)) return reply.code(404).send({ error: "project not found" });
    const { role } = (req.body ?? {}) as { role?: unknown };
    if (!SNOWFLAKE.test(user)) return reply.code(400).send({ error: "user must be a Discord id" });
    if (typeof role !== "string" || !ROLES.has(role)) return reply.code(400).send({ error: "role must be owner or collaborator" });
    const guild = guildOf(id);
    if (!guild) return reply.code(409).send({ error: "no Discord server mapped to this project" });
    db.prepare(
      "INSERT INTO discord_members (guild_id, user_id, role) VALUES (?,?,?) ON CONFLICT(guild_id, user_id) DO UPDATE SET role = excluded.role",
    ).run(guild, user, role);
    logEvent(db, "discord.member", device(req), `project=${id} user=${user} role=${role}`);
    return { user, role };
  });

  app.delete("/projects/:id/discord/members/:user", async (req, reply) => {
    const { id, user } = req.params as { id: string; user: string };
    if (!projectExists(id)) return reply.code(404).send({ error: "project not found" });
    const guild = guildOf(id);
    const info = guild ? db.prepare("DELETE FROM discord_members WHERE guild_id = ? AND user_id = ?").run(guild, user) : { changes: 0 };
    if (info.changes === 0) return reply.code(404).send({ error: "member not found" });
    logEvent(db, "discord.member", device(req), `project=${id} user=${user} role=removed`);
    return reply.code(204).send();
  });
}
