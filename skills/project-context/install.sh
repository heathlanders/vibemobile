#!/usr/bin/env bash
# Symlinks this skill dir into the Claude skills dir.
#   install.sh        (CLAUDE_SKILLS_DIR overrides ~/.claude/skills)
set -euo pipefail

src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}"
dest="$dir/project-context"
mkdir -p "$dir"

if [ -L "$dest" ]; then
  if [ "$(readlink "$dest")" = "$src" ]; then
    echo "already installed: $dest -> $src"; exit 0
  fi
  echo "replacing symlink $dest (was -> $(readlink "$dest"))"
  rm "$dest"
elif [ -e "$dest" ]; then
  echo "install.sh: $dest exists and is not a symlink; refusing to touch it" >&2
  exit 1
fi
ln -s "$src" "$dest"
echo "installed: $dest -> $src"
