#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
config="$here/config.json"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if git cat-file -e HEAD^1:scripts/no-comments/config.json 2>/dev/null; then
  git show HEAD^1:scripts/no-comments/config.json > "$tmp/config.json"
  config="$tmp/config.json"
  echo "설정: 기준 커밋(HEAD^1)의 scripts/no-comments/config.json"
else
  echo "설정: 조직 기본 no-comments/config.json"
fi

node "$here/check.mjs" --base HEAD^1 --rev HEAD --config "$config"
