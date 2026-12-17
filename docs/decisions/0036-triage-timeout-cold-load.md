# ADR 0036 — Triage timeout covers a cold model load

**Status:** Accepted (2026-12-17, proposal 76 T2; owner: "go with recommended"). Supersedes the 20 s timeout in ADR 0034 §5;
the rest of §5 stands.

## Context

ADR 0034 §5 bounds the local Ollama triage call at 20 s, with a short `keep_alive` so the model
leaves RAM soon after use. With `keep_alive` 1 m the model is usually unloaded when a post
arrives. On the box a cold load of `qwen3.5:9b` took 34 s from disk and 14–18 s from page
cache; warm calls take 5–8 s ([spike](../spikes/76T2-spike-triage-summary.md)). Most posts
therefore came back `triage_unavailable` and were filed untriaged with an empty summary.

## Decision

The daemon's triage timeout is 45 s; the bot waits 60 s for the `triage` reply. `keep_alive`
stays 1 m, one call stays in flight, and the 10 calls/min cap is unchanged.

## Consequences

- The first post after an idle minute gets a real triage instead of "Create untriaged".
- The poster may wait up to 45 s for the proposal, and the single triage slot stays busy that
  long; other posts in that window get `busy` (they already did for warm calls).
- RAM use is unchanged: the model still unloads a minute after use. Keeping it loaded longer was
  the alternative and was rejected for memory (the box has hit OOM).
