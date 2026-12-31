// AI 发起的上传和下载：命令层对着真的引擎和真的 RustFS。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { cable, call, encodeKey, makeBucket, putAll, rustfsMissing, startRustfs, type Rustfs } from '../dev/rustfs.ts'
import { copyPathOf } from '../src/panel/format.ts'
import type { Active, Connection } from '../src/worker/connection.ts'
import { createCommands } from '../src/worker/agent/commands.ts'
import type { Log } from '../src/worker/log.ts'
import { createS3 } from '../src/worker/s3/client.ts'
import { createEngine, type Engine } from '../src/worker/transfer/engine.ts'
import { PART } from '../src/worker/transfer/upload.ts'

const skip = await rustfsMissing()
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-at-')))
let store: Rustfs
const engines: Engine[] = []
const lines: Awaited<ReturnType<typeof cable>>[] = []
before(async () => { if (!skip) { store = await startRustfs(); await makeBucket(store, 'demo') } }, { timeout: 60_000 })
after(async () => { engines.forEach((e) => e.stop()); await Promise.all(lines.map((l) => l.off())); await store?.stop(); fs.rmSync(base, { recursive: true, force: true }) })

async function setup(o: { wait?: number; start?: string; endpoint?: string; platform?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(base, 't-'))
  const line = o.endpoint ? { endpoint: o.endpoint } as Awaited<ReturnType<typeof cable>> : await cable(store.endpoint)
  if (!o.endpoint) lines.push(line)
  const events: [string, Record<string, unknown>][] = []
  const put = (ev: string, d: Record<string, unknown> = {}) => { events.push([ev, d]) }
  const log: Log = { info: put, warn: put, error: put, hide() {} }
  const conn = { endpoint: line.endpoint, bucket: 'demo', accessKey: store?.accessKey ?? 'k', region: '', name: '', startFolder: '' }
  const connect = (c: { endpoint: string; bucket: string; accessKey: string; region: string }, secretKey: string) =>
    createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1, timeouts: { connect: 2_000, response: 10_000 } })
  const active: Active = { ref: 'k1', conn, s3: connect(conn, store?.secretKey ?? 's'), rev: 1, base: o.start ?? '' }
  const connection = { active: () => active, report() {}, state: () => ({ phase: 'connected', fail: null, conn }) } as unknown as Connection
  const world = { busy: '' }
  const make = () => {
    const engine = createEngine({ dir: path.join(dir, 'transfer'), log, ...(o.platform ? { platform: o.platform } : {}), every: 5, delays: [60], downloads: async () => path.join(dir, '下载'), secretOf: async () => store?.secretKey ?? 's', connect, current: () => ({ ref: 'k1', conn }), onIdleKey() {}, onChange() {} })
    engines.push(engine)
    const run = createCommands({ connection, engine, log, platform: process.platform, busy: (_, k) => world.busy !== '' && k.startsWith(world.busy), downloads: async () => path.join(dir, '下载'), wait: o.wait ?? 20_000 })
    return { engine, run: (...a: string[]) => run(a, new AbortController().signal) }
  }
  const file = (name: string, body: Buffer | string = name) => { const p = path.join(dir, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p }
  return { dir, line, events, world, file, make, ...make() }
}
const sum = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const stored = async (key: string) => { const r = await call(store, 'GET', `/demo/${encodeKey(key)}`); return r.ok ? Buffer.from(await r.arrayBuffer()) : null }
const until = async (what: string, ok: () => boolean) => { for (const end = Date.now() + 20_000; !ok();) { if (Date.now() > end) throw new Error(`等不到：${what}`); await new Promise((r) => setTimeout(r, 5)) } }
const idOf = (text: string) => /编号 (\w+)/.exec(text)![1]!

