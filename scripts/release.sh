#!/usr/bin/env bash
# Cut a release (proposal 51): bump the version, build the signed APK here, then
# commit, merge through a PR once its checks pass (main is protected, proposal 87),
# tag and push (a failed build or check leaves no tag, proposal 72 Q4), fetch the
# Windows zip from GitHub Actions, and publish both to the release dir that
# `tailscale serve --set-path /dl` exposes on the tailnet.
#
#   scripts/release.sh 1.0.18 [--notes "text"] [--skip-apk] [--skip-windows]
#   scripts/release.sh --rollback 1.0.17   # repoint latest.json at a retained older build
#
# Env: VIBE_RELEASE_DIR (default /data/volumes/vibemobile/releases), FLUTTER,
#      VIBE_DL_URL (default https://<this machine's MagicDNS name>/dl).
set -euo pipefail

usage() { echo "usage: $0 <x.y.z> [--notes TEXT] [--skip-apk] [--skip-windows] | --rollback <x.y.z>" >&2; exit 2; }
die() { echo "release: $*" >&2; exit 1; }

rollback=0
[ "${1:-}" = --rollback ] && { rollback=1; shift; }
version="${1:-}"; [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage; shift
notes="" apk=1 win=1
while [ $# -gt 0 ]; do
  case "$1" in
    --notes) notes="${2:-}"; shift 2 ;;
    --skip-apk) apk=0; shift ;;
    --skip-windows) win=0; shift ;;
    *) usage ;;
  esac
done

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${VIBE_RELEASE_DIR:-/data/volumes/vibemobile/releases}"
flutter="${FLUTTER:-$HOME/flutter/bin/flutter}"
tag="v$version"
keep=5

cd "$root"

