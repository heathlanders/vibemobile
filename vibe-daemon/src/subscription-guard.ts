// Kill switch for model API billing (ADR 0037, security.md #45). Owner rule: nothing the daemon
// starts may bill a model API key; all model work runs on the Claude subscription. The env scrub
// (gateway.ts scrubModelKeys) is the first guard; this is the second, in two checks:
//
// 1. Account check, BEFORE the first user message is sent: `query.accountInfo()` is answered by the
//    CLI's initialize handshake (no model request). Outside gateway mode it must say first-party
//    with a subscription. Checked on the box 2026-12-17 through sessionEnv() (SDK 0.3.291):
//    subscription login → {apiProvider: "firstParty", subscriptionType: "<plan name>"}; a key in the
//    env → {apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY"}, no subscriptionType; a
//    bearer token, and gateway mode → {apiProvider: "firstParty", tokenSource: "ANTHROPIC_AUTH_TOKEN"},
//    no subscriptionType. So apiKeySource alone is not proof (a bearer token or Bedrock/Vertex/Foundry
//    also has none); subscriptionType is. Gateway mode (a loopback VIBE_GATEWAY_URL, gateway.ts) has
//    no subscription by design and is checked for an API key source only.
// 2. The system/init frame's `apiKeySource` must be "none" (subscription and gateway both report it).
//
// On the real SDK both fail closed: a query without accountInfo(), an accountInfo() that fails, or an
// init frame without apiKeySource is blocked. Injected test fakes without them are let through.
// Reported values are labels from fixed allowlists ("unknown" otherwise), never the raw value.

import type { DB } from "./db.js";
import { logEvent } from "./auth.js";
import { notifySystem } from "./inbox.js";

export const SUBSCRIPTION_KEY_SOURCE = "none";
export const API_KEY_ALERT_TARGET = "api-key-billing";

// The SDK's ApiKeySource and AccountInfo.apiProvider values (sdk.d.ts, 0.3.291).
const KEY_SOURCES = new Set(["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key", "none", "user", "project", "org", "temporary", "oauth"]);
const API_PROVIDERS = new Set(["firstParty", "bedrock", "vertex", "foundry", "anthropicAws", "anthropicGoogleCloud", "mantle", "gateway"]);

const label = (v: unknown, allowed: Set<string>): string => (typeof v === "string" && allowed.has(v) ? v : "unknown");

// The blocked label when `msg` is a system/init frame reporting a non-subscription source, else null.
// `strict` (the real SDK): a frame without the field is blocked as "missing".
export function blockedKeySource(msg: unknown, strict = false): string | null {
  const m = msg as { type?: unknown; subtype?: unknown; apiKeySource?: unknown } | null;
  if (m?.type !== "system" || m.subtype !== "init") return null;
  if (m.apiKeySource === undefined) return strict ? "missing" : null;
  if (m.apiKeySource === SUBSCRIPTION_KEY_SOURCE) return null;
  return label(m.apiKeySource, KEY_SOURCES);
}

// The blocked label for an accountInfo() answer, or null when it is the subscription (or, in gateway
// mode, carries no API key source).
export function accountProblem(info: unknown, gateway = !!process.env.VIBE_GATEWAY_URL): string | null {
  const a = (info ?? {}) as { apiKeySource?: unknown; apiProvider?: unknown; subscriptionType?: unknown };
  if (a.apiKeySource !== undefined && a.apiKeySource !== SUBSCRIPTION_KEY_SOURCE) return label(a.apiKeySource, KEY_SOURCES);
  if (gateway) return null;
  if (a.apiProvider !== "firstParty") return `provider ${label(a.apiProvider, API_PROVIDERS)}`;
  if (typeof a.subscriptionType !== "string" || !a.subscriptionType.trim()) return "no subscription";
  return null;
}

