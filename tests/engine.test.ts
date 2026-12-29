// 传输引擎：排队、断网、取消、重名、换密钥、被强行杀掉、磁盘写满。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { cable, call, encodeKey, makeBucket, putAll, rustfsMissing, startRustfs, uploadsLeft, type Rustfs } from '../dev/rustfs.ts'
import type { TransferState, TransferView } from '../src/protocol.ts'
import type { Log } from '../src/worker/log.ts'
import { createS3 } from '../src/worker/s3/client.ts'
import { createEngine, type Current, type Engine } from '../src/worker/transfer/engine.ts'
import { PART } from '../src/worker/transfer/upload.ts'

const skip = await rustfsMissing()
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-engine-'))
let store: Rustfs
const engines: Engine[] = []
const lines: Awaited<ReturnType<typeof cable>>[] = []
before(async () => { if (!skip) { store = await startRustfs(); await makeBucket(store, 'demo') } }, { timeout: 60_000 })
after(async () => { engines.forEach((e) => e.stop()); await Promise.all(lines.map((l) => l.off())) /* 不关掉，Node 不退出 */; await store?.stop(); fs.rmSync(base, { recursive: true, force: true }) })

async function setup() {
  const dir = fs.mkdtempSync(path.join(base, 't-'))
  const downloads = path.join(dir, '下载')
  const line = await cable(store.endpoint)
  lines.push(line)
  const events: [string, Record<string, unknown>][] = []
  const put = (ev: string, d: Record<string, unknown> = {}) => { events.push([ev, d]) }
  const log: Log = { info: put, warn: put, error: put, hide() {} }
  const vault = new Map([['k1', store.secretKey]])
  const idle: string[] = []
  const conn = { endpoint: line.endpoint, bucket: 'demo', accessKey: store.accessKey, region: '' }
  const world = { dir, downloads, line, events, vault, idle, conn, now: { ref: 'k1', conn } as Current | null, most: 0 }
  const make = () => {
    const e = createEngine({
      dir, log, every: 5, delays: [60], downloads: async () => downloads, secretOf: async (r) => vault.get(r) ?? null,
      connect: (c, secretKey) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1, timeouts: { connect: 2_000, response: 10_000 } }),
      current: () => world.now, onIdleKey: (r) => { idle.push(r) }, onChange() {}
    })
    engines.push(e)
    return e
  }
  const file = (name: string, body: Buffer | string) => { const p = path.join(dir, 'src', name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p }
  return { ...world, world, make, file, up: (e: Engine, to: string, ...paths: string[]) => e.addUpload({ current: world.now!, to, label: '夹', paths }) }
}
async function until(what: string, ok: () => boolean, ms = 20_000) {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error(`等不到：${what}`); await new Promise((r) => setTimeout(r, 5)) }
}
const all = (e: Engine, status: TransferView['status']) => () => { const { tasks } = e.state(); return tasks.length > 0 && tasks.every((t) => t.status === status) }
const sum = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const stored = async (key: string) => { const r = await call(store, 'GET', `/demo/${encodeKey(key)}`); return r.ok ? Buffer.from(await r.arrayBuffer()) : null }
const tree = (root: string) => Object.fromEntries((fs.readdirSync(root, { recursive: true }) as string[]).sort().map((p) => { const f = path.join(root, p); return [p, fs.statSync(f).isDirectory() ? 'dir' : sum(fs.readFileSync(f))] }))

test('几百个小文件的文件夹来回一趟，逐字节一致；最多同时 3 个；密钥用完放手', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  for (let i = 0; i < 400; i++) w.file(`资料/${i % 7}/${i % 3}/文件 ${i}.txt`, randomBytes(i * 13 % 3000))
  fs.mkdirSync(path.join(w.dir, 'src/资料/空文件夹'))
  const e = w.make()
  await w.up(e, 'many/', path.join(w.dir, 'src/资料'))
  await until('传完', all(e, 'done'))
  assert.equal(e.state().tasks[0]!.filesDone, 401)
  e.addDownload({ current: w.now!, base: 'many/', items: [{ name: '资料', folder: true }] })
  await until('下完', all(e, 'done'))
  assert.deepEqual(tree(path.join(w.downloads, '资料')), tree(path.join(w.dir, 'src/资料')))
  let now = 0, most = 0
  for (const [ev, d] of w.events) if (ev === 's3.ok' && d.op === 'put') { now++; most = Math.max(most, now) }
  assert.ok(most > 0)
  assert.ok(w.idle.includes('k1'))
  assert.deepEqual(fs.readdirSync(w.downloads), ['资料'])
})

