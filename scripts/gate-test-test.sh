#!/usr/bin/env bash
# Exercises scripts/gate-test.sh suite selection (GATE_DRY_RUN=1) in scratch git repos.
#   scripts/gate-test-test.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
base="${SCRATCH_DIR:-/data/cache/scratch}"
mkdir -p "$base"
s="$(mktemp -d -p "$base" gate-test.XXXX)"; trap 'rm -rf "$s"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
g() { git -c user.name=t -c user.email=t@example.invalid "$@"; }

git init -q --bare -b main "$s/origin.git"
git init -q -b main "$s/seed"
cd "$s/seed"
mkdir -p scripts app/test vibe-daemon docs
cp "$root/scripts/gate-test.sh" scripts/
touch README.md app/test/a_test.dart app/test/b_test.dart vibe-daemon/x.ts vibe-discord.txt docs/a.md
g add -A; g commit -qm base
git remote add origin "$s/origin.git"; git push -q origin main

# fresh <name>: a clone on a branch off origin/main
fresh() { cd "$s"; rm -rf "$s/w"; git clone -q "$s/origin.git" "$s/w"; cd "$s/w"; g checkout -q -b "$1"; }
# expect <label> <suites> [app-tests]: committed changes are already in place
expect() {
  local out; out="$(GATE_DRY_RUN=1 scripts/gate-test.sh)" || fail "$1: exit $?"
  [ "$(sed -n 1p <<<"$out")" = "suites: $2" ] || fail "$1: got '$(sed -n 1p <<<"$out")', want 'suites: $2'"
  if [ $# -ge 3 ]; then grep -qx "app-tests: $3" <<<"$out" || fail "$1: app-tests: $out"; fi
  echo "ok - $1"
}
commit() { g add -A; g commit -qm change; }

fresh t1; echo x >>app/test/a_test.dart; echo x >>app/test/b_test.dart; echo z >app/lib.dart; commit
git rm -q app/test/b_test.dart; g commit -qm rm
expect "app-only: changed existing tests only" "app" "test/a_test.dart"
fresh t2; echo x >docs/a.md; echo x >>README.md; mkdir .claude; echo x >.claude/c; commit
expect "docs-only" "none"
out="$(scripts/gate-test.sh)" || fail "docs-only exit"; grep -q skipped <<<"$out" || fail "docs-only prints no skip line"
fresh t3; echo x >>vibe-daemon/x.ts; commit; expect "daemon-only" "daemon discord"
fresh t4; mkdir vibe-discord; echo x >vibe-discord/y.ts; commit; expect "discord-only" "daemon discord"
fresh t5; echo x >>app/test/a_test.dart; echo x >>vibe-daemon/x.ts; commit; expect "mixed app+daemon" "daemon discord app" "test/a_test.dart"
fresh t6; echo x >Makefile; commit; expect "unknown path" "daemon discord"
fresh t7; mkdir -p docs/protocols; echo x >docs/protocols/p.md; commit; expect "cross-workspace doc read" "daemon discord"
fresh t8; echo x >docs/a.md; commit; git remote remove origin; expect "no origin/main" "daemon discord"
fresh t9; echo x >>README.md; commit; echo x >>app/test/b_test.dart; expect "uncommitted change" "app" "test/b_test.dart"
fresh t10; echo x >docs/new.md; expect "untracked change only (docs)" "none"
fresh t11; expect "empty diff" "daemon discord"
fresh t12; g mv vibe-daemon/x.ts docs/x.ts; commit; expect "moved out of a workspace" "daemon discord"
