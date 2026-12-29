// 面板给后台的请求统一从这里排队：Orca 每 10 秒只让发 120 条。人点的先走，交文件内容的让路。
import type { PluginRequests } from 'orca'

const WINDOW = 10_000
const LIMIT = 118
/** 交内容最多用这么多，剩下的留给浏览和点击。 */
const BULK_LIMIT = 110

type Name = keyof PluginRequests
type InputOf<N extends Name> = PluginRequests[N] extends { input: infer I } ? I : undefined
type OutputOf<N extends Name> = PluginRequests[N] extends { output: infer O } ? O : undefined
export type RequestOptions = { bulk?: boolean; timeoutMs?: number }
type Send = (name: string, input: unknown, options: { timeoutMs: number }) => Promise<unknown>
type Job = { name: string; input: unknown; bulk: boolean; timeoutMs: number; ok: (v: unknown) => void; no: (e: unknown) => void }
export type Request = <N extends Name>(name: N, input?: InputOf<N>, options?: RequestOptions) => Promise<OutputOf<N>>

export function createRequests(send: Send, log: (what: string, e?: unknown) => void): Request {
  const queue: Job[] = []
  /** 最近 10 秒里每条发出的时间。 */
  let sent: number[] = []
  let blockedUntil = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  const run = async (job: Job) => {
    try {
      job.ok(await send(job.name, job.input, { timeoutMs: job.timeoutMs }))
    } catch (e) {
      const x = e as { code?: string; retryAfterMs?: number }
      if (x.code !== 'rate_limited') return job.no(e)
      // 被挡下的后台没有收到，原样再发不会重复。放回队伍最前面，次序不乱。
      const wait = x.retryAfterMs ?? 1_000
      log(`请求太密，等 ${wait} 毫秒再发 ${job.name}`)
      blockedUntil = Math.max(blockedUntil, Date.now() + wait)
      queue.unshift(job)
      pump()
    }
  }
  const pump = () => {
    clearTimeout(timer)
    const now = Date.now()
    sent = sent.filter((t) => now - t < WINDOW)
    while (queue.length > 0 && now >= blockedUntil) {
      let at = queue.findIndex((j) => !j.bulk)
      if (at < 0) at = 0
      if (sent.length >= (queue[at]!.bulk ? BULK_LIMIT : LIMIT)) break
      sent.push(now)
      void run(queue.splice(at, 1)[0]!)
    }
    if (queue.length === 0) return
    const free = sent.length >= (queue.some((j) => !j.bulk) ? LIMIT : BULK_LIMIT) ? sent[0]! + WINDOW : now
    timer = setTimeout(pump, Math.max(1, Math.max(free, blockedUntil) - now + 1))
  }
  return ((name: string, input: unknown, options: RequestOptions = {}) => new Promise<unknown>((ok, no) => {
    queue.push({ name, input, bulk: options.bulk ?? false, timeoutMs: options.timeoutMs ?? 60_000, ok, no })
    pump()
  })) as Request
}
