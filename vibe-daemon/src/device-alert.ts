// Every new device tells the owner (security.md #48): a pushed, content-free `system_alert` on
// system/device-paired. Two ways in: a redeemed pairing code (POST /pair), and a row written straight
// into the DB, noticed when its token is first accepted. Never throws: an alert must not break either.

import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { notify, type PushSender } from "./inbox.js";

export const DEVICE_PAIRED_TARGET = "device-paired";

// Per DB (not module-global), like the /events hubs in inbox.ts.
// Device id → its token_hash, so a swapped token on an existing device counts as new too.
const known = new WeakMap<DB, Map<string, string>>();

const hashOf = (db: DB, deviceId: string) =>
  (db.prepare("SELECT token_hash FROM devices WHERE id = ?").get(deviceId) as { token_hash: string } | undefined)?.token_hash ?? "";

// At startup: every device already there is known. A DB never loaded raises nothing from deviceSeen.
export function loadKnownDevices(db: DB): void {
  const rows = db.prepare("SELECT id, token_hash FROM devices").all() as { id: string; token_hash: string }[];
  known.set(db, new Map(rows.map((r) => [r.id, r.token_hash])));
}

// On revoke: the same row put back later is new again.
export function forgetDevice(db: DB, deviceId: string): void {
  known.get(db)?.delete(deviceId);
}

// Pushed even while a client reports focus: that client may not be the owner's.
function alert(db: DB, push?: PushSender): void {
  notify(db, { kind: "system_alert", projectId: null, target: { kind: "system", id: DEVICE_PAIRED_TARGET }, evenIfFocused: true }, push);
}

const failed = (e: unknown) => console.error("[vibe-daemon] new-device alert failed:", (e as Error)?.message ?? e);

export function devicePaired(db: DB, deviceId: string, push?: PushSender): void {
  try {
    known.get(db)?.set(deviceId, hashOf(db, deviceId));
    alert(db, push);
  } catch (e) {
    failed(e);
  }
}

// Called for every accepted token; alerts once per id and token that no pairing and no startup load explains.
export function deviceSeen(db: DB, deviceId: string, push?: PushSender): void {
  const ids = known.get(db);
  if (!ids) return;
  try {
    const hash = hashOf(db, deviceId);
    if (ids.get(deviceId) === hash) return;
    ids.set(deviceId, hash);
    logEvent(db, "device.unknown", deviceId, "");
  } catch (e) {
    failed(e);
  }
  try {
    alert(db, push);
  } catch (e) {
    failed(e);
  }
}
