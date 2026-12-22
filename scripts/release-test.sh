#!/usr/bin/env bash
# Exercises scripts/release.sh without touching GitHub or the real release dir
# (proposal 72 Q4): a scratch clone whose origin is a local bare repo.
#   scripts/release-test.sh
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
base="${SCRATCH_DIR:-/data/cache/scratch}"
mkdir -p "$base"
s="$(mktemp -d -p "$base" release-test.XXXX)"; trap 'rm -rf "$s"' EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

git init -q --bare "$s/origin.git"
git clone -q "$root" "$s/work"
cd "$s/work"
git checkout -q -B main
cp "$root/scripts/release.sh" scripts/release.sh # the version under test, committed or not
git -c user.name=t -c user.email=t@example.invalid commit -qam "test: release.sh under test" || true
git remote set-url origin "$s/origin.git"
git push -q origin main
head="$(git rev-parse HEAD)"

# 1. APK build fails → no commit, no tag (local or remote), pubspec restored.
if FLUTTER=/bin/false VIBE_RELEASE_DIR="$s/out" scripts/release.sh 9.9.9 --skip-windows >"$s/log" 2>&1; then
  fail "release succeeded with a failing APK build"
fi
grep -q "APK build failed" "$s/log" || fail "no build-failure message: $(cat "$s/log")"
[ -z "$(git tag -l v9.9.9)" ] || fail "local tag left behind"
[ -z "$(git ls-remote --tags origin v9.9.9)" ] || fail "remote tag pushed"
[ "$(git rev-parse HEAD)" = "$head" ] || fail "a release commit was made"
[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$head" ] || fail "main was pushed"
[ -z "$(git status --porcelain)" ] || fail "pubspec not restored: $(git status --porcelain)"
echo "ok - failed APK build leaves no tag, commit or push"

# 1b. Release through a PR, with a fake gh whose merge makes a merge commit on the bare origin.
mkdir -p "$s/bin"
cat >"$s/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "gh $*" >>"$GH_LOG"
case "$1 $2" in
  "pr view") echo 6 ;;
  "pr checks") exit "${GH_CHECKS:-0}" ;;
  "pr merge")
    git clone -q -b main "$GH_ORIGIN" "$GH_LOG.merge" && cd "$GH_LOG.merge"
    git -c user.name=t -c user.email=t@example.invalid merge -q --no-ff -m "merge PR" "origin/$3"
    git push -q origin HEAD:main ;;
esac
EOF
chmod +x "$s/bin/gh"
rel() { PATH="$s/bin:$PATH" GH_LOG="$s/gh" GH_ORIGIN="$s/origin.git" VIBE_RELEASE_POLL=0 VIBE_DL_URL=https://dl.example.invalid/dl \
  GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid \
  VIBE_RELEASE_DIR="$s/out" scripts/release.sh "$@"; }

if GH_CHECKS=1 rel 9.9.7 --skip-apk --skip-windows >"$s/log" 2>&1; then fail "released with failing checks"; fi
grep -q "checks failed" "$s/log" || fail "no failed-checks message: $(cat "$s/log")"
if grep -q "gh pr merge" "$s/gh"; then fail "merged with failing checks"; fi
[ -z "$(git ls-remote --tags origin v9.9.7)$(git tag -l v9.9.7)" ] || fail "tagged with failing checks"
[ "$(git rev-parse HEAD)" = "$head" ] && [ -z "$(git status --porcelain)" ] || fail "local main not restored"
[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$head" ] || fail "main moved with failing checks"
echo "ok - failing checks leave no merge or tag, and local main restored"

rel 9.9.6 --skip-apk --skip-windows >"$s/log" 2>&1 || fail "release through a PR: $(cat "$s/log")"
sha="$(git rev-parse "v9.9.6^{commit}")"
grep -q -- "--match-head-commit $sha" "$s/gh" || fail "merge not pinned to the release commit"
[ "$(git rev-parse HEAD)" = "$(git ls-remote origin refs/heads/main | cut -f1)" ] || fail "local main differs from origin"
git merge-base --is-ancestor "$sha" HEAD || fail "the tag is not on main"
[ "$(git log -1 --format=%p | wc -w)" = 2 ] || fail "not merged through the PR"
[ -n "$(git ls-remote --tags origin v9.9.6)" ] || fail "tag not pushed"
[ -z "$(git ls-remote origin refs/heads/release/v9.9.6)" ] || fail "release branch left behind"
echo "ok - release merges through a PR, then tags the built commit"

# 2. --rollback repoints latest.json at a retained older build, with its build number.
sed -i 's/^version: .*/version: 1.2.3+77/' app/pubspec.yaml
git -c user.name=t -c user.email=t@example.invalid commit -qam "old release"
git -c user.name=t -c user.email=t@example.invalid tag -a v1.2.3 -m v1.2.3
mkdir -p "$s/out" && echo apk >"$s/out/vibemobile-1.2.3.apk"
echo '{"version":"9.9.8","build":99}' >"$s/out/latest.json"
VIBE_RELEASE_DIR="$s/out" scripts/release.sh --rollback 1.2.3 >/dev/null
[ "$(jq -r '.version' "$s/out/latest.json")" = 1.2.3 ] || fail "rollback version"
[ "$(jq -r '.build' "$s/out/latest.json")" = 77 ] || fail "rollback build"
[ "$(jq -r '.apk.sha256' "$s/out/latest.json")" = "$(sha256sum "$s/out/vibemobile-1.2.3.apk" | cut -d' ' -f1)" ] || fail "rollback sha"
[ "$(jq -r '.windows' "$s/out/latest.json")" = null ] || fail "rollback invented a windows file"
if VIBE_RELEASE_DIR="$s/out" scripts/release.sh --rollback 1.2.4 >/dev/null 2>&1; then fail "rollback to an unknown tag"; fi
echo "ok - rollback repoints latest.json"
