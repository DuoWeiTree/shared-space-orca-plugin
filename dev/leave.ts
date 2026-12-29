// 退出前一定要收的东西：报错、Ctrl-C、被结束都算。只有 SIGKILL 拦不住，那时由 dev/test.sh 收。
const jobs = new Set<() => void>()

/** 登记一件收尾的事，只能是同步的；返回「已经收好了，不用再管」。 */
export function onLeave(job: () => void): () => void {
  jobs.add(job)
  return () => { jobs.delete(job) }
}

process.on('exit', () => {
  for (const job of [...jobs].reverse()) {
    try { job() } catch (e) { console.error('没收拾干净：', e) }
  }
})
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]] as const) process.on(signal, () => process.exit(code))