test('文件和文件夹一起上传，再下载到指定位置，逐字节一致；说清放在哪', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ start: '组/' })
  const long = '很长的名字'.repeat(15) + '.txt' // 接近系统上限
  w.file('甲 乙/内/一 "引号".txt', randomBytes(3000))
  w.file(`甲 乙/${long}`)
  fs.mkdirSync(path.join(w.dir, '甲 乙/空'))
  const up = await w.run('upload', '--to', '收/件', path.join(w.dir, '甲 乙'), w.file('单个.txt'))
  assert.equal(up.is, 'done', up.text)
  assert.match(up.text, /4 项[\s\S]*「收\/件」/)
  assert.equal(String(await stored('组/收/件/单个.txt')), '单个.txt')
  assert.equal(w.engine.state().tasks.length, 1, '一条命令在面板里是一个任务')
  const out = path.join(w.dir, '取 回')
  fs.mkdirSync(out)
  const down = await w.run('download', '--to', out, '收/件/甲 乙')
  assert.equal(down.is, 'done', down.text)
  assert.ok(down.text.includes(path.join(out, '甲 乙')))
  const list = (d: string) => (fs.readdirSync(d, { recursive: true }) as string[]).sort().map((p) => [p, fs.statSync(path.join(d, p)).isDirectory() ? '' : sum(fs.readFileSync(path.join(d, p)))])
  assert.deepEqual(list(path.join(out, '甲 乙')), list(path.join(w.dir, '甲 乙')))
  assert.equal((await w.run('download', '收/件/单个.txt')).is, 'done')
  assert.deepEqual(fs.readdirSync(path.join(w.dir, '下载')), ['单个.txt'], '不写 --to 就存到「下载」')
  const all = await w.run('status')
  assert.equal(all.text.split('\n').length, 3)
})

test('从面板复制的路径原样能用：开头的桶名和起始文件夹对得上；和里面的文件夹分不清时不猜', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ start: '复制/组/' })
  await putAll(store, 'demo', [['复制/组/收/一.txt', '1'], ['复制/组/顶.txt', '2'], ['复制/别处/x.txt', '3']])
  const names = async (...a: string[]) => { const r = await w.run('ls', ...a); assert.equal(r.is, 'done', r.text); return r.text.split('\n').map((l) => l.split('\t')[0]) }
  for (const p of ['demo/复制/组', 'demo/复制/组/', '/demo/复制/组', '.']) assert.deepEqual(await names(p), ['收/', '顶.txt'], p)
  assert.deepEqual(await names('demo/复制/组/收'), ['一.txt'])
  const got = await w.run('download', '--to', w.dir, copyPathOf({ bucket: 'demo', startFolder: '复制/组' }, '收/', '一.txt'))
  assert.equal(got.is, 'done', got.text)
  assert.equal(fs.readFileSync(path.join(w.dir, '一.txt'), 'utf8'), '1')
  assert.match((await w.run('download', '--to', w.dir, 'demo/复制/组')).text, /不能一次下载整个/)
  const up = await w.run('upload', '--to', 'demo/复制/组/收', w.file('新.txt'))
  assert.equal(up.is, 'done', up.text)
  assert.equal(String(await stored('复制/组/收/新.txt')), '新.txt')
  assert.equal(await stored('复制/组/demo/复制/组/收/新.txt'), null, '不能在里面又建一个和桶同名的文件夹')
  assert.match((await w.run('download', '--to', w.dir, 'demo/复制/别处/x.txt')).text, /没有这个文件/, '起始文件夹外面的够不着')

  await putAll(store, 'demo', [['复制/组/demo/复制/组/真.txt', '4']])
  for (const a of [['ls', 'demo/复制/组'], ['download', '--to', w.dir, 'demo/复制/组/顶.txt'], ['upload', '--to', 'demo/复制/组', w.file('再.txt')]]) {
    const r = await w.run(...a)
    assert.equal(r.is, 'failed')
    assert.match(r.text, /分不清/)
  }
  assert.deepEqual(await names('./demo/复制/组'), ['真.txt'])
  assert.deepEqual(await names('./收'), ['一.txt', '新.txt'])
})

test('上传时已有同名的：整个不开始，列出是哪些；文件和文件夹互相也算', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  await putAll(store, 'demo', [['占/a.txt', '原来的'], ['占/夹/x', '原来的'], ['占/反/x', '原来的'], ['占/正', '原来的']])
  w.file('夹/新')
  w.file('正/新')
  const r = await w.run('upload', '--to', '占', w.file('a.txt'), w.file('没有过.txt'), path.join(w.dir, '夹'), w.file('反'), path.join(w.dir, '正'))
  assert.equal(r.is, 'failed')
  for (const n of ['a.txt', '夹', '反', '正']) assert.ok(r.text.includes(`  ${n}`), n)
  assert.ok(!r.text.includes('没有过'))
  assert.equal(await stored('占/没有过.txt'), null)
  assert.equal(await stored('占/夹/新'), null)
  assert.equal(String(await stored('占/a.txt')), '原来的')
  assert.deepEqual(w.engine.state().tasks, [], '面板里不留东西')
  assert.ok(w.events.some(([ev, d]) => ev === 'transfer.name_taken' && d.code === 'SS_NAME_TAKEN'))
})

