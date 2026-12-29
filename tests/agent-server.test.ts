// 端口服务的上限和停用。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { serveAgent, type Answer } from '../src/worker/agent/server.ts'

const until = async (ok: () => boolean) => { for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)) } assert.fail('等太久') }
async function setup(run: (args: string[], signal: AbortSignal) => Promise<Answer>, limit?: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-server-'))
  const events: string[] = []
  const put = (ev: string) => { events.push(ev) }
  const stop = serveAgent({ dir, log: { info: put, warn: put, error: put, hide() {} }, run, ...(limit ? { limit } : {}), bodyWait: 300 })
  await until(() => fs.existsSync(path.join(dir, 'link')))
  const conf = fs.readFileSync(path.join(dir, 'link'), 'utf8')
  const url = new URL(/url = "(.+)"/.exec(conf)![1]!)
  const auth = /Authorization: (.+)"/.exec(conf)![1]!
  const ask = (body = 'x') => {
    let req!: http.ClientRequest
    const answer = new Promise<{ status: number; text: string }>((ok, no) => {
      req = http.request(url, { method: 'POST', headers: { authorization: auth }, agent: false }, (res) => { let text = ''; res.setEncoding('utf8').on('data', (d) => { text += d }).on('end', () => ok({ status: res.statusCode!, text })) })
      req.once('error', no)
      req.end(body)
    })
    return { answer, req }
  }
  return { stop, url, auth, ask, events }
}

test('停用时，等着的命令马上得到答复', async () => {
  let started = 0
  const s = await setup(() => { started++; return new Promise(() => {}) })
  const waiting = [s.ask(), s.ask(), s.ask()].map((x) => x.answer)
  await until(() => started === 3)
  const at = Date.now()
  await s.stop()
  assert.ok(Date.now() - at < 1000, `${Date.now() - at}`)
  for (const r of await Promise.all(waiting)) assert.equal(r.status, 503)
  await assert.rejects(s.ask().answer)
})
test('有连接赖着不走，停用也不会被拖住', async () => {
  const s = await setup(async () => ({ is: 'done', text: '' }))
  const idle = net.connect(Number(s.url.port), '127.0.0.1').on('error', () => {})
  await new Promise((r) => idle.once('connect', r))
  const at = Date.now()
  await s.stop()
  assert.ok(Date.now() - at < 1000, `${Date.now() - at}`)
  idle.destroy()
})
test('同时进行的有上限：多出来的马上拒绝，走了一个就能再进', async () => {
  const open: ((a: Answer) => void)[] = []
  const s = await setup((_, signal) => new Promise((ok) => { open.push(ok); signal.addEventListener('abort', () => ok({ is: 'done', text: '' })) }), 2)
  const a = s.ask()
  const b = s.ask()
  await until(() => open.length === 2)
  assert.equal((await s.ask().answer).status, 429)
  open[0]!({ is: 'done', text: '好' })
  assert.equal((await a.answer).text, '好')
  const c = s.ask()
  await until(() => open.length === 3)
  // 命令那头被掐断：位置要让出来
  b.answer.catch(() => {})
  b.req.destroy()
  await until(() => { if (open.length < 4) s.ask().answer.catch(() => {}); return open.length >= 4 })
  for (const ok of open) ok({ is: 'running', text: '中' })
  assert.deepEqual(await c.answer, { status: 202, text: '中' })
  await s.stop()
})
test('内容迟迟不发完的，不会一直占着', async () => {
  const s = await setup(async () => ({ is: 'done', text: '' }), 1)
  const slow = net.connect(Number(s.url.port), '127.0.0.1').on('error', () => {})
  slow.write(`POST / HTTP/1.1\r\nHost: ${s.url.host}\r\nAuthorization: ${s.auth}\r\nContent-Length: 10\r\n\r\nab`)
  await new Promise((r) => slow.once('close', r))
  assert.equal((await s.ask().answer).status, 200)
  await s.stop()
})
