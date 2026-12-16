#!/usr/bin/env bash
# Gathers deterministic facts about a git repo for the /project-context skill.
# Reads only from a git ref (never the working tree). Offline.
#   collect.sh [--repo DIR] [--ref REF] [--days N]
set -euo pipefail

repo=. ref="" days=14
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="${2:?--repo needs a value}"; shift 2 ;;
    --ref)  ref="${2:?--ref needs a value}"; shift 2 ;;
    --days) days="${2:?--days needs a value}"; shift 2 ;;
    -h|--help) sed -n 2,4p "$0"; exit 0 ;;
    *) echo "collect.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$days" in ''|*[!0-9]*) echo "collect.sh: --days must be a number" >&2; exit 2 ;; esac

g() { git -C "$repo" "$@"; }
# show PATH at REF; empty output + nonzero if absent
show() { g show "$ref:$1" 2>/dev/null; }

g rev-parse --git-dir >/dev/null 2>&1 || { echo "collect.sh: not a git repo: $repo" >&2; exit 1; }

cfg_path="docs/context/config.json"
if [ -z "$ref" ]; then
  ref=main
  if c="$(g show "main:$cfg_path" 2>/dev/null)"; then
    r="$(printf '%s' "$c" | jq -r '.ref // empty' 2>/dev/null || true)"
    [ -z "$r" ] || ref="$r"
  fi
fi
full="$(g rev-parse --verify --quiet "$ref^{commit}")" || { echo "collect.sh: ref does not resolve: $ref" >&2; exit 1; }

config="" have_cfg=0
if config="$(show "$cfg_path")"; then
  if printf '%s' "$config" | jq -e . >/dev/null 2>&1; then have_cfg=1
  else echo "collect.sh: $cfg_path at $ref is not valid JSON" >&2; exit 1; fi
fi
cj() { if [ "$have_cfg" = 1 ]; then printf '%s' "$config" | jq -r "$1"; fi; }
plan="$(cj '.plan // empty')";                     plan="${plan:-PLAN.md}"
index="$(cj '.proposals_index // empty')";         index="${index:-docs/proposals/README.md}"
current="$(cj '.current // empty')";               current="${current:-docs/context/CURRENT.md}"

# --- since ---
range=() since_line=""
cur="$(show "$current" || true)"
reason=""
if [ -z "$cur" ]; then reason="no $current at $ref"
else
  sha="$(printf '%s\n' "$cur" | grep -m1 -iE 'head:[^0-9a-fA-F]*[0-9a-fA-F]{7,40}' | grep -oE '[0-9a-fA-F]{7,40}' | tail -n1 || true)"
  if [ -z "$sha" ]; then reason="no head line in $current"
  elif g merge-base --is-ancestor "$sha" "$full" 2>/dev/null; then
    range=("$sha..$full")
    since_line="since: $(g rev-parse --short=7 "$sha") (from CURRENT.md head)"
  else reason="head $sha not on $ref"; fi
fi
if [ -z "$since_line" ]; then
  d="$(date -d "$days days ago" +%F)"
  range=("$full" "--since=$days days ago")
  since_line="since: $d (fallback $days days: $reason)"
fi

echo "# project-context collect"
echo "ref: $ref $full"
echo "head: $(g log -1 --abbrev=7 --format='%h %cs' "$full")"
echo "$since_line"

echo "## config"
if [ "$have_cfg" = 1 ]; then printf '%s' "$config" | jq .; else echo none; fi

echo "## sources"
if [ "$have_cfg" = 1 ]; then
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    if g cat-file -e "$full:$p" 2>/dev/null; then
      echo "$p | present | $(g log -1 --abbrev=7 --format='%h %cs' "$full" -- "$p")"
    else echo "$p | missing |"; fi
  done < <(printf '%s' "$config" | jq -r '.sources // [] | .[]')
fi

echo "## stale (never use)"
st=""; [ "$have_cfg" = 1 ] && st="$(printf '%s' "$config" | jq -r '.stale // [] | .[]')"
echo "${st:-none}"

echo "## commits since"
out="$(g log --no-merges --abbrev=7 --format='%h %cs %s' "${range[@]}")"
echo "${out:-none}"

echo "## merged PRs since"
while IFS= read -r c; do
  [ -n "$c" ] || continue
  subj="$(g log -1 --format=%s "$c")"
  np="$(g rev-list --parents -n1 "$c" | wc -w)"
  meta="$(g log -1 --abbrev=7 --format='%h %cs' "$c")"
  if [ "$np" -gt 2 ] && [[ "$subj" =~ ^Merge\ pull\ request\ \#([0-9]+)\ from\ (.*)$ ]]; then
    title="$(g log -1 --format=%b "$c" | grep -m1 -v '^[[:space:]]*$' || true)"
    echo "#${BASH_REMATCH[1]} ${title:-${BASH_REMATCH[2]}} ($meta)"
  elif [ "$np" -eq 2 ] && [[ "$subj" =~ ^(.*)\ \(\#([0-9]+)\)$ ]]; then
    echo "#${BASH_REMATCH[2]} ${BASH_REMATCH[1]} ($meta)"
  fi
done < <(g log --first-parent --format=%H "${range[@]}")

echo "## milestones"
if pt="$(show "$plan")"; then
  printf '%s\n' "$pt" | sed -nE 's/^[[:space:]]*- \[ \] +/open: /p'
  printf '%s\n' "$pt" | sed -nE 's/^[[:space:]]*- \[[xX]\] +/done: /p'
else echo none; fi

echo "## proposals"
if pt="$(show "$index")"; then
  rows="$(printf '%s\n' "$pt" | awk '
    function flush() { if (held != "") print held; held = "" }
    /^\|/ { if ($0 ~ /^\|[ :|-]+\|?[ ]*$/) { held = ""; next } flush(); held = $0; next }
    { flush() }
    END { flush() }' )"
  echo "${rows:-none}"
else echo none; fi