# Rollback: point latest.json at files still in $out. Clients only move to a higher
# build, so this stops the bad build spreading; phones already on it stay there.
if [ "$rollback" = 1 ]; then
  [ $# -eq 0 ] || usage
  build=$(git show "$tag:app/pubspec.yaml" 2>/dev/null | sed -n 's/^version: .*+\([0-9]*\)$/\1/p')
  [ -n "$build" ] || die "no tag $tag (needed for its build number)"
  entry() { [ -f "$out/$1" ] && jq -n --arg f "$1" --arg s "$(sha256sum "$out/$1" | cut -d' ' -f1)" '{file:$f,sha256:$s}' || echo null; }
  apk_entry=$(entry "vibemobile-$version.apk")
  win_entry=$(entry "vibemobile-windows-$version.zip")
  [ "$apk_entry" != null ] || [ "$win_entry" != null ] || die "no retained files for $version in $out"
  jq -n --arg v "$version" --argjson b "$build" --argjson a "$apk_entry" --argjson w "$win_entry" \
    '{version:$v, build:$b, notes:"Rolled back", apk:$a, windows:$w}' > "$out/.latest.json.tmp"
  mv "$out/.latest.json.tmp" "$out/latest.json"
  echo "release: latest.json now points at $version (build $build)"
  jq . "$out/latest.json"
  exit 0
fi

[ "$(git branch --show-current)" = main ] || die "not on main"
[ -z "$(git status --porcelain)" ] || die "working tree not clean"
git fetch -q origin main --tags
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || die "main is not in sync with origin/main"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && die "tag $tag already exists"

mkdir -p "$out"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# 1. Bump pubspec: version x.y.z+N, build number always previous + 1. Not committed
#    until the APK builds, so a failed build leaves no commit and no tag.
build=$(( $(sed -n 's/^version: .*+\([0-9]*\)$/\1/p' app/pubspec.yaml) + 1 ))
sed -i "s/^version: .*/version: $version+$build/" app/pubspec.yaml

# 2. APK, built here so the signing key never leaves this box.
if [ "$apk" = 1 ]; then
  avail=$(awk '/MemAvailable/ {print int($2/1048576)}' /proc/meminfo)
  [ "$avail" -ge 4 ] || echo "release: warning: only ${avail}G RAM free (stop the mi-* docker stack if the build gets OOM-killed)" >&2
  if ! (cd app && "$flutter" build apk --release); then
    git checkout -q -- app/pubspec.yaml
    die "APK build failed; nothing committed or tagged"
  fi
  cp app/build/app/outputs/flutter-apk/app-release.apk "$tmp/vibemobile-$version.apk"
fi

# 3. Commit, merge it through a PR, tag. main takes no direct push. The commit is made on local
#    main, so this checkout never switches branch (the daemon runs from it).
#    The tag push starts .github/workflows/release-windows.yml.
branch="release/$tag"
git commit -qm "chore(release): $tag" app/pubspec.yaml
commit="$(git rev-parse HEAD)"
undo() { git reset -q --keep "$commit~1"; die "$1; nothing merged or tagged. Drop the PR and branch before retrying: gh pr close $branch --delete-branch"; }
git push -q origin "$commit:refs/heads/$branch" || undo "could not push $branch"
gh pr create --base main --head "$branch" --title "chore(release): $tag" --body "Version bump by scripts/release.sh." || undo "could not open the release PR"
poll="${VIBE_RELEASE_POLL:-15}"
for _ in $(seq 20); do # checks take a moment to register; "no checks" is not a pass
  [ "$(gh pr view "$branch" --json statusCheckRollup --jq '.statusCheckRollup | length')" != 0 ] && break
  sleep "$poll"
done
gh pr checks "$branch" --watch --interval "$poll" >/dev/null || undo "the release PR's checks failed"
gh pr merge "$branch" --merge --delete-branch=false --match-head-commit "$commit" || undo "could not merge the release PR"
git fetch -q origin main
git merge -q --ff-only origin/main || die "merged, but local main could not follow origin/main; not tagged"
git tag -a "$tag" -m "$tag" "$commit" # the commit the APK was built from
git push origin "$tag"
git push -q origin --delete "$branch" || true
echo "release: pushed $tag (build $build)"
untag="git push --delete origin $tag && git tag -d $tag"

# 4. Windows zip from the Actions run for this tag. Nothing is published yet if it fails.
if [ "$win" = 1 ]; then
  run=""
  for _ in $(seq 30); do
    run=$(gh run list --workflow release-windows.yml --branch "$tag" --event push \
      --json databaseId --jq '.[0].databaseId // empty')
    [ -n "$run" ] && break
    sleep 10
  done
  [ -n "$run" ] || die "no release-windows run found for $tag. Nothing published; to drop the tag: $untag"
  gh run watch "$run" --exit-status >/dev/null ||
    die "Windows build failed: gh run view $run --log-failed. Nothing published; to drop the tag: $untag"
  gh run download "$run" -n vibemobile-windows -D "$tmp/win"
  mv "$tmp/win/vibemobile-windows.zip" "$tmp/vibemobile-windows-$version.zip"
fi

# 5. Publish: files first, latest.json last (atomic rename) so clients never
#    see a half-written release. A skipped platform keeps its previous entry.
entry() { [ -f "$tmp/$1" ] && jq -n --arg f "$1" --arg s "$(sha256sum "$tmp/$1" | cut -d' ' -f1)" '{file:$f,sha256:$s}' || echo null; }
apk_entry=$(entry "vibemobile-$version.apk")
win_entry=$(entry "vibemobile-windows-$version.zip")
prev='{}'; [ -f "$out/latest.json" ] && prev=$(cat "$out/latest.json")
cp "$tmp"/vibemobile-*"$version"* "$out"/ 2>/dev/null || true
jq -n --arg v "$version" --argjson b "$build" --arg n "$notes" \
  --argjson a "$apk_entry" --argjson w "$win_entry" --argjson p "$prev" \
  '{version:$v, build:$b, notes:$n, apk:($a // $p.apk), windows:($w // $p.windows)}' \
  > "$out/.latest.json.tmp"
mv "$out/.latest.json.tmp" "$out/latest.json"

# Keep the newest $keep of each kind.
for pat in 'vibemobile-[0-9]*.apk' 'vibemobile-windows-*.zip'; do
  (cd "$out" && { ls -1 $pat 2>/dev/null || true; } | sort -V | head -n -"$keep" | xargs -r rm -f)
done

# Windows installer for new PCs: `irm <dl>/install.ps1 | iex`.
dl="${VIBE_DL_URL:-https://$(tailscale status --json | jq -r '.Self.DNSName' | sed 's/\.$//')/dl}"
sed "s#__DL_URL__#$dl#" scripts/windows-install.ps1 > "$out/install.ps1"

{
  echo "<!doctype html><meta charset=utf-8><title>VibeMobile releases</title>"
  echo "<h1>VibeMobile $version</h1><p>$(jq -r '.notes' "$out/latest.json" | sed 's/&/\&amp;/g; s/</\&lt;/g')</p>"
  echo "<p>New Windows PC (on the tailnet), in PowerShell:</p><pre>irm $dl/install.ps1 | iex</pre>"
  echo "<p>Android: tap the APK below. Then pair with $(dirname "$dl") and a pairing code from the server.</p><ul>"
  for f in $(cd "$out" && ls -1 vibemobile-*.apk vibemobile-windows-*.zip 2>/dev/null | sort -rV); do
    echo "<li><a href=\"$f\">$f</a></li>"
  done
  echo "</ul><p><a href=\"latest.json\">latest.json</a></p>"
} > "$out/index.html"

echo "release: published $tag to $out"
jq . "$out/latest.json"