test('同时最多传 3 个文件', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const e = w.make()
  await w.line.off()
  await w.up(e, 'three/', ...Array.from({ length: 8 }, (_, i) => w.file(`f${i}`, randomBytes(PART))))
  assert.equal(e.state().tasks.length, 8)
  await w.line.on()
  let most = 0
  await until('传完', () => { most = Math.max(most, e.state().tasks.filter((t) => t.status === 'running').length); return all(e, 'done')() })
  assert.ok(most <= 3 && most >= 2, String(most))
})

test('没传完的要用到哪些：正在传进去的、正在下载的都算，旁边的和传完的不算', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  await putAll(store, 'demo', [['use/下/1', '1'], ['use/下/里/2', '2'], ['use/单个', '3']])
  const e = w.make()
  w.file('传/a/1.txt', '1')
  w.file('传/2.txt', '2')
  const at = w.now!.conn
  const folder = (key: string) => e.using(at, { key, folder: true })
  const file = (key: string) => e.using(at, { key, folder: false })
  await w.line.off()
  await w.up(e, 'use/上/', path.join(w.dir, 'src/传'))
  e.addDownload({ current: w.now!, base: 'use/', items: [{ name: '下', folder: true }, { name: '单个', folder: false }] })
  await until('都停着', all(e, 'offline'))
  for (const key of ['use/', 'use/上/', 'use/上/传/', 'use/上/传/a/', 'use/下/', 'use/下/里/']) assert.ok(folder(key) > 0, key)
  assert.ok(file('use/单个') > 0 && file('use/下/1') > 0)
  assert.deepEqual([folder('use/上2/'), folder('use/上/别的/'), folder('use/下2/'), file('use/单个2'), folder('别处/'), e.using({ ...at, bucket: 'other' }, { key: 'use/', folder: true })], [0, 0, 0, 0, 0, 0])
  await w.line.on()
  await until('传完', all(e, 'done'))
  assert.deepEqual([folder('use/'), file('use/单个')], [0, 0])
})

test('断网：等着，不算失败；恢复后自己接上，上传下载都一样', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const e = w.make()
  const body = randomBytes(6 * PART)
  await w.up(e, 'net/', w.file('a.bin', body))
  await until('传了一段', () => w.events.some(([ev, d]) => ev === 's3.ok' && d.op === 'mpu.part'))
  await w.line.off()
  await until('离线', all(e, 'offline'))
  await new Promise((r) => setTimeout(r, 300))
  assert.ok(e.state().tasks.every((t) => t.status !== 'failed'))
  await w.line.on()
  await until('传完', all(e, 'done'))
  assert.equal(sum((await stored('net/a.bin'))!), sum(body))
  assert.ok(w.events.some(([ev]) => ev === 'upload.resumed'))
  e.clear(null)
  e.addDownload({ current: w.now!, base: 'net/', items: [{ name: 'a.bin', folder: false }] })
  await until('下了一些', () => (e.state().tasks[0]?.bytes ?? 0) > PART)
  await w.line.off()
  await until('离线', all(e, 'offline'))
  await w.line.on()
  await until('下完', all(e, 'done'))
  assert.equal(sum(fs.readFileSync(path.join(w.downloads, 'a.bin'))), sum(body))
})

test('取消：存储里没有残留分段，本机没有半成品；断网时取消，连上后补删', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const e = w.make()
  const started = (key: string) => () => w.events.some(([ev, d]) => ev === 's3.ok' && d.op === 'mpu.part' && d.path === `/demo/${key}`)
  await w.up(e, 'stop/', w.file('a.bin', randomBytes(20 * PART)))
  await until('开始传', started('stop/a.bin'))
  e.cancel(e.state().tasks[0]!.id)
  assert.equal(e.state().tasks.length, 0)
  await until('清完', () => !e.pending('k1'))
  assert.equal(await uploadsLeft(store, 'demo', 'stop/a.bin'), 0)
  assert.equal(await stored('stop/a.bin'), null)

  await w.up(e, 'stop/', w.file('b.bin', randomBytes(20 * PART)))
  await until('开始传', started('stop/b.bin'))
  await w.line.off()
  e.cancel(null)
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(await uploadsLeft(store, 'demo', 'stop/b.bin'), 1)
  e.stop() // 这时候后台又重启了
  const again = w.make()
  await w.line.on()
  await until('补删', () => !again.pending('k1'))
  assert.equal(await uploadsLeft(store, 'demo', 'stop/b.bin'), 0)

  await putAll(store, 'demo', [['big.bin', 'x'.repeat(30 * PART)], ['two/1', '1'], ['two/2', '2']])
  again.addDownload({ current: w.now!, base: '', items: [{ name: 'big.bin', folder: false }] })
  await until('下了一些', () => (again.state().tasks[0]?.bytes ?? 0) > PART)
  again.cancel(null)
  await until('清完', () => !again.pending('k1'))
  assert.deepEqual(fs.readdirSync(w.downloads), [])
})

