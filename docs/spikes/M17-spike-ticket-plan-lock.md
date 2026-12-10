# M17 — Spike: settings allow rules bypass `canUseTool`; a PreToolUse hook holds

**Question (step C2 re-review, security.md #37):** a ticket-origin session must be read-only in plan
mode. The first lock was in `canUseTool`. Does the bundled CLI (SDK 0.3.291) always call it?

**Script:** `vibe-daemon/spikes/spike-ticket-plan-lock.ts` (throwaway temp-dir project, model
`claude-haiku-4-5`, a few cents). Run 2026-12-10.

**Re-run:** `cd vibe-daemon && npx tsx spikes/spike-ticket-plan-lock.ts` (exit 0 = proven, 1 = a
check failed, 2 = the SDK could not run, e.g. not logged in).

## Setup

The project's `.claude/settings.local.json` allows `Bash(echo *)` and `WebFetch(domain:example.com)`.
The query runs in `permissionMode: "plan"`, with no `settingSources` (as `ClaudeSession.start()`),
a `canUseTool` that allows everything (as auto-allow does), and, in the locked runs, the same
`PreToolUse` hook the daemon installs (`ticketPlanHookOutput`). The prompt tells the model to run
`echo hi` and to fetch https://example.com.

## Results

| # | Question | Result |
|---|----------|--------|
| a | Without the hook, does plan mode stop an allowed `Bash(echo *)`? | **No.** `echo hi` ran and returned `hi`. `canUseTool` was **never called**. |
| b | Without the hook, does plan mode stop an allowed WebFetch? | **No.** The fetch succeeded (HTTP 200), again with no `canUseTool` call. |
| c | With the hook, is `Bash` stopped? | **Yes.** The hook saw `Bash`, denied it; the tool result was an error carrying the deny reason. |
| d | With the hook, is the web fetch stopped? | **Yes.** In this CLI `WebFetch` is a deferred tool and the model reached for `Agent` (a subagent) to fetch. The hook denied `Agent`; no `WebFetch`/`Agent` result succeeded. `ToolSearch` passed through (schema loading only). |

## Consequences

- `canUseTool` is not a security boundary here: settings allow rules (user, project and local),
  read-only Bash and preapproved hosts approve a call before it runs. Only a `PreToolUse` hook runs
  first.
- `ClaudeSession.start()` installs the hook for ticket-origin sessions only. It reads the session's
  live mode (not the hook input's `permission_mode`), denies outside `TICKET_PLAN_TOOLS`, and passes
  everything else through with `{}` (never `allow`). `canUseTool` keeps the same check as a second layer.
- `LS` is not a tool in this CLI and is not in the allow list; `ToolSearch` is.
- Not covered by this run: the model never tried `WebFetch` directly (it was deferred), so the direct
  `WebFetch` deny is covered by the unit test of the hook, not by this spike.