test('检查之后别人刚好放了同名的：不盖掉，停下请用户选；用户在面板里选了才动', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ wait: 0 })
  const r = await w.run('upload', '--to', '抢', w.file('大.bin', randomBytes(6 * PART)))
  assert.equal(r.is, 'running')
  const id = idOf(r.text)
  await until('开始传', () => w.events.some(([ev, d]) => ev === 's3.ok' && d.op === 'mpu.part'))
  await putAll(store, 'demo', [['抢/大.bin', '别人的']])
  await until('停下', () => w.engine.state().conflicts === 1)
  const s = await w.run('status', id)
  assert.equal(s.is, 'failed')
  assert.match(s.text, /没有覆盖[\s\S]*大\.bin/)
  assert.equal(String(await stored('抢/大.bin')), '别人的')
  w.engine.resolve({ task: id, file: 0, action: 'both', all: false })
  await until('传完', () => w.engine.state().tasks[0]!.status === 'done')
  assert.equal(String(await stored('抢/大.bin')), '别人的')
  assert.equal((await stored('抢/大 (2).bin'))!.length, 6 * PART)
})

test('下载时本机已有同名的不开始；开始以后才冒出来的，另取名字，不盖掉', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ wait: 0 })
  const body = randomBytes(6 * PART)
  await putAll(store, 'demo', [['取/a.txt', '新'], ['取/夹/b', '新']])
  await call(store, 'PUT', '/demo/' + encodeKey('取/大.bin'), body as unknown as string)
  const out = path.join(w.dir, 'out')
  w.file('out/a.txt', '原来的')
  fs.symlinkSync('/nowhere', path.join(out, '夹')) // 断掉的链接也算占着
  for (const what of ['取/a.txt', '取/夹/']) {
    const r = await w.run('download', '--to', out, what)
    const last = r.is === 'running' ? await (async () => { await until('结束', () => w.engine.ended(idOf(r.text)) !== null); return w.run('status', idOf(r.text)) })() : r
    assert.equal(last.is, 'failed')
    assert.ok(last.text.includes(path.join(out, what.split('/')[1]!)), last.text)
  }
  assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), '原来的')
  const r = await w.run('download', '--to', out, '取/大.bin')
  await until('下了一些', () => (w.engine.state().tasks[0]?.bytes ?? 0) > 0)
  fs.writeFileSync(path.join(out, '大.bin'), '刚冒出来的')
  await until('下完', () => w.engine.state().tasks[0]!.status === 'done')
  const done = await w.run('status', idOf(r.text))
  assert.ok(done.text.includes(path.join(out, '大 (2).bin')), done.text)
  assert.equal(fs.readFileSync(path.join(out, '大.bin'), 'utf8'), '刚冒出来的')
  assert.equal(sum(fs.readFileSync(path.join(out, '大 (2).bin'))), sum(body))
})

test('等不及传完：给编号，查得到进度；后台停掉再起来接着传；面板里能取消', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ wait: 200 })
  const body = randomBytes(8 * PART)
  const src = w.file('大.bin', body)
  await w.run('ls')
  await w.line.off()
  const r = await w.run('upload', '--to', '.', src)
  assert.equal(r.is, 'running')
  const id = idOf(r.text)
  let said = ''
  for (let i = 0; i < 20 && !/连不上存储/.test(said); i++) said = (await w.run('status', id)).text // 每次重试的间隙会显示「正在清点」
  assert.match(said, /连不上存储/)
  const twin = await w.run('upload', '--to', '.', src)
  assert.deepEqual([twin.is, twin.text.includes(id)], ['failed', true], '同一个再传一次，要指回原来那个')
  await w.line.on()
  await until('传了一段', () => w.events.some(([ev, d]) => ev === 's3.ok' && d.op === 'mpu.part'))
  w.engine.stop()
  const next = w.make()
  await until('接着传完', () => next.engine.state().tasks[0]?.status === 'done')
  assert.equal((await next.run('status', id)).is, 'done')
  assert.ok(w.events.some(([ev]) => ev === 'upload.resumed'))
  assert.equal(sum((await stored('大.bin'))!), sum(body))

  await w.line.off()
  const again = await next.run('upload', '--to', '二', src)
  next.engine.cancel(idOf(again.text))
  const gone = await next.run('status', idOf(again.text))
  assert.deepEqual([gone.is, /取消/.test(gone.text)], ['failed', true])
  assert.equal((await next.run('status', 'nothing')).is, 'failed')
  await w.line.on()
})

