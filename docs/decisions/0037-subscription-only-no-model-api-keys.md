# ADR 0037 — Subscription only: nothing VibeMobile starts bills a model API key

**Status:** Accepted (2026-12-17, owner rule).

## Context

A project's sessions spent about $20 of paid API tokens: a model API key from the daemon's
environment (or a project's `.env`) reached the Claude CLI and the work a session started, so the
CLI billed the key instead of the owner's Claude subscription. Nothing in the daemon stopped it:
`sessionEnv()` spread `process.env` into every child unchanged, and the daemon never looked at which
credential a query used. The native engine (ADR 0008/0016) also called OpenAI, Google, xAI, Mistral,
DeepSeek, Groq and OpenRouter with keys from the daemon's env.

## Decision

All model work started by VibeMobile runs on the Claude subscription, i.e. the CLI's own OAuth
login (`~/.claude/.credentials.json`, a file, not env), or on local models (Ollama). Four guards
enforce it, plus the worker brief:

1. **Env scrub.** `scrubModelKeys()` (`gateway.ts`) removes from every env the daemon gives a child:
   - the named model keys `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`,
     `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `MISTRAL_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`,
     `COHERE_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `TOGETHER_API_KEY`;
   - by pattern, any name ending `_API_KEY`, `_API_TOKEN` or `_AUTH_TOKEN` (so
     `GOOGLE_GENERATIVE_AI_API_KEY` and keys under names nobody listed);
   - every `ANTHROPIC_*BASE_URL`, and the CLI's cloud-provider routes as named in the bundled CLI
     (0.3.291): the switches `CLAUDE_CODE_USE_{BEDROCK,VERTEX,FOUNDRY,MANTLE,ANTHROPIC_AWS,
     ANTHROPIC_GOOGLE_CLOUD,GATEWAY}`, every `CLAUDE_CODE_SKIP_*_AUTH`, every
     `ANTHROPIC_{BEDROCK,VERTEX,FOUNDRY,AWS,GOOGLE_CLOUD}_*` and `AWS_BEARER_TOKEN_BEDROCK`.

   `CLAUDE_CODE_OAUTH_TOKEN` is kept: it is a subscription token (`claude setup-token`), not an API
   key. Generic cloud credentials (`AWS_ACCESS_KEY_ID`, `GOOGLE_APPLICATION_CREDENTIALS`) are kept
   too: projects use them for their own work, and without a switch the CLI never routes to that
   cloud (the account check below would catch it if it did). The scrub covers `sessionEnv()` (chat
   sessions and run workers, including a worker's own env, verify reviewers, the titler,
   prompt-improve) and the tmux server and clients behind terminals (`tmux.ts`; `ensureGlobals()`
   also unsets every matching name in an already running tmux server's global env). In the owner's
   gateway mode (`VIBE_GATEWAY_URL` set, ADR 0007) `sessionEnv()` then sets only the gateway's own
   values (`VIBE_GATEWAY_URL` as `ANTHROPIC_BASE_URL`, `VIBE_GATEWAY_TOKEN` or its default as
   `ANTHROPIC_AUTH_TOKEN`), never ones from the daemon's env; terminals get neither.
2. **Gateway on loopback only.** The account check cannot tell a local gateway from a paid remote
   API that takes a bearer token, so `VIBE_GATEWAY_URL` must be http(s) on `127.0.0.1`, `localhost`
   or `::1` (`gatewayUrlError()`). Any other value is logged when the daemon starts, and
   `sessionEnv()` throws, so no Claude query starts (a chat session ends with an error frame and
   close 1000) until it is fixed. Provider keys live only in the gateway's own config.
3. **Account check, before the first request** (`subscription-guard.ts`). `apiKeySource: "none"` is
   not proof of the subscription: a bearer token, Bedrock, Vertex and Foundry report it too. The
   SDK's `query.accountInfo()` is answered by the CLI's initialize handshake, with no model request.
   Checked on the box 2026-12-17 through `sessionEnv()` (SDK 0.3.291):

   | Auth | `apiProvider` | `subscriptionType` | `apiKeySource` | `tokenSource` |
   |---|---|---|---|---|
   | OAuth login (subscription) | `firstParty` | plan name | — | — |
   | key in env | `firstParty` | — | `ANTHROPIC_API_KEY` | `claude.ai` |
   | bearer token in env | `firstParty` | — | — | `ANTHROPIC_AUTH_TOKEN` |
   | gateway mode | `firstParty` | — | — | `ANTHROPIC_AUTH_TOKEN` |

   Outside gateway mode a query passes only with `apiProvider: "firstParty"`, a non-empty
   `subscriptionType`, and no `apiKeySource` other than `"none"`. In gateway mode (loopback, guard 2)
   only an `apiKeySource` other than `"none"` blocks. Chat sessions and run workers: the SDK input
   stream (`ClaudeSession.input()`) yields no user message until the check passed, so a blocked
   session never sends one. One-shot queries (titler, prompt-improve, verify reviewers): on the real
   SDK the prompt goes in as a one-message stream that yields only after the check passed
   (`guardedOneShot()`), so a blocked query never sends its prompt either.
4. **Init check.** Every SDK query's `system/init` frame must carry `apiKeySource: "none"`; anything
   else stops the query. This is the fallback for an account that changes between the check and the
   first request; it fires after the first request was sent (the real CLI emits `init` only then).

Both checks **fail closed on the real SDK**: a query without `accountInfo()`, a failing call, or an
init frame without `apiKeySource` is blocked. Injected test fakes without them pass (a fake that
models `accountInfo()` gets the strict path). A block stops the query: a chat session or worker is
aborted, leaves the registry (a run step fails), its row goes `stale` and clients get close code
1000; a titler or prompt-improve query fails; a blocked verify reviewer fails and no further
reviewer of that verify run is started. Each block is audited as `session.blocked_api_key` with
`<who>:<label>` and raises a pushed `system_alert` Inbox item on target `system`/`api-key-billing`.
The label is only ever one of the SDK's `ApiKeySource` values, `provider <apiProvider value>`,
`no subscription`, `missing` or `account unknown`; any value outside those allowlists is reported as
`unknown`, never echoed. A timeout during the account check is a failure, not a finding.

5. **Native engine: keyed providers are off.** `providers.ts` `keyFor()` returns null for every
   provider that needs a key (OpenAI, Google, xAI, Mistral, DeepSeek, Groq, OpenRouter), whatever
   the daemon's env holds, so `discoverNativeModels()` never probes them, `GET /models` never offers
   them, and `nativeModel()` refuses them ("disabled: it bills an API key"), which a native session
   shows as an error frame without calling the provider. A stored session or operator registry
   entry on such a provider fails the same way. Ollama (keyless, local, `VIBE_OLLAMA_URL`) still runs.
6. **Worker briefs.** `stepPrompt()` tells every run worker: model work runs on the subscription
   only; never use, load or export a model API key or a project `.env`/production key; mock paid
   APIs in tests; stop and report if a script needs a paid key.

## Consequences

- A session can no longer use an API key even on purpose; the owner's loopback gateway is the only
  way to another hosted provider, and native sessions are limited to Ollama.
- A project whose own code needs a paid key (its tests, a script) has to mock it; workers are told
  to stop and report instead. The pattern scrub also removes non-model `*_API_KEY` names (a
  project's Stripe test key, say) from sessions and terminals.
- Requests: a blocked account sends no request. The only request that can be billed is the one the
  init check rides on: an account that passed the check but whose init frame then reports a key
  (or no `apiKeySource`) has sent its first request, so at most one request per query attempt;
  reviewers stop after the first block in a verify run.
- A blocked chat session is restarted by the next attach and blocked again (the Inbox item stacks)
  until the cause is removed from the daemon's environment.
- A key the CLI finds on its own (an `apiKeyHelper` in `~/.claude/settings.json`) is not in env;
  both checks catch it.
- Terminals: the scrub covers the env a terminal starts with, not what its shell loads afterwards.
  A key exported in `~/.bashrc`, `~/.profile` or a project's `.envrc`/`.env` that the shell or a
  tool sources is back in that terminal's env, and a `claude` typed there would use it. The daemon
  cannot see that; the owner keeps keys out of dotfiles. The same holds for an agent's Bash tool
  inside an SDK session: the session's own CLI keeps its checked env, but a command that sources a
  dotfile or `.env` and then calls a paid API (or runs `claude -p`) is outside both checks; only the
  worker brief covers it.
- `accountInfo()` field names and values are the SDK's (0.3.291); re-check the table above after
  bumping `@anthropic-ai/claude-agent-sdk`. A rename fails closed (blocked), not open.
