#!/usr/bin/env bash
# 同一套测试在 Node 和 Bun 上各跑一遍：Orca 的后台跑在 Bun 上。BUN 指向和 Orca 同版本的 bun。
# 用法：dev/test.sh [测试文件…]
cd "$(dirname "$0")/.." || exit 1
files=("$@"); [ ${#files[@]} -eq 0 ] && files=($(ls tests/*.test.ts | grep -v orca-kit))
out=$(mktemp -d); mkdir "$out/tmp"; export TMPDIR="$out/tmp"  # 测试留下的东西跟着一起删
node --test "${files[@]}" >"$out/node" 2>&1 & n=$!
if [ -n "$BUN" ]; then "$BUN" test --timeout 60000 "${files[@]/#/./}" >"$out/bun" 2>&1 & b=$!; fi
wait $n; rn=$?; rb=0; [ -n "$BUN" ] && { wait $b; rb=$?; }
echo "== node exit $rn"; if [ $rn -ne 0 ]; then grep -vE '^✔|^▶|^# Sub' "$out/node" | head -${LINES_MAX:-80}; else grep -E '^ℹ (tests|pass|fail|skipped)' "$out/node"; fi
if [ -n "$BUN" ]; then echo "== bun exit $rb"; if [ $rb -ne 0 ]; then grep -vE '^\(pass\)' "$out/bun" | head -${LINES_MAX:-80}; else tail -5 "$out/bun"; fi; else echo "== bun 没跑：没有设 BUN"; fi
rm -rf "$out"; [ $rn -eq 0 ] && [ $rb -eq 0 ]
