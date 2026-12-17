# Test target for the merge queue and the run verification gate (project test command `["make","test"]`).
# They run in a fresh checkout with no node_modules, so install first, like CI (.github/workflows/ci.yml).
# The daemon runs this with its own environment: drop the box's settings that tests read (Ollama,
# gateway models, budget and governor thresholds), so verification sees the defaults the tests expect.
CLEAN_ENV = env -u VIBE_OLLAMA_URL -u VIBE_GATEWAY_MODELS -u VIBE_BUDGET_DAY_USD -u VIBE_BUDGET_TASK_USD \
	-u VIBE_GOV_MAX_SWAP_PCT -u VIBE_GOV_SWAP_MIN_AVAIL_GB -u VIBE_GOV_MIN_AVAIL_GB -u VIBE_GOV_MAX_MEM_PSI -u VIBE_PORT_BASE

test:
	cd vibe-daemon && npm ci --include=dev --no-audit --no-fund && npm run typecheck && $(CLEAN_ENV) npm test
	cd vibe-discord && npm ci --include=dev --no-audit --no-fund && $(CLEAN_ENV) npm test

.PHONY: test
