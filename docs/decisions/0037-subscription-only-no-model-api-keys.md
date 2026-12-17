# ADR 0037 — Subscription only: nothing VibeMobile starts bills a model API key

**Status:** Accepted (2026-12-17, owner rule).

## Context

A project's sessions spent about $20 of paid API tokens: a model API key from the daemon's
environment (or a project's `.env`) reached the Claude CLI and the work a session started, so the
CLI billed the key instead of the owner's Claude subscription. Nothing in the daemon stopped it:
`sessionEnv()` spread `process.env` into every child unchanged, and the daemon never looked at which
credential a query used.

## Decision

All model work started by VibeMobile runs on the Claude subscription, i.e. the CLI's own OAuth
login (`~/.claude/.credentials.json`, a file, not env). Two guards enforce it, plus the worker brief:

1. **Env scrub.** `scrubModelKeys()` (`gateway.ts`) removes `ANTHROPIC_API_KEY`,
   `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `MISTRAL_API_KEY`,
   `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `COHERE_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`,
   `TOGETHER_API_KEY` and `ANTHROPIC_BASE_URL` from every env the daemon gives a child: `sessionEnv()`
   (chat sessions and run workers, including a worker's own env, verify reviewers, the titler,
   prompt-improve) and the tmux server and clients behind terminals (`tmux.ts`; `ensureGlobals()`
   also drops them from an already running tmux server). `CLAUDE_CODE_OAUTH_TOKEN` is kept: it is a
   subscription token, not an API key. The scrub removes these whatever the mode. In the owner's
   gateway mode (`VIBE_GATEWAY_URL` set, ADR 0007) `sessionEnv()` then sets only the gateway's own
   values (`VIBE_GATEWAY_URL` as `ANTHROPIC_BASE_URL`, `VIBE_GATEWAY_TOKEN` or its default as
   `ANTHROPIC_AUTH_TOKEN`), never ones from the daemon's env; terminals get neither. Provider keys
   live only in the gateway's own config.
2. **Kill switch.** Every SDK query's `system/init` frame carries `apiKeySource`. Anything but
   `"none"` stops the query before a turn uses it (`subscription-guard.ts`): a chat session or worker
   is aborted, leaves the registry (a run step fails), its row goes `stale` and clients get close
   code 1000; a titler, prompt-improve or verify reviewer query is aborted and fails (a reviewer is
   not retried). Each block is audited as `session.blocked_api_key` with `<who>:<source>` (a label,
   never a key) and raises a pushed `system_alert` Inbox item on target `system`/`api-key-billing`.
3. **Worker briefs.** `stepPrompt()` tells every run worker: model work runs on the subscription
   only; never use, load or export a model API key or a project `.env`/production key; mock paid
   APIs in tests; stop and report if a script needs a paid key.

The subscription value was checked on the box (2026-12-17) through `sessionEnv()` with the real
SDK, aborting at init: OAuth login → `"none"`; gateway mode → `"none"`; a key in the env →
`"ANTHROPIC_API_KEY"`.

## Consequences

- A session can no longer use an API key even on purpose; the owner's gateway is the only way to
  another provider.
- A project whose own code needs a paid key (its tests, a script) has to mock it; workers are told
  to stop and report instead.
- An init frame without `apiKeySource` passes (the SDK types declare it required; old test fakes
  omit it). The scrub is the first guard either way.
- A blocked chat session is restarted by the next attach and blocked again (the Inbox item stacks)
  until the key is removed from the daemon's environment.
- The kill switch fires on `init`, which the CLI emits before its first model request; a request
  already in flight when the abort lands could still be billed once.
- A key the CLI finds on its own (an `apiKeyHelper` in `~/.claude/settings.json`) is not in env;
  the kill switch catches it (`"apiKeyHelper"`).
