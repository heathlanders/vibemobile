# Test target for the merge queue and the run verification gate (project test command `["make","test"]`).
# They run in a fresh checkout with no node_modules, so install first, like CI (.github/workflows/ci.yml).
test:
	cd vibe-daemon && npm ci --include=dev --no-audit --no-fund && npm run typecheck && npm test
	cd vibe-discord && npm ci --include=dev --no-audit --no-fund && npm test

.PHONY: test
