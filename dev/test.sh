#!/usr/bin/env bash
# 同一套测试在 Node 和 Bun 上各跑一遍：Orca 的后台跑在 Bun 上。BUN 指向和 Orca 同版本的 bun。
# 用法：dev/test.sh [测试文件…]。SS_KEEP=文件夹：没过时把每个文件的完整输出留在那里。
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
  [ ! -e "$out/pids" ] || pids+=($(cat "$out/pids"))
  for p in "${pids[@]}"; do kill -TERM -- "-$p" 2>/dev/null; done
  for _ in $(seq 100); do alive=; for p in "${pids[@]}"; do kill -0 -- "-$p" 2>/dev/null && alive=1; done; [ -z "$alive" ] && break; sleep 0.1; done
  if [ -n "$alive" ]; then echo '有测试没有按时退出，强行结束；临时存储可能还在：docker ps --filter label=shared-space-test'; for p in "${pids[@]}"; do kill -KILL -- "-$p" 2>/dev/null; done; fi
  rm -rf "$out"; [ -n "$SS_BIG_DIR" ] && rm -rf "$SS_BIG_DIR"
}
trap clean EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM

# 每个文件单独一个进程、一份输出、一个时限，卡住时看得出是哪个文件、在等什么。
LIMIT=${SS_FILE_LIMIT:-90}   # 平常最慢的一个约 20 秒
JOBS=${SS_JOBS:-8}           # Node 和 Bun 各同时跑几个文件
export LIMIT out BUN
one() { # node|bun 文件 时限
  local name; name=$(basename "$2" .test.ts); local log="$out/$1-$name.log" p w rc start=$SECONDS
  if [ "$1" = node ]; then
    NODE_OPTIONS="$NODE_OPTIONS --report-on-signal --report-signal=SIGUSR2 --report-exclude-env --report-directory=$out" setsid node --test "$2" >"$log" 2>&1 &
  else setsid "$BUN" test --timeout 60000 "./$2" >"$log" 2>&1 & fi
  p=$!; echo $p >>"$out/pids"
  if [ "$3" -gt 0 ]; then ( trap 'kill $s 2>/dev/null; exit' TERM; sleep "$3" & s=$!; wait $s; stuck "$1" "$name" $p; kill -TERM -- -$p; sleep 5; kill -KILL -- -$p ) 2>/dev/null & w=$!; fi
  wait $p; rc=$?
  if [ -n "$w" ]; then if [ -e "$out/$1-$name.stuck" ]; then wait $w; rc=124; else kill $w 2>/dev/null; fi; fi
  echo "$rc $((SECONDS - start)) $name" >>"$out/$1.done"
}
stuck() { # 卡住时留现场：进程树、开着的文件和连接；Node 再写一份报告，里面有还在等的句柄和调用栈
  { echo "$1 $2：$LIMIT 秒没跑完"
    for q in $(pgrep -g "$3"); do
      echo "-- $q 已跑 $(ps -o etimes= -p "$q" | tr -d ' ') 秒，状态 $(ps -o stat=,wchan= -p "$q")：$(tr '\0' ' ' <"/proc/$q/cmdline" | cut -c1-200)"
      ls -l "/proc/$q/fd" | awk 'NR>1{print "   ", $(NF-2), $NF}' | grep -vE 'anon_inode|/dev/null'
      ss -tnp 2>/dev/null | grep "pid=$q," | sed 's/^/    /'
      [ "$1" = node ] && [ "$(cat "/proc/$q/comm")" != sh ] && readlink "/proc/$q/exe" | grep -q '/node$' && kill -USR2 "$q"
    done
  } >"$out/$1-$2.tmp" 2>&1
  sleep 2; mv "$out/$1-$2.tmp" "$out/$1-$2.stuck"
}
export -f one stuck
group() { # node|bun 同时几个 时限 文件…
  local kind=$1 jobs=$2 limit=$3; shift 3
  [ $# -eq 0 ] || printf '%s\n' "$@" | xargs -P "$jobs" -I{} bash -c 'one "$@"' _ "$kind" {} "$limit"
}
set -m # 每个后台任务自成一组，中断时连同它起的进程一起结束
round() { # 同时几个 时限 文件…：Node 和 Bun 一起跑
  group node "$@" & local n=$!; pids+=($n)
  if [ -n "$BUN" ]; then group bun "$@" & local b=$!; pids+=($b); wait $b; fi
  wait $n
}
round "$JOBS" "$LIMIT" "${small[@]}"
[ -z "$SS_BIG_DIR" ] || for f in "${big[@]}"; do group node 1 0 "$f" & pids+=($!); wait $!; [ -z "$BUN" ] || { group bun 1 0 "$f" & pids+=($!); wait $!; }; done
[ -n "$SS_BIG_DIR" ] || round 2 "$LIMIT" "${big[@]}"

bad=0
for kind in node ${BUN:+bun}; do
  logs=("$out/$kind"-*.log)
  if [ $kind = node ]; then n=$(cat "${logs[@]}" | awk '/^ℹ pass/{p+=$3} /^ℹ fail/{f+=$3} /^ℹ skipped/{s+=$3} END{print p+0" 过，"f+0" 没过，"s+0" 跳过"}')
  else n=$(cat "${logs[@]}" | awk '/^ *[0-9]+ pass$/{p+=$1} /^ *[0-9]+ fail$/{f+=$1} /^ *[0-9]+ skip$/{s+=$1} END{print p+0" 过，"f+0" 没过，"s+0" 跳过"}'); fi
  want=${#files[@]}; got=$(grep -c . "$out/$kind.done")
  echo "== $kind：$n；$got/$want 个文件跑完，最慢 $(sort -k2 -nr "$out/$kind.done" | head -1 | awk '{print $3" "$2" 秒"}')"
  [ "$got" = "$want" ] || bad=1
  while read -r rc secs name; do
    [ "$rc" = 0 ] && continue
    bad=1; echo "-- $kind $name 没过（退出码 $rc，$secs 秒）"
    if [ -e "$out/$kind-$name.stuck" ]; then head -60 "$out/$kind-$name.stuck"; fi
    grep -vE '^✔|^▶|^\(pass\)|^# Sub' "$out/$kind-$name.log" | head -"${LINES_MAX:-60}"
  done <"$out/$kind.done"
  grep -hE '﹣|GB|毫秒' "${logs[@]}"
done
[ -n "$BUN" ] || echo '== bun 没跑：没有设 BUN'
if [ $bad -ne 0 ] && [ -n "$SS_KEEP" ]; then mkdir -p "$SS_KEEP"; cp "$out"/*.log "$out"/*.stuck "$out"/report*.json "$SS_KEEP" 2>/dev/null; echo "完整输出留在 $SS_KEEP"; fi
exit $bad
