// 在普通浏览器里跑面板：面板用真的页面，后台用真的代码，只有 Orca 是替身。
// 单独运行：node dev/serve.ts [端口]，数据放在临时目录，不碰真的设置。
import fs from 'node:fs'
import http from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fakeOrca } from './fake-orca.ts'

const PANEL = path.resolve(import.meta.dirname, '../src')
const TYPES: Record<string, string> = { '.html': 'text/html', '.css': 'text/css', '.ts': 'text/javascript' }

// 替身只实现面板用到的部分，并照 Orca 的规矩限制消息大小。__fault 供截图时制造少见的情况。
const SHIM = `
  const on = {}
  window.__fault = null
  window.__calls = []
  window.__refused = 0
  const times = []
  window.orca = {
    locale: new URLSearchParams(location.search).get('locale') ?? 'zh-CN',
    on: () => ({ dispose() {} }),
    plugin: {
      on(ev, cb) { (on[ev] ??= []).push(cb); return { dispose() {} } },
      async request(name, input) {
        window.__calls.push(name)
        const made = await window.__fault?.(name, input)
        if (made instanceof Error) throw made
        if (made !== undefined && made !== null) return made
        // 和 Orca 一样，每 10 秒最多 120 条。
        const now = Date.now()
        while (times.length && now - times[0] >= 10000) times.shift()
        if (times.length >= 120) { window.__refused++; throw Object.assign(new Error('rate_limited'), { code: 'rate_limited', retryAfterMs: times[0] + 10000 - now }) }
        times.push(now)
        const body = JSON.stringify({ name, input })
        if (new TextEncoder().encode(body).length > 65536) throw Object.assign(new Error('too_large'), { code: 'too_large' })
        const r = await (await fetch('/rpc', { method: 'POST', body })).json()
        if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code })
        return r.output
      }
    }
  }
  window.__emit = (ev, payload) => (on[ev] ?? []).forEach((cb) => cb(payload))
  new EventSource('/events').onmessage = (m) => { const { event, payload } = JSON.parse(m.data); window.__emit(event, payload) }
  document.documentElement.className = new URLSearchParams(location.search).get('theme') ?? 'light'`

export async function serve(options: { port?: number; vault?: Map<string, string>; home: string; protection?: 'os-keyring' | 'unavailable' }) {
  process.env.SHARED_SPACE_ORCA_HOME = options.home
  const worker = await import('../src/worker.ts')
  const start = () => {
    const f = fakeOrca(vault)
    if (protection) f.setProtection(protection)
    f.onPost = (event, payload) => { for (const r of listeners) r.write(`data: ${JSON.stringify({ event, payload })}\n\n`) }
    worker.default(f.orca)
    return f
  }
  const vault = options.vault ?? new Map<string, string>()
  let protection = options.protection
  const listeners = new Set<http.ServerResponse>()
  let fake = start()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x')
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(':\n\n')
      listeners.add(res)
      res.on('close', () => listeners.delete(res))
      return
    }
    if (url.pathname === '/rpc') {
      let body = ''
      for await (const c of req) body += c
      const { name, input } = JSON.parse(body)
      const answer = await fake.request(name, input).then((output) => ({ output }), (e: Error & { code?: string }) => ({ error: { code: e.code ?? 'action_failed', message: e.message } }))
      return void res.end(JSON.stringify(answer))
    }
    const file = path.join(PANEL, path.normalize(url.pathname))
    if (!file.startsWith(PANEL) || !TYPES[path.extname(file)] || !fs.existsSync(file)) return void res.writeHead(404).end('没有')
    let text = fs.readFileSync(file, 'utf8')
    if (file.endsWith('.ts')) text = stripTypeScriptTypes(text)
    if (file.endsWith('.html')) text = text.replace('<head>', `<head><script>${SHIM}</script>`)
    res.writeHead(200, { 'content-type': `${TYPES[path.extname(file)]}; charset=utf-8`, 'cache-control': 'no-store' }).end(text)
  })
  await new Promise<void>((ok) => server.listen(options.port ?? 0, '127.0.0.1', ok))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin, url: `${origin}/panel/panel.html`, vault, fake: () => fake,
    /** 换一个新的后台进程，设置和密钥还在。 */
    restart(next: { protection?: 'os-keyring' | 'unavailable' } = {}) { worker.deactivate(); protection = next.protection ?? protection; fake = start() },
    async close() { worker.deactivate(); for (const r of listeners) r.end(); server.closeAllConnections(); await new Promise((ok) => server.close(ok)) }
  }
}

if (import.meta.main) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-serve-'))
  const s = await serve({ port: Number(process.argv[2] ?? 3190), home })
  console.log(`${s.url}\n数据：${home}`)
}
