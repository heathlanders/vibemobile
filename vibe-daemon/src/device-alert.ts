// Every new device tells the owner (security.md #48): a pushed, content-free `system_alert` on
// system/device-paired. Two ways in: a redeemed pairing code (POST /pair), and a row written straight
// into the DB, noticed when its token is first accepted. Never throws: an alert must not break either.

import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { notify, type PushSender } from "./inbox.js";

export const DEVICE_PAIRED_TARGET = "device-paired";

// Per DB (not module-global), like the /events hubs in inbox.ts.
const known = new WeakMap<DB, Set<string>>();

// At startup: every device already there is known. A DB never loaded raises nothing from deviceSeen.
export function loadKnownDevices(db: DB): void {
  known.set(db, new Set((db.prepare("SELECT id FROM devices").all() as { id: string }[]).map((r) => r.id)));
}

// Pushed even while a client reports focus: that client may not be the owner's.
function alert(db: DB, push?: PushSender): void {
  notify(db, { kind: "system_alert", projectId: null, target: { kind: "system", id: DEVICE_PAIRED_TARGET }, evenIfFocused: true }, push);
}

const failed = (e: unknown) => console.error("[vibe-daemon] new-device alert failed:", (e as Error)?.message ?? e);

export function devicePaired(db: DB, deviceId: string, push?: PushSender): void {
  try {
    known.get(db)?.add(deviceId);
    alert(db, push);
  } catch (e) {
    failed(e);
  }
}

// Called for every accepted token; alerts once per id that no pairing and no startup load explains.
export function deviceSeen(db: DB, deviceId: string, push?: PushSender): void {
  const ids = known.get(db);
  if (!ids || ids.has(deviceId)) return;
  ids.add(deviceId);
  try {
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
