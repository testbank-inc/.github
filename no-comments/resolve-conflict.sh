#!/usr/bin/env bash
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
strip="$here/strip.mjs"

if [ "$#" -eq 0 ]; then
  echo "사용: scripts/no-comments/resolve-conflict.sh <충돌한 파일>..." >&2
  echo "충돌 난 rebase 또는 merge 도중에 돌린다." >&2
  exit 2
fi

cd "$(git rev-parse --show-toplevel)" || exit 2
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

next_step() {
  if [ -d "$(git rev-parse --git-path rebase-merge)" ] || [ -d "$(git rev-parse --git-path rebase-apply)" ]; then
    echo "다음: git rebase --continue"
  elif git rev-parse -q --verify MERGE_HEAD >/dev/null; then
    echo "다음: git commit"
  fi
}

status=0
for file in "$@"; do
  if ! git show ":1:$file" >"$tmp/base" 2>/dev/null || ! git show ":2:$file" >"$tmp/s2" 2>/dev/null || ! git show ":3:$file" >"$tmp/s3" 2>/dev/null; then
    echo "수동: $file — 공통 조상·양쪽 내용 중 하나가 없다(새 파일·삭제·이름 변경 충돌)." >&2
    status=1
    continue
  fi
  if ! node "$strip" --stdin "$file" <"$tmp/base" >"$tmp/base.stripped" 2>"$tmp/err"; then
    echo "수동: $file — 공통 조상을 지울 수 없다: $(cat "$tmp/err")" >&2
    status=1
    continue
  fi
  if cmp -s "$tmp/s2" "$tmp/base.stripped"; then
    keep=3
    drop=2
  elif cmp -s "$tmp/s3" "$tmp/base.stripped"; then
    keep=2
    drop=3
  else
    echo "수동: $file — 어느 쪽도 「공통 조상에서 주석만 지운 것」이 아니다. 양쪽에 주석 제거 말고 다른 변경이 있어 손으로 합친다." >&2
    status=1
    continue
  fi
  if ! node "$strip" --stdin "$file" <"$tmp/s$keep" >"$tmp/result" 2>"$tmp/err"; then
    echo "수동: $file — 살릴 쪽을 지울 수 없다: $(cat "$tmp/err")" >&2
    status=1
    continue
  fi
  cp "$tmp/result" "$file"
  git add -- "$file"
  echo "해소: $file — 단계 $drop 은 주석 제거뿐이라 버리고, 단계 $keep 의 변경을 살려 주석만 다시 지웠다."
done

if [ "$status" -eq 0 ]; then next_step; fi
exit "$status"
