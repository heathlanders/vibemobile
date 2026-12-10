// Discord server/member admin REST (75 G10): device auth, validation, 409 on a mapped server.

import test from "node:test";
import assert from "node:assert/strict";
import { openDb } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode } from "./auth.js";

const G1 = "100000000000000001", G2 = "100000000000000002", U1 = "200000000000000001", U2 = "200000000000000002";

async function setup() {
  const db = openDb(":memory:");
  const app = await buildApp(db);
  const { token } = (await app.inject({ method: "POST", url: "/pair", payload: { code: createPairingCode(db), device_name: "t" } })).json();
  const auth = { authorization: `Bearer ${token}` };
  for (const id of ["p1", "p2"]) db.prepare("INSERT INTO projects (id, path, name, type) VALUES (?,?,?,?)").run(id, `/home/user/${id}`, id, "unknown");
  return { db, app, auth };
}

test("every route needs a device token", async () => {
  const { app } = await setup();
  for (const [method, url] of [
    ["GET", "/projects/p1/discord"], ["PUT", "/projects/p1/discord"], ["PUT", `/projects/p1/discord/members/${U1}`], ["DELETE", `/projects/p1/discord/members/${U1}`],
  ] as const) {
    const r = await app.inject({ method, url, payload: { guild: G1, role: "owner" } });
    assert.equal(r.statusCode, 401, `${method} ${url}`);
  }
});

test("map, list, members lifecycle, unmap", async () => {
  const { app, auth, db } = await setup();
  const get = async () => (await app.inject({ method: "GET", url: "/projects/p1/discord", headers: auth })).json();
  assert.deepEqual(await get(), { guild: null, members: [] });
  const noGuild = await app.inject({ method: "PUT", url: `/projects/p1/discord/members/${U1}`, headers: auth, payload: { role: "owner" } });
  assert.equal(noGuild.statusCode, 409);
  assert.equal((await app.inject({ method: "PUT", url: "/projects/p1/discord", headers: auth, payload: { guild: G1 } })).json().guild, G1);
  assert.equal((await app.inject({ method: "PUT", url: `/projects/p1/discord/members/${U1}`, headers: auth, payload: { role: "owner" } })).statusCode, 200);
  await app.inject({ method: "PUT", url: `/projects/p1/discord/members/${U2}`, headers: auth, payload: { role: "collaborator" } });
  await app.inject({ method: "PUT", url: `/projects/p1/discord/members/${U2}`, headers: auth, payload: { role: "owner" } }); // change role
  assert.deepEqual(await get(), { guild: G1, members: [{ user: U1, role: "owner" }, { user: U2, role: "owner" }] });
  assert.equal((await app.inject({ method: "DELETE", url: `/projects/p1/discord/members/${U2}`, headers: auth })).statusCode, 204);
  assert.equal((await app.inject({ method: "DELETE", url: `/projects/p1/discord/members/${U2}`, headers: auth })).statusCode, 404);
  // re-mapping to another server drops the old server's members; unmap too
  await app.inject({ method: "PUT", url: "/projects/p1/discord", headers: auth, payload: { guild: G2 } });
  assert.deepEqual(await get(), { guild: G2, members: [] });
  await app.inject({ method: "PUT", url: `/projects/p1/discord/members/${U1}`, headers: auth, payload: { role: "owner" } });
  assert.equal((await app.inject({ method: "PUT", url: "/projects/p1/discord", headers: auth, payload: { guild: null } })).statusCode, 200);
  assert.deepEqual(await get(), { guild: null, members: [] });
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM discord_members").get() as any).n, 0);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE kind = 'discord.map'").get());
});

test("validation: snowflakes, roles, 404 project, 409 when the server belongs to another project", async () => {
  const { app, auth } = await setup();
  const put = (url: string, payload: unknown) => app.inject({ method: "PUT", url, headers: auth, payload: payload as any });
  assert.equal((await put("/projects/nope/discord", { guild: G1 })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: "/projects/nope/discord", headers: auth })).statusCode, 404);
  assert.equal((await app.inject({ method: "DELETE", url: `/projects/nope/discord/members/${U1}`, headers: auth })).statusCode, 404);
  for (const bad of [{}, { guild: "123" }, { guild: 12345678901234567 }, { guild: "abc12345678901234567" }, { guild: undefined }]) {
    assert.equal((await put("/projects/p1/discord", bad)).statusCode, 400, JSON.stringify(bad));
  }
  assert.equal((await put("/projects/p1/discord", { guild: G1 })).statusCode, 200);
  assert.equal((await put("/projects/p2/discord", { guild: G1 })).statusCode, 409);
  assert.equal((await put("/projects/p1/discord", { guild: G1 })).statusCode, 200); // same project: no-op
  assert.equal((await put("/projects/p1/discord/members/123", { role: "owner" })).statusCode, 400);
  assert.equal((await put(`/projects/p1/discord/members/${U1}`, { role: "admin" })).statusCode, 400);
  assert.equal((await put(`/projects/p1/discord/members/${U1}`, {})).statusCode, 400);
});

test("re-mapping a server after its project was deleted does not resurrect old roles", async () => {
  const { app, auth, db } = await setup();
  const put = (url: string, payload: unknown) => app.inject({ method: "PUT", url, headers: auth, payload: payload as any });
  await put("/projects/p1/discord", { guild: G1 });
  await put(`/projects/p1/discord/members/${U1}`, { role: "owner" });
  db.prepare("DELETE FROM projects WHERE id = 'p1'").run(); // cascades the mapping, leaves the members row
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM discord_members").get() as any).n, 1);
  await put("/projects/p2/discord", { guild: G1 });
  assert.deepEqual((await app.inject({ method: "GET", url: "/projects/p2/discord", headers: auth })).json(), { guild: G1, members: [] });
});
