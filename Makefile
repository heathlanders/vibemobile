# Test target for the merge queue and the run verification gate (project test command `["make","test"]`).
# They run in a fresh checkout with no node_modules, so install first, like CI (.github/workflows/ci.yml).
# scripts/gate-test.sh tests only the workspaces the diff touches, on Node 20, with the box's settings
# that tests read (Ollama, gateway models, budget and governor thresholds) unset.

test:
	scripts/gate-test.sh

.PHONY: test
