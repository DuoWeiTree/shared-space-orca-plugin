import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import net, { type AddressInfo } from 'node:net'
import { after, test } from 'node:test'
import { errorCode } from '../src/worker/log.ts'
import { createSender } from '../src/worker/net/request.ts'
import type { Router } from '../src/worker/net/route.ts'

const servers: net.Server[] = []
const sockets = new Set<net.Socket>()
after(() => { for (const s of sockets) s.destroy(); for (const s of servers) s.close() })
async function listen(s: net.Server): Promise<number> {
  servers.push(s)
  s.on('connection', (c) => { sockets.add(c); c.on('error', () => {}) })
  await new Promise<void>((ok) => s.listen(0, '127.0.0.1', () => ok()))
  return (s.address() as AddressInfo).port
}
const direct: Router = { route: async () => ({ proxy: null, why: 'test' }), reset() {} }
const via = (url: string): Router => ({ route: async () => ({ proxy: new URL(url), why: 'test' }), reset() {} })
const quick = { connect: 400, response: 400 }
const get = (router: Router, url: string) => createSender(router).send({ url: new URL(url), method: 'GET', headers: { 'x-a': '1' }, timeouts: quick })
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e) => errorCode(e))

test('直连：状态、头、内容、路径原样', async () => {
  const port = await listen(http.createServer((q, r) => { r.setHeader('x-b', '2'); r.statusCode = 404; r.end(`${q.url} ${q.headers['x-a']}`) }))
  const a = await get(direct, `http://127.0.0.1:${port}/a%2Fb/%E4%B8%AD?x=%20`)
  assert.equal(a.status, 404)
  assert.equal(a.headers['x-b'], '2')
  assert.equal(a.body.toString(), '/a%2Fb/%E4%B8%AD?x=%20 1')
  assert.equal(a.via, 'direct')
})

test('连不上、连上不回话、回到一半断开，三种错误码分得开', async () => {
  const hang = await listen(net.createServer())
  const half = await listen(net.createServer((c) => { c.write('HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nabc'); setTimeout(() => c.destroy(), 30) }))
  assert.equal(await codeOf(get(direct, 'http://127.0.0.1:1/')), 'ECONNREFUSED')
  assert.equal(await codeOf(get(direct, `http://127.0.0.1:${hang}/`)), 'SS_RESPONSE_TIMEOUT')
  assert.equal(await codeOf(get(direct, `http://127.0.0.1:${half}/`)), 'ECONNRESET')
})

test('回得很慢但一直有数据，不算超时；中途停住才算', async () => {
  const slow = await listen(http.createServer((_q, r) => { let n = 0; const t = setInterval(() => { r.write('x'); if (++n === 5) { clearInterval(t); r.end() } }, 150) }))
  assert.equal((await get(direct, `http://127.0.0.1:${slow}/`)).body.length, 5)
  const stall = await listen(http.createServer((_q, r) => { r.write('x') }))
  assert.equal(await codeOf(get(direct, `http://127.0.0.1:${stall}/`)), 'SS_RESPONSE_TIMEOUT')
})

test('http 经代理：发完整地址，带代理口令', async () => {
  const port = await listen(http.createServer((q, r) => r.end(`${q.url} ${q.headers.host} ${q.headers['proxy-authorization']}`)))
  const a = await get(via(`http://u:p@127.0.0.1:${port}`), 'http://files.example.test/k?y=1')
  assert.equal(a.body.toString(), `http://files.example.test/k?y=1 files.example.test Basic ${Buffer.from('u:p').toString('base64')}`)
  assert.equal(a.via, `proxy 127.0.0.1:${port}`)
})

test('https 经代理：用 CONNECT；代理拒绝和代理连不上都算代理的问题', async () => {
  const seen: string[] = []
  const p = http.createServer()
  p.on('connect', (q, s) => { seen.push(q.url ?? ''); s.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n') })
  const port = await listen(p)
  assert.equal(await codeOf(get(via(`http://127.0.0.1:${port}`), 'https://files.example.test/')), 'SS_PROXY')
  assert.deepEqual(seen, ['files.example.test:443'])
  const e = await get(via('http://127.0.0.1:1'), 'https://files.example.test/').catch((x) => x)
  assert.equal(e.code, 'SS_PROXY')
  assert.equal(e.cause.code, 'ECONNREFUSED')
  assert.equal(await codeOf(get(via('http://127.0.0.1:1'), 'http://files.example.test/')), 'SS_PROXY')
})

test('对着 http 服务说 https，能认出来', async () => {
  const port = await listen(http.createServer((_q, r) => r.end()))
  const code = await codeOf(get(direct, `https://127.0.0.1:${port}/`))
  assert.match(String(code), /^(EPROTO|ERR_SSL_.*|ECONNRESET)$/)
})

test('调用方取消后立即停', async () => {
  const hang = await listen(net.createServer())
  const c = new AbortController()
  const p = createSender(direct).send({ url: new URL(`http://127.0.0.1:${hang}/`), method: 'GET', headers: {}, timeouts: { connect: 9000, response: 9000 }, signal: c.signal })
  setTimeout(() => c.abort(), 20)
  assert.equal(await codeOf(p), 'SS_ABORTED')
})

test('自签证书：不认的给出证书错误码；经代理的加密连接也一样', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-tls-'))
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c')])
  if (made.status !== 0) return t.skip('没有 openssl')
  const port = await listen(https.createServer({ key: fs.readFileSync(path.join(dir, 'k')), cert: fs.readFileSync(path.join(dir, 'c')) }, (_q, r) => r.end('ok')))
  assert.match(String(await codeOf(get(direct, `https://localhost:${port}/`))), /SELF_SIGNED/)
  const p = http.createServer()
  p.on('connect', (_q, s: net.Socket) => {
    const up = net.connect(port, '127.0.0.1', () => { s.write('HTTP/1.1 200 OK\r\n\r\n'); up.pipe(s); s.pipe(up) })
    up.on('error', () => s.destroy()); s.on('error', () => up.destroy())
  })
  const proxyPort = await listen(p)
  assert.match(String(await codeOf(get(via(`http://127.0.0.1:${proxyPort}`), `https://localhost:${port}/`))), /SELF_SIGNED/)
})
