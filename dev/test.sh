#!/usr/bin/env bash
# 同一套测试在 Node 和 Bun 上各跑一遍：Orca 的后台跑在 Bun 上。BUN 指向和 Orca 同版本的 bun。
# 用法：dev/test.sh [测试文件…]
# 要真写几个 GB 的测试（*-big）平时跳过；SS_BIG_DIR=空间够的文件夹 时才跑，一个一个来，免得几份大文件同时占着。
cd "$(dirname "$0")/.." || exit 1
files=("$@"); [ ${#files[@]} -eq 0 ] && files=($(ls tests/*.test.ts | grep -v orca-kit))
small=(); big=(); for f in "${files[@]}"; do case $f in *-big.test.ts) big+=("$f") ;; *) small+=("$f") ;; esac; done

# 平常的测试也要写一些：临时文件夹里的，和临时 RustFS 放在 docker 数据目录里的。不够就不跑。
for d in "${TMPDIR:-/tmp}" "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null)"; do
  left=$(df --output=avail -k "$d" 2>/dev/null | tail -1); [ -n "$left" ] || { echo "看不到「$d」还剩多少空间，没有检查"; continue; }
  [ "$left" -ge $((4 * 1024 * 1024)) ] || { echo "没有跑：$d 只剩 $((left / 1024)) MB，至少要 4096 MB"; exit 1; }
done

out=$(mktemp -d); mkdir "$out/tmp"; export TMPDIR="$out/tmp"  # 测试留下的东西跟着一起删
if [ -n "$SS_BIG_DIR" ]; then SS_BIG_DIR=$(mktemp -d "$SS_BIG_DIR/ss-big-run-XXXXXX") || exit 1; export SS_BIG_DIR; fi
pids=()
clean() { # 成功、失败、被中断都走这里。先让测试自己收，10 秒还没退再强行结束
  trap - EXIT; trap '' HUP INT TERM
  for p in "${pids[@]}"; do kill -TERM -- "-$p" 2>/dev/null; done
  for _ in $(seq 100); do alive=; for p in "${pids[@]}"; do kill -0 -- "-$p" 2>/dev/null && alive=1; done; [ -z "$alive" ] && break; sleep 0.1; done
  if [ -n "$alive" ]; then echo '有测试没有按时退出，强行结束；临时存储可能还在：docker ps --filter label=shared-space-test'; for p in "${pids[@]}"; do kill -KILL -- "-$p" 2>/dev/null; done; fi
  rm -rf "$out"; [ -n "$SS_BIG_DIR" ] && rm -rf "$SS_BIG_DIR"
}
trap clean EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
set -m # 每个后台任务自成一组，中断时连同它起的进程一起结束

on_node() { [ $# -eq 0 ] || node --test "$@"; }
on_bun() { [ $# -eq 0 ] || "$BUN" test --timeout 60000 "${@/#/./}"; }
rn=0; rb=0
round() { # 一批文件，Node 和 Bun 同时跑
  on_node "$@" >>"$out/node" 2>&1 & n=$!; pids+=($n)
  if [ -n "$BUN" ]; then on_bun "$@" >>"$out/bun" 2>&1 & b=$!; pids+=($b); fi
  wait $n || rn=$?; [ -z "$BUN" ] || wait $b || rb=$?
}
[ ${#small[@]} -eq 0 ] || round "${small[@]}"
for f in "${big[@]}"; do
  on_node "$f" >>"$out/node" 2>&1 & pids+=($!); wait $! || rn=$?
  if [ -n "$BUN" ]; then on_bun "$f" >>"$out/bun" 2>&1 & pids+=($!); wait $! || rb=$?; fi
done

echo "== node exit $rn"; if [ $rn -ne 0 ]; then grep -vE '^✔|^▶|^# Sub' "$out/node" | head -${LINES_MAX:-80}; else grep -E '^ℹ (tests|pass|fail|skipped)|﹣|GB|毫秒' "$out/node"; fi
if [ -n "$BUN" ]; then echo "== bun exit $rb"; if [ $rb -ne 0 ]; then grep -vE '^\(pass\)' "$out/bun" | head -${LINES_MAX:-80}; else grep -E '^ *[0-9]+ (pass|fail|skip)|^Ran|GB|毫秒' "$out/bun"; fi; else echo "== bun 没跑：没有设 BUN"; fi
[ $rn -eq 0 ] && [ $rb -eq 0 ]
