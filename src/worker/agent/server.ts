// 命令和后台之间的通道：只听 127.0.0.1，端口和口令每次启动都重新随机。
// 口令写在只有本人能读的文件里，格式就是 curl 的配置，所以它不会出现在命令参数里。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import path from 'node:path'
import { T } from '../../i18n/index.ts'
import { describeError, type Log } from '../log.ts'

const BODY_LIMIT = 64 * 1024
/** 同时处理这么多条命令，等着传完的也算在内。 */
const LIMIT = 16
const CONNECTIONS = 64
const BODY_WAIT = 10_000
/** 停用时等答复发出去最多等多久。Orca 一共只给 2 秒。 */
const FLUSH = 500

/** done 做完了；running 还没传完；failed 没做成。 */
export type Answer = { is: 'done' | 'running' | 'failed'; text: string }
const STATUS: Record<Answer['is'], number> = { done: 200, running: 202, failed: 422 }

const digest = (s: string) => createHash('sha256').update(s).digest()

export function serveAgent(o: { dir: string; log: Log; run: (args: string[], signal: AbortSignal) => Promise<Answer>; limit?: number; bodyWait?: number }): () => Promise<void> {
  const { log } = o
  const limit = o.limit ?? LIMIT
  const file = path.join(o.dir, 'link')
  const pass = randomBytes(32).toString('hex')
  log.hide(pass)
  let host = ''
  let stopped = false
  let active = 0
  const sockets = new Set<Socket>()
  const waiting = new Set<() => void>()

  const say = (res: http.ServerResponse, status: number, text: string) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(text) }
  const refuse = (req: http.IncomingMessage, res: http.ServerResponse, status: number, why: string, text = T.agent.refused) => {
    log.warn('agent.refused', { status, why, method: req.method, from: req.socket.remoteAddress })
    say(res, status, text)
    req.resume()
  }
  const server = http.createServer((req, res) => {
    // 只认本机地址：别的网页就算把域名指到这里，也过不来。
    if (req.headers.host !== host) return refuse(req, res, 401, 'host')
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${pass}`))) return refuse(req, res, 401, 'pass')
    if (req.method !== 'POST') return refuse(req, res, 405, 'method')
    if (active >= limit) return refuse(req, res, 429, 'busy', T.agent.busy(limit))
    active++
    const halt = new AbortController()
    let left = false
    const leave = () => {
      if (left) return
      left = true
      active--
      clearTimeout(late)
      waiting.delete(answerNow)
      halt.abort() // 命令那头走了，就不用再替它等；已经开始的传输不受影响
    }
    const reply = (status: number, text: string) => { if (!left) { leave(); say(res, status, text) } }
    const answerNow = () => reply(503, T.agent.stopping)
    const late = setTimeout(() => {
      log.warn('agent.refused', { why: 'slow-body', status: 408 })
      leave()
      req.socket.destroy()
    }, o.bodyWait ?? BODY_WAIT)
    waiting.add(answerNow)
    res.on('close', leave)

    const parts: Buffer[] = []
    let size = 0
    req.on('error', (e) => { log.warn('agent.request_broken', { error: describeError(e) }); leave() })
    req.on('data', (d: Buffer) => {
      size += d.length
      if (size <= BODY_LIMIT) parts.push(d)
    })
    req.on('end', () => {
      clearTimeout(late)
      if (left) return
      if (size > BODY_LIMIT) {
        log.warn('agent.refused', { status: 413, why: 'size', size })
        return reply(413, T.agent.tooLong)
      }
      const body = Buffer.concat(parts).toString('utf8')
      o.run(body === '' ? [] : body.split('\0'), halt.signal).then((a) => reply(STATUS[a.is], a.text), (e: unknown) => {
        log.error('agent.crashed', { error: describeError(e) })
        reply(422, T.agent.crashed)
      })
    })
  })
  server.maxConnections = CONNECTIONS
  server.on('connection', (s: Socket) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })
  server.on('error', (e) => log.error('agent.listen_failed', { error: describeError(e) }))
  server.listen(0, '127.0.0.1', () => {
    if (stopped) return
    const { port } = server.address() as AddressInfo
    host = `127.0.0.1:${port}`
    try {
      fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
      const fresh = `${file}.${process.pid}`
      fs.writeFileSync(fresh, `url = "http://${host}/"\nheader = "Authorization: Bearer ${pass}"\nheader = "Content-Type: application/octet-stream"\n`, { mode: 0o600 })
      fs.renameSync(fresh, file)
      log.info('agent.listening', { host })
    } catch (e) {
      log.error('agent.link_failed', { file, error: describeError(e) })
    }
  })

  /** 等着的命令马上答复，等答复发完就关。 */
  return async () => {
    if (stopped) return
    stopped = true
    try {
      // 新的后台可能已经写了它自己的，只删自己那份。
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(pass)) fs.rmSync(file)
    } catch (e) {
      log.error('agent.link_left', { file, error: describeError(e) })
    }
    const cut = waiting.size
    const closed = new Promise<void>((ok) => { server.close(() => ok()) })
    for (const answer of [...waiting]) answer()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([closed, new Promise<void>((ok) => { timer = setTimeout(ok, cut > 0 ? FLUSH : 50) })])
    clearTimeout(timer)
    server.closeAllConnections()
    for (const s of sockets) s.destroy()
    log.info('agent.stopped', { host, answered: cut })
  }
}
