// AI 用的命令：真的脚本、真的后台、真的 RustFS。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fakeOrca } from '../dev/fake-orca.ts'
import { makeBucket, putAll, rustfsMissing, startRustfs, type Rustfs } from '../dev/rustfs.ts'
import activate, { deactivate } from '../src/worker.ts'

const skip = await rustfsMissing()
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-agent-'))
const link = path.join(home, 'agent/link')
const scripts = path.resolve(import.meta.dirname, '../skills/orca-shared-space/scripts')
const PWSH = process.env.PWSH // 指向 pwsh 就连 PowerShell 版一起测
let store: Rustfs
const o = fakeOrca()

type Out = { code: number | null; out: string; err: string }
const exec = (cmd: string, args: string[], env = {}) => new Promise<Out>((ok, no) => {
  const c = spawn(cmd, args, { cwd: os.tmpdir(), env: { ...process.env, SHARED_SPACE_ORCA_HOME: home, http_proxy: 'http://127.0.0.1:9', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  let err = ''
  c.stdout.setEncoding('utf8').on('data', (d) => { out += d })
  c.stderr.setEncoding('utf8').on('data', (d) => { err += d })
  c.once('error', no)
  c.once('close', (code) => ok({ code, out, err }))
})
const shells: [string, (...a: string[]) => Promise<Out>][] = [['sh', (...a) => exec('sh', [path.join(scripts, 'shared-space.sh'), ...a])]]
if (PWSH) shells.push(['pwsh', (...a) => exec(PWSH, ['-NoProfile', '-File', path.join(scripts, 'shared-space.ps1'), ...a])])
const until = async (ok: () => boolean) => { for (let i = 0; i < 300; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 20)) } assert.fail('等太久') }
const post = (o: { auth?: string; host?: string; method?: string; body?: string }) => new Promise<{ status: number; text: string }>((ok, no) => {
  const url = /url = "(.+)"/.exec(fs.readFileSync(link, 'utf8'))![1]!
  const r = http.request(url, { method: o.method ?? 'POST', headers: { ...(o.auth ? { authorization: o.auth } : {}), ...(o.host ? { host: o.host } : {}) } }, (res) => {
    let text = ''
    res.setEncoding('utf8').on('data', (d) => { text += d }).on('end', () => ok({ status: res.statusCode!, text }))
  })
  r.once('error', no)
  r.end(o.body ?? 'ls')
})

before(async () => {
  process.env.SHARED_SPACE_ORCA_HOME = home
  if (skip) return
  store = await startRustfs()
  await makeBucket(store, 'demo')
  await putAll(store, 'demo', [['资料 一/内/二.txt', '22'], ['资料 一/$(x) "引号" & %PATH%.txt', '333'], ['顶.txt', '1'], ['怪\u2028名.txt', '1'], ...Array.from({ length: 1200 }, (_, i): [string, string] => [`多/${String(i).padStart(4, '0')}`, ''])])
}, { timeout: 60_000 })
after(async () => { await deactivate(); await store?.stop() })

test('命令从没启动到断开走一遍', { skip, timeout: 60_000 }, async () => {
  for (const [name, sh] of shells) { const r = await sh('ls'); assert.deepEqual([r.code, r.out], [3, ''], name); assert.ok(r.err) }

  activate(o.orca)
  await until(() => fs.existsSync(link))
  assert.equal(fs.statSync(link).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(link)).mode & 0o777, 0o700)
  // 没点过安装就什么都不放；点了才放，没有 .claude 的电脑也不替用户新建
  const [agents, claude] = ['.agents', '.claude'].map((d) => path.join(home, d))
  assert.deepEqual([agents, claude].map((d) => fs.existsSync(d!)), [false, false])
  assert.equal((await o.request('conn.get', { locale: 'zh-CN' })).skill.install, null)
  const on = await o.request('skill.set', { install: true })
  assert.deepEqual([on.install, on.places], [true, [{ path: path.join(agents!, 'skills/orca-shared-space'), fail: null }]])
  assert.ok(fs.readlinkSync(on.places[0].path).endsWith('/skills/orca-shared-space'))
  assert.equal(fs.existsSync(claude!), false)
  assert.deepEqual(o.posts.filter((p) => p.event === 'skill.changed').map((p) => p.payload), [on])
  for (const [name, sh] of shells) {
    const r = await sh('ls')
    assert.deepEqual([r.code, r.out], [1, ''], name)
    assert.match(r.err, /还没有连接/)
  }

  const saved = await o.request('conn.save', { endpoint: store.endpoint, bucket: 'demo', accessKey: store.accessKey, secretKey: store.secretKey, region: '', name: '资料库', startFolder: '' })
  assert.equal(saved.ok, true)
  let said = ''
  for (const [name, sh] of shells) {
    const top = await sh('ls')
    assert.deepEqual([top.code, top.err], [0, ''], name)
    const lines = top.out.trimEnd().split(/\r?\n/)
    assert.deepEqual(lines.map((l) => l.split('\t')[0]), ['多/', '资料 一/', '"怪\\u2028名.txt"', '顶.txt'])
    assert.match(lines[3]!, /^顶\.txt\t1\t\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    for (const p of ['资料 一', '资料 一/', '/资料 一/']) {
      const r = await sh('ls', p)
      assert.deepEqual(r.out.trimEnd().split(/\r?\n/).map((l) => l.split('\t').slice(0, 2)), [['内/'], ['$(x) "引号" & %PATH%.txt', '3']], `${name} ${p}`)
    }
    assert.equal((await sh('ls', '多')).out.trimEnd().split('\n').length, 1200, '超过一页也列全')
    const none = await sh('ls', '没有这个')
    assert.deepEqual([none.code, none.out], [0, ''])
    assert.match(none.err, /空的/)
    for (const bad of [[], ['rm', 'x'], ['ls', 'a', 'b'], ['upload', '/a'], ['upload', '--to', 'x'], ['download'], ['download', '--force', 'x'], ['status', 'a', 'b']]) { const r = await sh(...bad); assert.deepEqual([r.code, r.out], [1, ''], bad.join(' ')); assert.match(r.err, /ls \[文件夹\]/) }
    said += [top, none].map((r) => r.out + r.err).join('')
  }

  // 只认本机本人
  const pass = /Bearer ([0-9a-f]+)/.exec(fs.readFileSync(link, 'utf8'))![1]!
  assert.equal(pass.length, 64)
  assert.equal((await post({})).status, 401)
  assert.equal((await post({ auth: `Bearer ${pass.slice(1)}0` })).status, 401)
  assert.equal((await post({ auth: `Bearer ${pass}`, host: 'evil.example' })).status, 401)
  assert.equal((await post({ auth: `Bearer ${pass}`, method: 'GET' })).status, 405)
  assert.equal((await post({ auth: `Bearer ${pass}`, body: 'x'.repeat(100_000) })).status, 413)
  assert.equal((await post({ auth: `Bearer ${pass}` })).status, 200)

  // 存储坏了：说人话，退出码 1，日志里有原因
  await store.stop()
  const down = await shells[0]![1]('ls')
  assert.deepEqual([down.code, down.out], [1, ''])
  assert.ok(down.err)

  const logs = o.logs.join('\n')
  for (const secret of [pass, store.secretKey]) assert.ok(!(logs + said).includes(secret))
  assert.match(logs, /"ev":"agent\.refused"/)
  assert.match(logs, /"ev":"agent\.command","cmd":"ls","args":\["资料 一\/"\],"is":"done","ms":\d+/)
  assert.match(logs, /"ev":"agent\.command_failed".*"code":"/)

  await deactivate()
  assert.equal(fs.existsSync(link), false)
  assert.equal(fs.existsSync(path.join(home, '.agents')), false, '停用时连自己新建的空文件夹一起收走')
  assert.equal(fs.readFileSync(path.join(home, 'ai-skill.json'), 'utf8'), '{"install": true}\n', '选择还记着')
  assert.equal((await shells[0]![1]('ls')).code, 3)

  // 后台被强行结束后留下的旧地址
  fs.writeFileSync(link, 'url = "http://127.0.0.1:9/"\nheader = "Authorization: Bearer 00"\n')
  for (const [name, sh] of shells) { const r = await sh('ls'); assert.deepEqual([r.code, r.out], [3, ''], name); assert.ok(r.err) }
})