// Run the account check on a started query. Null = pass. `strict` (the real SDK): a query without
// accountInfo() is blocked; a fake without it passes. A failed call blocks ("account unknown"),
// except when the CLI process itself died (earlyoom, a crash): that is PROCESS_DIED, not an account
// finding. Callers still never send a message on it; they end the query as a crash, not a block.
export const PROCESS_DIED = "process died";
const DIED_RE = /^Claude Code process (exited|terminated)/;
export async function checkAccount(q: unknown, strict: boolean): Promise<string | null> {
  const fn = (q as { accountInfo?: unknown } | null)?.accountInfo;
  if (typeof fn !== "function") return strict ? "account unknown" : null;
  try {
    return accountProblem(await fn.call(q));
  } catch (e) {
    return DIED_RE.test((e as Error)?.message ?? "") ? PROCESS_DIED : "account unknown";
  }
}

// Audit + one stacking Inbox alert (pushed). `who` names the query: a session id, or e.g. "titler:<id>".
// Without a db (a caller that has none) only the log line is written; the query is still stopped.
export function reportBlockedKeySource(db: DB | undefined, who: string, source: string): void {
  console.error(`[vibe-daemon] blocked ${who}: ${source} (not the Claude subscription)`);
  if (!db) return;
  logEvent(db, "session.blocked_api_key", null, `${who}:${source}`);
  notifySystem(db, "system_alert", API_KEY_ALERT_TARGET);
}

export const blockedError = (source: string) =>
  new Error(`blocked: not the Claude subscription (${source}); VibeMobile runs on the Claude subscription only`);

// For one-shot queries (titler, prompt-improve, verify reviewers): pass through `q`, but on a
// non-subscription init frame report it, abort the query and throw, so the caller's failure path
// runs and no result is ever used.
export async function* guardQuery<T>(q: AsyncIterable<T>, abort: () => void, db: DB | undefined, who: string, strict = false): AsyncGenerator<T> {
  for await (const msg of q) {
    const source = blockedKeySource(msg, strict);
    if (source !== null) {
      reportBlockedKeySource(db, who, source);
      abort();
      throw blockedError(source);
    }
    yield msg;
  }
}

type OneShotFn = (params: { prompt: any; options: any }) => AsyncIterable<any>;

// A one-shot query with both checks. `strict` (the real SDK): the prompt goes in as a stream that
// yields the user message only after the account check passed, so a blocked account never sends a
// model request. Injected fakes (`strict` false) get the plain string prompt, as before.
export async function* guardedOneShot(
  queryFn: OneShotFn,
  params: { prompt: string; options: Record<string, unknown> },
  db: DB | undefined,
  who: string,
  strict: boolean,
  onBlocked: () => void = () => {},
): AsyncGenerator<any> {
  const ac = params.options.abortController as AbortController; // every caller sets one (its timeout)
  const abort = () => (onBlocked(), ac.abort());
  if (!strict) {
    yield* guardQuery(queryFn(params), abort, db, who);
    return;
  }
  let release!: (ok: boolean) => void;
  const gate = new Promise<boolean>((r) => (release = r));
  async function* prompt() {
    if (await gate) yield { type: "user", message: { role: "user", content: params.prompt }, parent_tool_use_id: null };
  }
  const q = queryFn({ ...params, prompt: prompt() });
  const problem = await checkAccount(q, true);
  if (problem !== null) {
    release(false);
    const timedOut = ac.signal.aborted; // the caller's timeout fired first: not an account finding
    const died = problem === PROCESS_DIED; // the CLI died: a crash, not an account finding
    if (!timedOut && !died) reportBlockedKeySource(db, who, problem);
    if (died) ac.abort(); // not a finding: the caller may retry (verify.ts) as for any other crash
    else abort();
    throw timedOut ? new Error("aborted") : died ? new Error("Claude Code process died before the account check") : blockedError(problem);
  }
  release(true);
  yield* guardQuery(q, abort, db, who, true);
}
