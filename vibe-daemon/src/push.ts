// FCM push to paired phones (ADR 0013, security.md #17). An internal helper of
// inbox.ts: nothing else calls it, every notification goes through notify() (ADR 0033).
//
// The payload is deliberately content-free: {type, inboxId, target, targetId}
// (+ sessionId for old app builds). It transits Google, so no command text, file
// paths or prompts go in it; the phone fetches the details itself over Tailscale
// (GET /inbox/:id) before it renders anything.
//
// Disabled (silent no-op) when the service-account key is absent, so tests, CI
// and an un-configured box never talk to Firebase.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DB } from "./db.js";

const credentialsPath = () =>
  process.env.VIBE_FCM_CREDENTIALS ?? join(homedir(), ".config", "vibe-daemon", "firebase-sa.json");

// Whether push can work at all (credentials file present) — server diagnostics.
export const fcmConfigured = (): boolean => existsSync(credentialsPath());

// Tokens FCM says are dead — the app was uninstalled or its data cleared.
const DEAD_TOKEN = new Set(["messaging/registration-token-not-registered", "messaging/invalid-registration-token"]);

type Messaging = import("firebase-admin/messaging").Messaging;
let messaging: Promise<Messaging | null> | null = null;

// Lazy: firebase-admin is only loaded once there is something to send.
function getMessaging(): Promise<Messaging | null> {
  messaging ??= (async () => {
    const file = credentialsPath();
    if (!existsSync(file)) return null;
    const { initializeApp, cert } = await import("firebase-admin/app");
    const { getMessaging } = await import("firebase-admin/messaging");
    return getMessaging(initializeApp({ credential: cert(file) }, "vibe-push"));
  })().catch((e) => {
    console.error("[vibe-daemon] FCM disabled:", (e as Error)?.message ?? e);
    return null;
  });
  return messaging;
}

// Fire-and-forget: a push failure must never touch the session that caused it.
export function notifyDevices(db: DB, data: Record<string, string>, ttlMs: number): void {
  const tokens = (db.prepare("SELECT fcm_token FROM devices WHERE fcm_token IS NOT NULL AND expired_at IS NULL").all() as { fcm_token: string }[]).map(
    (r) => r.fcm_token,
  );
  if (!tokens.length) return;
  void getMessaging()
    .then(async (m) => {
      if (!m) return;
      const res = await m.sendEachForMulticast({
        tokens,
        data,
        android: { priority: "high", ttl: ttlMs },
      });
      res.responses.forEach((r, i) => {
        if (!r.success && DEAD_TOKEN.has(r.error?.code ?? "")) {
          db.prepare("UPDATE devices SET fcm_token = NULL WHERE fcm_token = ?").run(tokens[i]);
        }
      });
    })
    .catch((e) => console.error("[vibe-daemon] FCM send failed:", (e as Error)?.message ?? e));
}