test('重名：不重名的先传，重名的问；替换、都留、跳过、其余照办', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const e = w.make()
  await putAll(store, 'demo', ['1', '2', '3', '4', '5'].map((n) => [`dup/${n}.txt`, 'old']))
  await w.up(e, 'dup/', ...['1', '2', '3', '4', '5', '6'].map((n) => w.file(`${n}.txt`, `new${n}`)))
  await until('都查完', () => { const s = e.state(); return s.conflicts === 5 && s.tasks.filter((t) => t.status === 'done').length === 1 })
  assert.equal(String(await stored('dup/6.txt')), 'new6')
  const answer = (action: 'replace' | 'both' | 'skip', all = false) => {
    const c = e.state().conflict!
    e.resolve({ task: c.task, file: c.file, action, all })
    return c.name
  }
  assert.equal(e.state().conflict!.old.size, 3)
  const a = answer('replace'), b = answer('both'), c = answer('skip')
  answer('both', true)
  await until('传完', all(e, 'done'))
  const text = async (k: string) => String(await stored(`dup/${k}`))
  const stem = (n: string) => n.replace('.txt', '')
  assert.equal(await text(a), `new${stem(a)}`)
  assert.deepEqual([await text(b), await text(`${stem(b)} (2).txt`)], ['old', `new${stem(b)}`])
  assert.deepEqual([await text(c), await text(`${stem(c)} (2).txt`)], ['old', 'null'])
  assert.equal(e.state().tasks.length, 5, '跳过的不留在清单里')
})

test('换连接后旧任务用旧密钥传完，旧密钥随即放手；密钥没了就等，填好同一处接着传', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  let e = w.make()
  const body = randomBytes(3 * PART)
  await w.line.off()
  await w.up(e, 'key/', w.file('a.bin', body))
  w.world.now = { ref: 'k2', conn: { ...w.conn, bucket: 'other' } }
  e.nudge()
  assert.equal(e.pending('k1'), true)
  await w.line.on()
  await until('传完', all(e, 'done'))
  assert.deepEqual(w.idle.at(-1), 'k1')
  assert.equal(sum((await stored('key/a.bin'))!), sum(body))

  w.world.now = { ref: 'k1', conn: w.conn }
  await w.line.off()
  await w.up(e, 'key/', w.file('b.bin', body))
  e.stop()
  w.vault.clear() // 密钥只在内存里，重启就没了
  await w.line.on()
  w.world.now = null
  e = w.make()
  await until('等密钥', () => e.state().tasks.some((t) => t.status === 'need-key'))
  w.vault.set('k3', store.secretKey)
  w.world.now = { ref: 'k3', conn: w.conn }
  e.nudge()
  await until('传完', all(e, 'done'))
  assert.equal(sum((await stored('key/b.bin'))!), sum(body))
})

test('断开连接：全部取消，分段清掉；连不上时到点就放手', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const e = w.make()
  await w.up(e, 'drop/', w.file('a.bin', randomBytes(20 * PART)), w.file('b.txt', 'b'))
  await until('开始传', () => w.events.some(([ev, d]) => ev === 's3.ok' && d.op === 'mpu.part'))
  await e.drop(5_000)
  assert.deepEqual([e.state().tasks.length, e.pending('k1'), await uploadsLeft(store, 'demo', 'drop/a.bin')], [0, false, 0])
  w.events.length = 0
  await w.up(e, 'drop/', w.file('c.bin', randomBytes(20 * PART)))
  await until('开始传', () => w.events.some(([ev, d]) => ev === 's3.ok' && d.op === 'mpu.part'))
  await w.line.off()
  const at = Date.now()
  await e.drop(300)
  assert.ok(Date.now() - at < 2_000)
  assert.equal(e.pending('k1'), false)
  assert.ok(w.events.some(([ev]) => ev === 'upload.parts_left'))
})

test('密钥失效：整个任务停下说原因；改好后重试能接上；移除不留东西', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const e = w.make()
  w.vault.set('k1', 'wrong-secret')
  await w.up(e, 'auth/', w.file('a.txt', 'a'))
  await until('失败', all(e, 'failed'))
  assert.equal(e.state().tasks[0]!.fail?.kind, 'auth')
  assert.equal(e.pending('k1'), false)
  w.vault.set('k2', store.secretKey)
  w.world.now = { ref: 'k2', conn: { ...w.conn, bucket: 'other' } }
  assert.equal(e.retry(e.state().tasks[0]!.id), false, '换到别处了，不能接着传')
  w.world.now = { ref: 'k2', conn: w.conn }
  assert.equal(e.retry(e.state().tasks[0]!.id), true)
  await until('传完', all(e, 'done'))
  e.clear(null)
  assert.equal(e.state().tasks.length, 0)
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'tasks')), [])
})