test('存储里的怪名字，下载不会跑到指定文件夹外面', { timeout: 60_000 }, async () => {
  // RustFS 不收这些名字，别的存储可能收，所以用假的。
  const keys = ['怪/夹/..\\..\\外.txt', '怪/夹/../../外2.txt', '怪/夹/con', '怪/夹/C:\\x', '怪/夹/a.', '怪/..\\单.txt']
  const server = http.createServer((q, r) => {
    const url = new URL(q.url!, 'http://x')
    const prefix = url.searchParams.get('prefix')
    if (prefix === null) return void r.writeHead(200, { etag: '"e"', 'content-length': '1' }).end('1')
    r.end(`<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>${keys.filter((k) => k.startsWith(prefix)).map((k) => `<Contents><Key>${encodeURIComponent(k)}</Key><Size>1</Size><LastModified>2026-01-01T00:00:00Z</LastModified><ETag>"e"</ETag></Contents>`).join('')}</ListBucketResult>`)
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  try {
    const w = await setup({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, platform: 'win32' })
    const out = path.join(w.dir, 'a/b')
    fs.mkdirSync(out, { recursive: true })
    for (const what of ['怪/夹', '怪/..\\单.txt']) { const r = await w.run('download', '--to', out, what); assert.equal(r.is, 'done', r.text) }
    assert.deepEqual(fs.readdirSync(path.join(w.dir, 'a')), ['b'])
    assert.deepEqual(fs.readdirSync(out).sort(), ['.._单.txt', '夹'])
    assert.deepEqual((fs.readdirSync(path.join(out, '夹'), { recursive: true }) as string[]).sort(), ['.._.._外.txt', 'C__x', '__', '__/__', '__/__/外2.txt', '_con', 'a_'].sort())
    for (const bad of ['../x', '怪/../..', '怪//夹', '.', '']) assert.equal((await w.run('download', '--to', out, bad)).is, 'failed', bad)
  } finally {
    server.close()
    server.closeAllConnections()
  }
})

test('不该开始的都不开始，说得出为什么', { skip, timeout: 60_000 }, async () => {
  const w = await setup()
  const a = w.file('a.txt')
  w.file('别处/a.txt')
  const cases: [string[], RegExp][] = [
    [['upload', '--to', '.', 'a.txt'], /完整路径/], [['upload', '--to', '.', '~/a.txt'], /完整路径/], [['upload', '--to', '.', a, path.join(w.dir, '没有')], /没有这个文件/],
    [['upload', '--to', '.', a, path.join(w.dir, '别处/a.txt')], /重名/], [['upload', '--to', '.', '/'], /整个磁盘/], [['upload', '--to', '.', '/dev/null'], /不是普通/], [['upload', '--to', '../x', a], /不能用这个路径/],
    [['download', '--to', 'out', 'x'], /完整路径/], [['download', '--to', path.join(w.dir, '没有'), 'x'], /没有这个文件夹/], [['download', '--to', a, 'x'], /不是文件夹/], [['download', '--to', w.dir, '没有这个'], /没有这个文件或文件夹/]
  ]
  for (const [args, why] of cases) { const r = await w.run(...args); assert.equal(r.is, 'failed', args.join(' ')); assert.match(r.text, why) }
  w.world.busy = '忙/'
  assert.match((await w.run('upload', '--to', '忙', a)).text, /改名或删除/)
  assert.deepEqual(w.engine.state().tasks, [])
})
