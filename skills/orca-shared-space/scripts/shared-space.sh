#!/bin/sh
# 把命令交给 Orca 里正在运行的共享空间插件。
# 退出码：0 完成，1 没做成或要用户处理，3 插件没在运行，4 还在传。
link="${SHARED_SPACE_ORCA_HOME:-$HOME/.shared-space-orca}/agent/link"
off='共享空间没有在运行。请用户打开 Orca，并确认「共享空间」插件已启用'
more=
nl='
'
command -v curl >/dev/null 2>&1 || { echo '这台电脑上没有 curl，请先装上' >&2; exit 3; }
[ -r "$link" ] || { echo "$off" >&2; exit 3; }
# 地址和口令都在 link 里，由 curl 自己读，不进命令参数；参数之间用空字符隔开，什么名字都不会拆错。
reply=$(for a in "$@"; do [ -z "$more" ] || printf '\0'; more=1; printf '%s' "$a"; done |
  curl -q -sS --noproxy '*' --connect-timeout 5 --max-time 90 -K "$link" --data-binary @- -w '\n%{http_code}')
code=$?
[ $code -ne 28 ] || { echo '等了很久没有回应。上传和下载可能已经开始，用 status 看一下，不要直接重来' >&2; exit 1; }
[ $code -eq 0 ] || { echo "${off}（curl ${code}）" >&2; exit 3; }
text=${reply%"$nl"*}
case ${reply##*"$nl"} in
  200) if [ -z "$text" ]; then echo '（空的，或没有这个文件夹）' >&2; else printf '%s\n' "$text"; fi ;;
  202) printf '%s\n' "$text"; exit 4 ;;
  503) printf '%s\n' "$text" >&2; exit 3 ;;
  *) printf '%s\n' "$text" >&2; exit 1 ;;
esac
