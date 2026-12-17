# 76 T2 spike — why triage left `summary` empty and what picked `type`

Date: 2026-12-17. Proposal: [76](../proposals/76-ticket-trail-and-review.md) T2.

## Findings
- **Empty summary = triage never answered.** Every ticket with an empty summary was filed from
  the bot's *untriaged* proposal (title = first line of the post, no summary). The daemon
  aborted the Ollama call at 20 s (ADR 0034 §5). With `keep_alive: "1m"` the model is unloaded
  between posts, and a cold load of `qwen3.5:9b` on the box (GTX 1070, partial offload) took
  **34 s** from disk and 14–18 s from page cache. Warm calls take 5–8 s. So the first post after
  an idle minute came back `triage_unavailable` most of the time.
- **Type.** The untriaged proposal defaults to `bug`; posters switched those to `update` by hand.
  When triage did answer, the prompt only said "type is bug, feature or update" without defining
  them. On made-up samples the old prompt called two copy/image changes `feature`; the real
  triaged tickets were mostly copy changes and `update` fitted most of them.

## Fix
- Daemon timeout 20 s → 45 s (bot waits 60 s). Still bounded and one call in flight; recorded
  in [ADR 0036](../decisions/0036-triage-timeout-cold-load.md), superseding ADR 0034 §5's 20 s.
- Prompt defines the three types and asks for a non-empty summary.
- Fallback summary from the post's first three non-empty lines (cleaned, 300 chars) when triage
  returns none (daemon) or is unavailable (bot).

New prompt on five made-up posts, cold start first: bug → bug, card payment → feature,
rename plan + reorder sections → update, cap plan at 5 users → feature, swap hero photo →
update; all with summaries. Old prompt: 3 of 5 types wrong.

## Re-run
From `vibe-daemon/` on the box (Node 20, dev deps installed). Unloads the model first to
measure a cold start; read-only for Ollama, in-memory DB:

```sh
curl -s localhost:11434/api/generate -d '{"model":"qwen3.5:9b","keep_alive":0}' >/dev/null; sleep 2
cat > t2-live.ts <<'EOF'
import { openDb } from "./src/db.js";
import { triage } from "./src/triage.js";
const db = openDb(":memory:");
db.prepare("INSERT INTO projects (id, path, name, type) VALUES ('p1','/tmp/p1','p1','unknown')").run();
for (const t of [
  "The export button on the invoices page does nothing when I click it.\nTried Chrome and Firefox, no file downloads and no error shows.",
  "Could we let customers pay their invoice by card straight from the email link? Right now they have to call us.",
  "On the pricing page please change 'Starter' to 'Solo' and move the FAQ section above the testimonials.",
]) { const t0 = Date.now(); console.log(JSON.stringify(await triage(db, "p1", t)), `${Date.now() - t0}ms`); }
EOF
VIBE_OLLAMA_URL=http://localhost:11434/v1 node node_modules/tsx/dist/cli.mjs t2-live.ts; rm t2-live.ts
```
