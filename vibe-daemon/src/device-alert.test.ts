// The new-device alert (security.md #48): every new device pushes one content-free `system_alert`,
// whether it redeemed a code or was written straight into the DB. In-memory DB, injected push sender.

import test from "node:test";
import assert from "node:assert/strict";
import { openDb, type DB } from "./db.js";
import { buildApp } from "./app.js";
import { createPairingCode, sha256 } from "./auth.js";
import { addEventsClient, setFocus, notifySystem, type PushSender } from "./inbox.js";

const DATA_KEYS = ["inboxId", "target", "targetId", "type"];

async function setup(db: DB = openDb(":memory:"), push?: PushSender) {
  const pushes: Record<string, string>[] = [];
  const app = await buildApp(db, undefined, undefined, undefined, undefined, { push: push ?? ((_db, data) => void pushes.push(data)) });
  return { db, app, pushes };
}

const insertDevice = (db: DB, id: string, token: string) =>
  db.prepare("INSERT INTO devices (id, name, token_hash, paired_at) VALUES (?,?,?,?)").run(id, "planted-name", sha256(token), new Date().toISOString());

const get = (app: Awaited<ReturnType<typeof setup>>["app"], token: string, url = "/devices") =>
  app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });

const pair = (app: Awaited<ReturnType<typeof setup>>["app"], code: string) =>
  app.inject({ method: "POST", url: "/pair", payload: { code, device_name: "secret-phone-name" } });

const rows = (db: DB) => db.prepare("SELECT * FROM inbox WHERE target_id = 'device-paired'").all() as { count: number }[];

test("pairing pushes one content-free alert; using the new token adds none", async () => {
  const { db, app, pushes } = await setup();
  const res = await pair(app, createPairingCode(db));
  assert.equal(res.statusCode, 201);
  assert.equal(pushes.length, 1);
  assert.deepEqual(Object.keys(pushes[0]).sort(), DATA_KEYS);
  assert.deepEqual([pushes[0].type, pushes[0].target, pushes[0].targetId], ["system_alert", "system", "device-paired"]);
  assert.equal((await get(app, res.json().token)).statusCode, 200);
  assert.equal(pushes.length, 1);
  assert.equal(rows(db)[0].count, 1);
  assert.equal((await get(app, res.json().token, "/inbox")).json()[0].title, "A new device was paired");
  await app.close();
});

test("a failed pairing raises nothing", async () => {
  const { app, pushes } = await setup();
  assert.equal((await pair(app, "00000000")).statusCode, 401);
  assert.equal(pushes.length, 0);
  await app.close();
});

test("a row written straight into the DB alerts on its first use, once", async () => {
  const { db, app, pushes } = await setup();
  insertDevice(db, "d_planted", "t1");
  assert.equal(pushes.length, 0);
  assert.equal((await get(app, "t1")).statusCode, 200);
  assert.equal((await get(app, "t1")).statusCode, 200);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].targetId, "device-paired");
  assert.doesNotMatch(JSON.stringify(pushes), /planted/);
  const audit = db.prepare("SELECT device_id FROM events WHERE kind = 'device.unknown'").all();
  assert.deepEqual(audit, [{ device_id: "d_planted" }]);
  await app.close();
});

test("a swapped token on a known device alerts, once", async () => {
  const db = openDb(":memory:");
  insertDevice(db, "d_old", "old");
  const { app, pushes } = await setup(db);
  assert.equal((await get(app, "old")).statusCode, 200);
  db.prepare("UPDATE devices SET token_hash = ? WHERE id = 'd_old'").run(sha256("swapped"));
  assert.equal((await get(app, "swapped")).statusCode, 200);
  assert.equal((await get(app, "swapped")).statusCode, 200);
  assert.equal(pushes.length, 1);
  await app.close();
});

test("a revoked device put back alerts again, even with its old token", async () => {
  const { db, app, pushes } = await setup();
  insertDevice(db, "d_owner", "owner");
  insertDevice(db, "d_planted", "t1");
  await get(app, "owner");
  await get(app, "t1");
  assert.equal(pushes.length, 2);
  const del = await app.inject({ method: "DELETE", url: "/devices/d_planted", headers: { authorization: "Bearer owner" } });
  assert.equal(del.statusCode, 204);
  insertDevice(db, "d_planted", "t1");
  assert.equal((await get(app, "t1")).statusCode, 200);
  assert.equal(pushes.length, 3);
  await app.close();
});

test("devices already there at startup are known", async () => {
  const db = openDb(":memory:");
  insertDevice(db, "d_old", "old");
  const { app, pushes } = await setup(db);
  assert.equal((await get(app, "old")).statusCode, 200);
  assert.equal(pushes.length, 0);
  await app.close();
});

test("the alert pushes while a client is focused; other alerts still do not", async () => {
  const { db, app, pushes } = await setup();
  const client = { send() {} };
  addEventsClient(db, client);
  setFocus(db, client, true);
  notifySystem(db, "system_alert", "system", (_db, data) => void pushes.push(data));
  assert.equal(pushes.length, 0);
  assert.equal((await pair(app, createPairingCode(db))).statusCode, 201);
  insertDevice(db, "d_planted", "t1");
  await get(app, "t1");
  assert.equal(pushes.length, 2);
  await app.close();
});

test("a failing alert breaks neither pairing nor auth, and is logged", async () => {
  const { db, app } = await setup(undefined, () => {
    throw new Error("push down");
  });
  const logged: string[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    assert.equal((await pair(app, createPairingCode(db))).statusCode, 201);
    insertDevice(db, "d_planted", "t1");
    assert.equal((await get(app, "t1")).statusCode, 200);
  } finally {
    console.error = real;
  }
  assert.equal(logged.filter((l) => l.includes("push down")).length, 2);
  await app.close();
});
