#!/usr/bin/env bash
# `make test` for the merge queue and the run verification gate: test only the workspaces the diff
# against origin/main touches, on Node 20. Unknown means more tests (daemon + discord, as before).
#   scripts/gate-test.sh          GATE_DRY_RUN=1 prints the chosen suites and exits
set -euo pipefail

cd "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Changed paths: committed since the merge base plus uncommitted/untracked. Empty or unknown = everything.
changed=""
if base="$(git merge-base HEAD origin/main 2>/dev/null)"; then
  changed="$(git diff --no-renames --name-only "$base" HEAD 2>/dev/null; git status --porcelain -uall 2>/dev/null | cut -c4- | sed 's/.* -> //')" || changed=""
fi

daemon=0 app=0 apptests=()
if [ -z "$(echo "$changed" | tr -d '[:space:]')" ]; then
  daemon=1
else
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    case "$p" in
      app/test/*_test.dart) app=1; [ -f "$p" ] && apptests+=("${p#app/}") ;;
      app/*) app=1 ;;
      # tests read these outside their workspace (discord-socket.test.ts, scaffolds.test.ts)
      docs/protocols/* | docs/WORKFLOW.md) daemon=1 ;;
      docs/* | .claude/*) ;;
      */*) daemon=1 ;; # vibe-daemon/, vibe-discord/, scripts/, skills/, .github/, anything else
      *.md) ;;
      *) daemon=1 ;;
    esac
  done <<<"$changed"
fi

suites=""
[ "$daemon" = 1 ] && suites="daemon discord"
[ "$app" = 1 ] && suites="${suites:+$suites }app"
echo "suites: ${suites:-none}"
[ "$app" = 1 ] && echo "app-tests: ${apptests[*]:-}"
if [ -n "${GATE_DRY_RUN:-}" ]; then exit 0; fi
if [ -z "$suites" ]; then echo "gate: docs-only diff, nothing to test (skipped daemon, discord, app)"; exit 0; fi

CLEAN_ENV=(env -u VIBE_OLLAMA_URL -u VIBE_GATEWAY_MODELS -u VIBE_BUDGET_DAY_USD -u VIBE_BUDGET_TASK_USD
  -u VIBE_GOV_MAX_SWAP_PCT -u VIBE_GOV_SWAP_MIN_AVAIL_GB -u VIBE_GOV_MIN_AVAIL_GB -u VIBE_GOV_MAX_MEM_PSI -u VIBE_PORT_BASE)

if [ "$daemon" = 1 ]; then
  # Native modules (better-sqlite3, node-pty) must be built by the Node that runs the tests, so pick it before npm ci.
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo none)"
  if [ "$major" != 20 ]; then
    n20="$(ls -d "$HOME"/.nvm/versions/node/v20.*/bin 2>/dev/null | sort -V | tail -1 || true)"
    [ -n "$n20" ] || { echo "gate: Node 20 required (found $major) and no \$HOME/.nvm/versions/node/v20.* installed" >&2; exit 1; }
    export PATH="$n20:$PATH"
  fi
  for ws in vibe-daemon vibe-discord; do
    (
      cd "$ws"
      npm ci --include=dev --no-audit --no-fund
      [ "$ws" = vibe-daemon ] && npm run typecheck
      "${CLEAN_ENV[@]}" npm test
    )
  done
fi

if [ "$app" = 1 ]; then
  flutter="$(command -v flutter || true)"
  [ -n "$flutter" ] || { [ -x /data/cache/flutter/bin/flutter ] && flutter=/data/cache/flutter/bin/flutter; } || true
  [ -n "$flutter" ] || { echo "gate: flutter not on PATH and /data/cache/flutter/bin/flutter missing" >&2; exit 1; }
  echo "gate: the full app suite takes over 10 min and runs in GitHub CI; here only analyze + changed tests"
  (
    cd app
    flock /tmp/vibe-flutter.lock "$flutter" analyze
    if [ "${#apptests[@]}" -gt 0 ]; then flock /tmp/vibe-flutter.lock "$flutter" test "${apptests[@]}"; fi
  )
fi