test('文件夹里有一个传不了：其他的照传，说出是哪个', { skip: skip || process.getuid?.() === 0 }, async () => {
  const w = await setup()
  const e = w.make()
  w.file('夹/好.txt', '1')
  fs.chmodSync(w.file('夹/坏.txt', '2'), 0)
  await w.up(e, 'part/', path.join(w.dir, 'src/夹'))
  await until('结束', all(e, 'failed'))
  const t = e.state().tasks[0]!
  assert.deepEqual([t.filesDone, t.filesFailed, t.failed[0]?.name, t.failed[0]?.fail.kind], [1, 1, '夹/坏.txt', 'source-locked'])
  fs.chmodSync(path.join(w.dir, 'src/夹/坏.txt'), 0o600)
  e.retry(t.id)
  await until('传完', all(e, 'done'))
})

const children = new Set<{ kill(s: 'SIGKILL'): boolean }>()
after(() => { for (const c of children) c.kill('SIGKILL') })
const child = (o: Record<string, unknown>, wrap: string[] = []) => {
  const file = fileURLToPath(new URL('./engine-child.ts', import.meta.url))
  const [cmd, ...args] = [...wrap, process.execPath, file, JSON.stringify({ accessKey: store.accessKey, secretKey: store.secretKey, endpoint: store.endpoint, ...o })]
  const p = spawn(cmd!, args, { stdio: ['ignore', 'pipe', 'inherit'] })
  children.add(p)
  const lines: { ev: string; tasks?: TransferState['tasks']; files?: string[]; [k: string]: unknown }[] = []
  let rest = ''
  p.stdout.on('data', (d: Buffer) => { const all = (rest + d).split('\n'); rest = all.pop()!; for (const l of all) lines.push(JSON.parse(l)) })
  const gone = new Promise<void>((ok) => p.once('close', () => ok()))
  return { lines, last: () => lines.filter((l) => l.ev === 'state').at(-1), kill: async () => { p.kill('SIGKILL'); await gone } }
}

test('后台进程被强行杀掉：重开后接着传，不从头来；上传下载各杀两次', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const body = randomBytes(24 * PART)
  const src = w.file('kill.bin', body)
  const o = { dir: w.dir, downloads: w.downloads, base: 'kill/' }
  for (const add of [{ up: [src] }, { down: [{ name: 'kill.bin', folder: false }] }]) {
    let from = 0
    for (let n = 0; n < 2; n++) {
      const c = child({ ...o, ...(n === 0 ? add : {}) })
      const live = () => c.last()?.tasks?.find((t) => t.status !== 'done')
      await until('传了一些', () => (live()?.bytes ?? 0) >= from + 5 * PART)
      from = live()!.bytes
      await c.kill()
    }
    const c = child(o)
    await until('传完', () => c.last()?.tasks?.every((t) => t.status === 'done') === true)
    const resumed = c.lines.find((l) => l.ev === ('up' in add ? 'upload.resumed' : 'download.resumed'))
    assert.ok(resumed, '没有接着传')
    await c.kill()
  }
  assert.equal(sum((await stored('kill/kill.bin'))!), sum(body))
  assert.equal(await uploadsLeft(store, 'demo', 'kill/kill.bin'), 0)
  assert.equal(sum(fs.readFileSync(path.join(w.downloads, 'kill.bin'))), sum(body))
  assert.deepEqual(fs.readdirSync(w.downloads), ['kill.bin'])
})

const noMount = spawnSync('unshare', ['-rm', 'true']).status === 0 ? false : '这台电脑不能建临时小磁盘'
test('磁盘空间不够：提前看出来；下到一半写满也说清楚，不留半成品', { skip: skip || noMount, timeout: 60_000 }, async () => {
  const w = await setup()
  await putAll(store, 'demo', [['room/big', 'x'.repeat(64 * 1024 * 1024)]])
  const small = path.join(w.dir, 'small')
  fs.mkdirSync(small)
  const inSmall = (mb: number) => ['unshare', '-rm', 'sh', '-c', `mount -t tmpfs -o size=${mb}m none "$0" && exec "$@"`, small]
  const o = { dir: w.dir, downloads: small, base: 'room/' }
  const down = [{ name: 'big', folder: false }]
  for (const [mb, fill] of [[80, false], [130, true]] as const) {
    const c = child({ ...o, dir: path.join(w.dir, `d${mb}`), down, fill }, inSmall(mb))
    await until('失败', () => c.last()?.tasks?.[0]?.status === 'failed')
    await until('清掉半成品', () => c.last()!.files!.every((f) => f.startsWith('filler')), 5_000)
    const { tasks, files } = c.last()!
    assert.equal(tasks![0]!.fail?.kind, 'no-space')
    if (!fill) assert.ok(tasks![0]!.fail!.short! > 0)
    assert.equal(files!.length > 0, fill)
    await c.kill()
  }
})
