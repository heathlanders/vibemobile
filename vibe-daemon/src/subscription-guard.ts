// Kill switch for model API billing (ADR 0037, security.md #45). Owner rule: nothing the daemon
// starts may bill a model API key; all model work runs on the Claude subscription. The env scrub
// (gateway.ts scrubModelKeys) is the first guard; this is the second. Every SDK query's
// system/init frame carries `apiKeySource`, and anything but the subscription value stops the query.
//
// "none" = no API key in use: the CLI runs on its OAuth login (~/.claude). Checked on the box
// 2026-12-17 through sessionEnv(): subscription login → "none"; gateway mode → "none"; a key in
// the env → "ANTHROPIC_API_KEY". Every other ApiKeySource (apiKeyHelper, "/login managed key",
// user/project/org/temporary/oauth) is a billed key and blocked.

import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { notifySystem } from "./inbox.js";

export const SUBSCRIPTION_KEY_SOURCE = "none";
export const API_KEY_ALERT_TARGET = "api-key-billing";

// The blocked source label when `msg` is a system/init frame reporting a non-subscription source,
// else null. A frame without the field passes (the SDK types declare it required; test fakes omit it).
export function blockedKeySource(msg: unknown): string | null {
  const m = msg as { type?: unknown; subtype?: unknown; apiKeySource?: unknown } | null;
  if (m?.type !== "system" || m.subtype !== "init" || m.apiKeySource === undefined) return null;
  if (m.apiKeySource === SUBSCRIPTION_KEY_SOURCE) return null;
  // A label, never the key; clipped and filtered anyway so a surprise value can't carry one.
  return typeof m.apiKeySource === "string" ? m.apiKeySource.replace(/[^\w /.-]/g, "").slice(0, 40) || "unknown" : "unknown";
}

// Audit + one stacking Inbox alert (pushed). `who` names the query: a session id, or e.g. "titler:<id>".
// Without a db (a caller that has none) only the log line is written; the query is still stopped.
export function reportBlockedKeySource(db: DB | undefined, who: string, source: string): void {
  console.error(`[vibe-daemon] blocked ${who}: SDK reported apiKeySource ${source} (not the subscription)`);
  if (!db) return;
  logEvent(db, "session.blocked_api_key", null, `${who}:${source}`);
  notifySystem(db, "system_alert", API_KEY_ALERT_TARGET);
}

// For one-shot queries (titler, prompt-improve, verify reviewers): pass through `q`, but on a
// non-subscription init frame report it, abort the query and throw, so the caller's failure path
// runs and no result is ever used.
export async function* guardQuery<T>(q: AsyncIterable<T>, abort: () => void, db: DB | undefined, who: string): AsyncGenerator<T> {
  for await (const msg of q) {
    const source = blockedKeySource(msg);
    if (source !== null) {
      reportBlockedKeySource(db, who, source);
      abort();
      throw new Error(`blocked: model API key in use (${source}); VibeMobile runs on the Claude subscription only`);
    }
    yield msg;
  }
}
