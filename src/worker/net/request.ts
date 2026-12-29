// 发一次 HTTP(S) 请求：直连，或经 http 代理。大块内容边发边收，不整份放进内存。连不上、不回话、代理自身的问题各有自己的错误码。
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import type { Router } from './route.ts'

export type Timeouts = { connect: number; response: number }
export type SendInput = {
  url: URL
  /** 路径和参数的原样写法。URL 会把「..」这样的段吃掉，文件名里真有它时就找错了地方。 */
  target?: string
  method: string
  headers: Record<string, string>
  body?: Buffer
  /** 已经交给系统发送的字节数。系统自己有缓冲，会比对方收到的快一点。 */
  onSent?: (bytes: number) => void
  /** 成功时（2xx）内容交给它，写完一块再收下一块；这时返回的 body 是空的。 */
  sink?: (chunk: Buffer) => void | Promise<void>
  /** 有 sink 时，内容到之前先看一眼状态和头；抛错就不再收。 */
  onHead?: (res: { status: number; headers: http.IncomingHttpHeaders }) => void
  timeouts: Timeouts
  signal?: AbortSignal
}
export type SendOutput = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; via: string }
export type Sender = { send(input: SendInput): Promise<SendOutput>; close(): void }

const coded = (code: string, message: string, cause?: unknown) => Object.assign(new Error(message, { cause }), { code })
const proxyFailed = (proxy: URL, cause?: unknown, detail = '') => coded('SS_PROXY', `代理 ${proxy.host} 用不了${detail}`, cause)
const proxyAuth = (proxy: URL): Record<string, string> =>
  proxy.username
    ? { 'proxy-authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64') }
    : {}

let trusted: tls.SecureContext | null = null
/** 单位自签的证书一般装在系统里，自带的名单里没有，所以两份都认。 */
function trust(): tls.SecureContext {
  trusted ??= tls.createSecureContext({ ca: [...tls.getCACertificates('default'), ...tls.getCACertificates('system')] })
  return trusted
}

/** 先让代理接通目标（CONNECT），再在这条线上做加密握手。 */
class TunnelAgent extends https.Agent {
  readonly #proxy: URL
  constructor(proxy: URL) {
    super({ keepAlive: true, maxSockets: 16 })
    this.#proxy = proxy
  }
  // 类型定义里没写回调这种用法，但 Node 和 Bun 都支持。
  createConnection(options: { host?: string; port?: number | string; servername?: string }, done: (e: Error | null, s?: Duplex) => void): undefined {
    const proxy = this.#proxy
    const target = `${options.host}:${options.port ?? 443}`
    const ask = http.request({
      host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT', path: target, agent: false,
      headers: { host: target, ...proxyAuth(proxy) }
    })
    ask.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        done(proxyFailed(proxy, undefined, `：${res.statusCode}`))
        return
      }
      const secure = tls.connect({ socket, servername: options.servername || options.host, secureContext: trust() })
      secure.once('secureConnect', () => { secure.off('error', done); done(null, secure) })
      secure.once('error', done)
    })
    ask.once('response', (res) => { res.resume(); done(proxyFailed(proxy, undefined, `：${res.statusCode}`)) })
    ask.once('error', (e) => done(proxyFailed(proxy, e)))
    ask.end()
  }
}

/** 发得再慢，每秒也该有这么多字节；等回应的时间按它放宽。 */
const SLOWEST = 50 * 1024
const SLICE = 256 * 1024

