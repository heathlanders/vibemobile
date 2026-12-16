#!/usr/bin/env bash
# Fixture-repo tests for collect.sh and install.sh.
#   skills/project-context/test.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
base="${SCRATCH_DIR:-/data/cache/scratch}"
mkdir -p "$base"
s="$(mktemp -d -p "$base" project-context-test.XXXX)"; trap 'rm -rf "$s"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
has() { printf '%s\n' "$out" | grep -qF -- "$1" || fail "missing '$1' in: $out"; }
hasnt() { if printf '%s\n' "$out" | grep -qF -- "$1"; then fail "unexpected '$1' in: $out"; fi; }
collect() { "$here/collect.sh" --repo "$r" "$@"; }
G() { git -C "$r" -c user.name=t -c user.email=t@example.invalid "$@"; }

r="$s/repo"
git init -q -b main "$r"
mkdir -p "$r/docs/context" "$r/docs/proposals" "$r/notes"
cat >"$r/PLAN.md" <<'P'
# Plan
- [ ] M1 open thing
- [x] M0 finished thing
  - [ ] M2 nested open
P
cat >"$r/docs/proposals/README.md" <<'P'
# Proposals
| # | Title | Status |
|---|-------|--------|
| 01 | First idea | accepted |
| 02 | Second idea | idea |
P
echo a >"$r/notes/a.md"; echo b >"$r/notes/b c.md"
cat >"$r/docs/context/config.json" <<'P'
{"ref":"release","product":"Demo","sources":["notes/a.md","notes/b c.md","notes/gone.md"],"stale":["old/README.md"]}
P
G add -A; G commit -qm "base"
G branch release
G checkout -q release
echo 1 >"$r/f1"; G add f1; G commit -qm "first change"
base_sha="$(G rev-parse --short=7 HEAD)"
G checkout -q -b x/y
echo 2 >"$r/f2"; G add f2; G commit -qm "branch work"
G checkout -q release
G merge -q --no-ff x/y -m "Merge pull request #12 from x/y" -m "Add the shiny thing"
echo 3 >"$r/f3"; G add f3; G commit -qm "Thing (#13)"
# CURRENT.md pointing at the first change
printf '# Current\n**head:** %s\n' "$base_sha" >"$r/docs/context/CURRENT.md"
G add -A; G commit -qm "add CURRENT"
# a side branch checked out, with junk only in its tree
G checkout -q -b side
echo s >"$r/side-only.txt"; G add side-only.txt; G commit -qm "side only commit"
echo junk >"$r/junk-untracked.txt"
echo "- [ ] WORKTREE ONLY" >>"$r/PLAN.md"

# 1. ref, not checkout
out="$(collect)"
has "ref: release "
hasnt "side only commit"; hasnt "WORKTREE ONLY"; hasnt "junk-untracked"
has "open: M1 open thing"
echo "ok - reads the ref, not the checkout"

# 2. config ref, --ref override, unknown ref
# (config is read from main when --ref is absent; main has ref=release)
out="$(collect --ref main)"
has "ref: main "
if "$here/collect.sh" --repo "$r" --ref nope >"$s/log" 2>&1; then fail "unknown ref succeeded"; fi
grep -q "does not resolve" "$s/log" || fail "no resolve message: $(cat "$s/log")"
echo "ok - config ref honoured, --ref overrides, unknown ref fails"

# 3. since = CURRENT.md head
out="$(collect)"
has "since: $base_sha (from CURRENT.md head)"
has "branch work"; has "add CURRENT"; hasnt "first change"; hasnt "base"
echo "ok - since uses CURRENT.md head"

# 4. fallbacks
out="$(collect --ref main --days 30)"
has "fallback 30 days: no docs/context/CURRENT.md at main"
has "base"
G update-ref refs/heads/other "$(G rev-parse main)"
printf '# C\nhead: deadbeef\n' >"$s/c1"
G checkout -q release
cp "$s/c1" "$r/docs/context/CURRENT.md"; G add -A; G commit -qm "bad head"
out="$(collect)"
has "fallback 14 days: head deadbeef not on release"
printf '# C\nno head here\n' >"$r/docs/context/CURRENT.md"; G commit -qam "no head"
out="$(collect)"
has "no head line in docs/context/CURRENT.md"
G checkout -q side
echo "ok - fallback window with reason"

# 5. merged PRs
out="$(collect --days 30)"
has "#12 Add the shiny thing ("
has "#13 Thing ("
hasnt "Merge pull request"
echo "ok - merged PRs (merge commit and squash)"

# 6. milestones and proposals
has "open: M1 open thing"; has "open: M2 nested open"; has "done: M0 finished thing"
has "| 01 | First idea | accepted |"; has "| 02 | Second idea | idea |"
hasnt "| # | Title"; hasnt "|---"
echo "ok - milestones split, proposals rows without header"

# 7. sources, stale, config absent
has "notes/a.md | present | "
has "notes/b c.md | present | "
has "notes/gone.md | missing |"
has "old/README.md"
out="$(collect --ref main)"
has "notes/b c.md | present | "
r2="$s/bare"; git init -q -b main "$r2"
git -C "$r2" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init
out="$("$here/collect.sh" --repo "$r2")"
printf '%s\n' "$out" | grep -A1 '^## config' | grep -qx none || fail "config none: $out"
printf '%s\n' "$out" | grep -A1 '^## stale' | grep -qx none || fail "stale none: $out"
printf '%s\n' "$out" | grep -A1 '^## milestones' | grep -qx none || fail "milestones none: $out"
printf '%s\n' "$out" | grep -A1 '^## proposals' | grep -qx none || fail "proposals none: $out"
echo "ok - sources present/missing (with space), stale, no config"

# 8. install.sh
sk="$s/skills"
CLAUDE_SKILLS_DIR="$sk" "$here/install.sh" >/dev/null
[ "$(readlink "$sk/project-context")" = "$here" ] || fail "install link target"
out="$(CLAUDE_SKILLS_DIR="$sk" "$here/install.sh")"; has "already installed"
ln -sfn /elsewhere "$sk/project-context"
out="$(CLAUDE_SKILLS_DIR="$sk" "$here/install.sh")"; has "replacing symlink"
[ "$(readlink "$sk/project-context")" = "$here" ] || fail "symlink not replaced"
rm "$sk/project-context"; mkdir "$sk/project-context"; echo keep >"$sk/project-context/mine"
if CLAUDE_SKILLS_DIR="$sk" "$here/install.sh" >/dev/null 2>&1; then fail "install over a real dir"; fi
[ -f "$sk/project-context/mine" ] || fail "user data deleted"
echo "ok - install.sh idempotent, replaces foreign symlink, refuses real dir"