export function createSender(router: Router): Sender {
  const plain = new http.Agent({ keepAlive: true, maxSockets: 16 })
  let secure: https.Agent | null = null
  const tunnels = new Map<string, TunnelAgent>()
  const tunnelFor = (proxy: URL) => {
    const known = tunnels.get(proxy.href)
    if (known) return known
    const made = new TunnelAgent(proxy)
    tunnels.set(proxy.href, made)
    return made
  }

  const open = (input: SendInput, proxy: URL | null): http.ClientRequest => {
    const { url, method, headers } = input
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const target = input.target ?? url.pathname + url.search
    if (url.protocol === 'https:') {
      const agent = proxy ? tunnelFor(proxy) : (secure ??= new https.Agent({ keepAlive: true, maxSockets: 16, secureContext: trust() }))
      return https.request({ host, port: url.port || 443, path: target, method, headers: { host: url.host, ...headers }, agent })
    }
    if (!proxy) return http.request({ host, port: url.port || 80, path: target, method, headers: { host: url.host, ...headers }, agent: plain })
    return http.request({
      host: proxy.hostname, port: proxy.port || 80, path: `http://${url.host}${target}`, method,
      headers: { host: url.host, ...headers, ...proxyAuth(proxy) }, agent: plain
    })
  }

  return {
    async send(input) {
      const { proxy } = await router.route(input.url)
      const via = proxy ? `proxy ${proxy.host}` : 'direct'
      return new Promise<SendOutput>((ok, no) => {
        let connected = false
        let done = false
        let timer: ReturnType<typeof setTimeout> | undefined
        if (input.signal?.aborted) return no(coded('SS_ABORTED', '已取消'))
        const req = open(input, proxy)
        const patience = input.timeouts.response + ((input.body?.length ?? 0) / SLOWEST) * 1000
        const finish = (run: () => void) => {
          if (done) return
          done = true
          clearTimeout(timer)
          input.signal?.removeEventListener('abort', abort)
          run()
        }
        const fail = (e: unknown) => finish(() => { no(e); req.destroy() })
        const arm = () => {
          clearTimeout(timer)
          if (done) return
          timer = connected
            ? setTimeout(() => fail(coded('SS_RESPONSE_TIMEOUT', `连上了，但 ${Math.round(patience)} 毫秒没有回应`)), patience)
            : setTimeout(() => fail(coded('SS_CONNECT_TIMEOUT', `${input.timeouts.connect} 毫秒没连上`)), input.timeouts.connect)
        }
        const abort = () => fail(coded('SS_ABORTED', '已取消'))
        input.signal?.addEventListener('abort', abort)
        arm()
        const onConnected = () => { connected = true; arm() }
        req.once('socket', (s) => {
          if (!s.connecting) onConnected()
          else s.once(input.url.protocol === 'https:' ? 'secureConnect' : 'connect', onConnected)
        })
        req.once('error', (e) => fail(proxy && !connected && (e as { code?: string }).code !== 'SS_PROXY' && input.url.protocol === 'http:' ? proxyFailed(proxy, e) : e))
        req.once('response', (res) => {
          onConnected()
          const parts: Buffer[] = []
          const { sink } = input
          const streaming = sink !== undefined && res.statusCode! >= 200 && res.statusCode! < 300
          if (streaming && input.onHead) {
            try {
              input.onHead({ status: res.statusCode!, headers: res.headers })
            } catch (e) {
              return fail(e)
            }
          }
          let writing: Promise<void> = Promise.resolve()
          res.on('data', (d: Buffer) => {
            if (!streaming) {
              parts.push(d)
              return arm()
            }
            const wrote = sink(d)
            if (!wrote) return arm()
            // 写盘慢的时候先别收，也别把这段时间算成对方没回应。
            res.pause()
            clearTimeout(timer)
            writing = wrote.then(() => { if (!done) { arm(); res.resume() } })
            writing.catch(fail)
          })
          res.once('aborted', () => fail(coded('ECONNRESET', '回到一半断开了')))
          res.once('error', fail)
          res.once('end', () => {
            if (!res.complete) return fail(coded('ECONNRESET', '回到一半断开了'))
            writing.then(() => finish(() => ok({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts), via })), fail)
          })
        })
        const { body } = input
        if (!body) return void req.end()
        let at = 0
        const next = () => {
          if (done) return
          if (at >= body.length) return void req.end()
          const slice = body.subarray(at, at + SLICE)
          at += slice.length
          req.write(slice, (e) => {
            if (e || done) return
            arm()
            input.onSent?.(at)
            next()
          })
        }
        next()
      })
    },
    close() {
      plain.destroy()
      secure?.destroy()
      for (const t of tunnels.values()) t.destroy()
    }
  }
}
