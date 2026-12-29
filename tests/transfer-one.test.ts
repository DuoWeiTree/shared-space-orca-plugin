// 传一个文件：对着真的 RustFS，中间放一根能掐断的线。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { cable, call, encodeKey, gate, makeBucket, putAll, rustfsMissing, startRustfs, uploadsLeft, type Rustfs } from '../dev/rustfs.ts'
import type { Log } from '../src/worker/log.ts'
import { createS3, S3Error } from '../src/worker/s3/client.ts'
import { objects, type Found, type Objects } from '../src/worker/s3/objects.ts'
import { downloadFile, halfOf } from '../src/worker/transfer/download.ts'
import { findConflicts, planDownload, planUpload } from '../src/worker/transfer/plan.ts'
import { Ask, failOf, type Step } from '../src/worker/transfer/step.ts'
import type { Task, TaskFile } from '../src/worker/transfer/types.ts'
import { PART, partSizeFor, uploadFile } from '../src/worker/transfer/upload.ts'

const skip = await rustfsMissing()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-one-'))
const events: [string, Record<string, unknown>][] = []
const put = (ev: string, d: Record<string, unknown> = {}) => { events.push([ev, d]) }
const log: Log = { info: put, warn: put, error: put, hide() {} }
let store: Rustfs
let line: Awaited<ReturnType<typeof cable>>
const s3For = (endpoint: string) => createS3({ endpoint, accessKey: store.accessKey, secretKey: store.secretKey, bucket: 'demo', region: '', router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1, timeouts: { connect: 2_000, response: 10_000 } })
let o: Objects
before(async () => { if (!skip) { store = await startRustfs(); await makeBucket(store, 'demo'); line = await cable(store.endpoint); o = objects(s3For(line.endpoint)) } }, { timeout: 60_000 })
after(async () => { await line?.off(); await store?.stop(); fs.rmSync(dir, { recursive: true, force: true }) })

let n = 0
const taskOf = (d: 'up' | 'down', file: TaskFile): Task => ({
  id: `t${++n}`, at: 0, dir: d, kind: 'file', name: file.rel, conn: { ref: '', endpoint: '', bucket: '', accessKey: '', region: '' }, remote: '', label: '',
  sources: [], root: null, inbox: null, phase: 'ready', files: [file], links: 0, fail: null
})
const step = (d: 'up' | 'down', file: TaskFile, over: Partial<Step> = {}): Step => ({
  task: taskOf(d, file), i: 0, file, o, signal: new AbortController().signal, log, platform: process.platform,
  save: (set) => { Object.assign(file, set) }, savePart: (i, e) => { file.upload!.etags[i] = e }, progress() {}, ...over
})
const up = (key: string, body: Buffer | null, over: Partial<TaskFile> = {}): TaskFile => {
  const local = path.join(dir, `src-${++n}`)
  if (body) fs.writeFileSync(local, body)
  const st = body ? fs.statSync(local) : { size: 0, mtimeMs: 0 }
  return { rel: key, key, local, size: st.size, mtime: st.mtimeMs, state: 'todo', mode: 'new', ...over }
}
const down = (key: string, size: number, name = `out-${++n}`): TaskFile => ({ rel: key, key, local: path.join(dir, name), size, mtime: 0, state: 'todo' })
const stored = async (key: string) => { const r = await call(store, 'GET', `/demo/${encodeKey(key)}`); assert.equal(r.status, 200, key); return Buffer.from(await r.arrayBuffer()) }
const sum = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const kind = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof Ask ? 'ask' : failOf(e).kind))

test('每段多大：超过 9000 段就加大', () => {
  assert.equal(partSizeFor(1), PART)
  assert.equal(partSizeFor(9_000 * PART), PART)
  assert.equal(partSizeFor(9_000 * PART + 1), 2 * PART)
})

for (const size of [0, 1, PART, PART + 1, 3 * PART + 12345]) {
  test(`${size} 字节：上传再下载，逐字节一致`, { skip, timeout: 60_000 }, async () => {
    const body = randomBytes(size)
    const seen: number[] = []
    const f = up(`round/${size}.bin`, body)
    await uploadFile(step('up', f, { progress: (b) => seen.push(b) }))
    assert.equal(sum(await stored(f.key)), sum(body))
    if (size) assert.equal(seen.at(-1), size)
    const got = await downloadFile(step('down', down(f.key, size)))
    assert.equal(sum(fs.readFileSync(got)), sum(body))
    assert.equal(await uploadsLeft(store, 'demo', f.key), 0)
  })
}

test('传到一半断网：只补没传的段', { skip, timeout: 60_000 }, async () => {
  const body = randomBytes(5 * PART)
  const f = up('cut/up.bin', body)
  let saved = 0
  const s = step('up', f)
  await assert.rejects(uploadFile({ ...s, savePart: (i, e) => { s.savePart(i, e); if (++saved === 2) void line.off() } }))
  await line.on()
  const have = f.upload!.etags.filter(Boolean).length
  assert.ok(have >= 2 && have < 5, String(have))
  events.length = 0
  await uploadFile(s)
  assert.equal(events.filter(([e, d]) => e === 's3.ok' && d.op === 'mpu.part').length, 5 - have)
  assert.equal(sum(await stored(f.key)), sum(body))
})

test('收尾时存储说「正好有别的操作撞上」：撤掉旧的分段，整个重传，不去问人', { skip, timeout: 60_000 }, async () => {
  let hit = 0
  const front = await gate(store.endpoint, (q) => (q.method === 'POST' && q.url!.includes('uploadId=') && hit++ === 0 ? [409, '<Error><Code>ConditionalRequestConflict</Code></Error>'] : null))
  try {
    const body = randomBytes(PART + 5)
    const f = up('conflict/a.bin', body)
    await uploadFile(step('up', f, { o: objects(s3For(front.endpoint)) }))
    assert.equal(hit, 2)
    assert.equal(sum(await stored(f.key)), sum(body))
    assert.equal(await uploadsLeft(store, 'demo', f.key), 0)
  } finally { front.close() }
})

test('分段失败重试：一段被存储报错、一段传到一半断开，只重传这两段，都留痕', { skip, timeout: 60_000 }, async () => {
  const tries = new Map<string, number>()
  const front = http.createServer((q, r) => {
    const part = new URL(q.url!, 'http://x').searchParams.get('partNumber')
    const nth = (tries.get(part ?? '') ?? 0) + 1
    if (part) tries.set(part, nth)
    if (part === '2' && nth === 1) { q.resume(); q.on('end', () => r.writeHead(503).end('<Error><Code>SlowDown</Code></Error>')); return }
    if (part === '3' && nth === 1) { q.once('data', () => q.socket.destroy()); q.on('error', () => {}); return }
    const to = http.request({ host: '127.0.0.1', port: new URL(store.endpoint).port, method: q.method, path: q.url, headers: q.headers }, (a) => { r.writeHead(a.statusCode!, a.headers); a.pipe(r) })
    to.on('error', () => r.destroy())
    q.pipe(to)
  })
  await new Promise<void>((ok) => front.listen(0, '127.0.0.1', () => ok()))
  try {
    const body = randomBytes(4 * PART + 7)
    const f = up('retry/part.bin', body)
    events.length = 0
    await uploadFile(step('up', f, { o: objects(s3For(`http://127.0.0.1:${(front.address() as AddressInfo).port}`)) }))
    assert.deepEqual([...tries].sort(), [['1', 1], ['2', 2], ['3', 2], ['4', 1], ['5', 1]])
    assert.equal(sum(await stored(f.key)), sum(body))
    const of = (ev: string) => events.filter(([e, d]) => e === ev && d.op === 'mpu.part')
    assert.equal(of('s3.failed').length, 2)
    assert.equal(of('s3.recovered').length, 2)
    assert.ok(of('s3.failed').some(([, d]) => d.status === 503 && d.code === 'SlowDown'))
    assert.ok(of('s3.failed').every(([, d]) => d.code && typeof d.ms === 'number'))
  } finally { front.closeAllConnections(); front.close() }
})

test('原文件变了：续传时从头来，旧分段清掉；传的途中变了也一样；一直在变就报错', { skip, timeout: 60_000 }, async () => {
  const f = up('change/a.bin', randomBytes(2 * PART))
  const s = step('up', f)
  const stop = new AbortController()
  await assert.rejects(uploadFile({ ...s, signal: stop.signal, savePart: (i, e) => { s.savePart(i, e); stop.abort() } }))
  const oldId = f.upload!.id
  const fresh = randomBytes(2 * PART + 5)
  fs.writeFileSync(f.local, fresh)
  await uploadFile(s)
  assert.notEqual(f.upload!.id, oldId)
  assert.equal(sum(await stored(f.key)), sum(fresh))
  assert.equal(await uploadsLeft(store, 'demo', f.key), 0)

  const g = up('change/b.bin', randomBytes(2 * PART))
  const last = randomBytes(2 * PART)
  let once = false
  const t = step('up', g)
  await uploadFile({ ...t, savePart: (i, e) => { t.savePart(i, e); if (!once) { once = true; fs.writeFileSync(g.local, last); fs.utimesSync(g.local, 1, 1) } } })
  assert.equal(sum(await stored(g.key)), sum(last))

  const h = up('change/c.bin', randomBytes(2 * PART))
  let tick = 10
  const u = step('up', h)
  assert.equal(await kind(uploadFile({ ...u, savePart: (i, e) => { u.savePart(i, e); fs.utimesSync(h.local, ++tick, tick) } })), 'changing')
  assert.equal(await o.stat(h.key), null, '变来变去的文件不能传上去')
})

test('原文件没了、没权限：说得清', { skip }, async () => {
  assert.equal(await kind(uploadFile(step('up', up('x', null)))), 'source-gone')
  const f = up('x', Buffer.from('x'))
  fs.chmodSync(f.local, 0)
  if (process.getuid?.() !== 0) assert.equal(await kind(uploadFile(step('up', f))), 'source-locked')
})

test('传的途中出现同名：问人；选替换就盖掉，两个都留就换名，分段的也一样', { skip, timeout: 60_000 }, async () => {
  for (const size of [3, PART + 3]) {
    const body = randomBytes(size)
    const f = up(`same/${size}.txt`, body)
    await putAll(store, 'demo', [[f.key, '别人的']])
    const s = step('up', f)
    assert.equal(await kind(uploadFile(s)), 'ask')
    assert.equal((await stored(f.key)).toString(), '别人的')
    f.mode = 'both'
    await uploadFile(s)
    assert.equal(f.key, `same/${size} (2).txt`)
    assert.equal(sum(await stored(f.key)), sum(body))
    assert.equal(await uploadsLeft(store, 'demo', `same/${size}.txt`), 0)
    const g = up(`same/${size}.txt`, body)
    const t = step('up', g)
    assert.equal(await kind(uploadFile(t)), 'ask')
    g.mode = 'replace'
    events.length = 0
    await uploadFile(t)
    assert.equal(events.filter(([, d]) => d.op === 'mpu.part').length, 0, '问之前传好的分段不用再传')
    assert.equal(sum(await stored(g.key)), sum(body))
  }
})

test('传成功了但回答丢了：不重复传，也不当成重名去问人', { skip, timeout: 60_000 }, async () => {
  const lost = new S3Error('timeout', 'ETIMEDOUT')
  const f = up('lost/small', Buffer.from('abc'))
  await assert.rejects(uploadFile(step('up', f, { o: { ...o, put: async (...a) => { await o.put(...a); throw lost } } })))
  await uploadFile(step('up', f))
  const g = up('lost/big', randomBytes(PART + 1))
  await assert.rejects(uploadFile(step('up', g, { o: { ...o, complete: async (...a) => { await o.complete(...a); throw lost } } })))
  events.length = 0
  await uploadFile(step('up', g))
  assert.equal(events.filter(([, d]) => d.op === 'mpu.part' || d.op === 'mpu.begin').length, 0)
  assert.equal((await o.stat('lost/big'))?.size, PART + 1)
})

test('存储把分段清掉了：从头再传', { skip, timeout: 60_000 }, async () => {
  const body = randomBytes(PART + 1)
  const f = up('swept/a', body)
  const s = step('up', f)
  const stop = new AbortController()
  await assert.rejects(uploadFile({ ...s, signal: stop.signal, savePart: (i, e) => { s.savePart(i, e); stop.abort() } }))
  await o.abort(f.key, f.upload!.id)
  await uploadFile(s)
  assert.equal(sum(await stored(f.key)), sum(body))
})

test('下到一半断网：从断的地方接着下；存储里换了内容就从头下', { skip, timeout: 60_000 }, async () => {
  const body = randomBytes(6 * PART)
  const src = up('cut/down.bin', body)
  await uploadFile(step('up', src))
  const cutAt = async (f: TaskFile) => {
    const s = step('down', f)
    await assert.rejects(downloadFile({ ...s, progress: (b) => { if (b > 2 * PART) void line.off() } }))
    await line.on().catch(() => {})
    assert.ok(f.got! > 2 * PART && f.got! < body.length, String(f.got))
    return s
  }
  const f = down(src.key, body.length)
  const s = await cutAt(f)
  events.length = 0
  assert.equal(sum(fs.readFileSync(await downloadFile(s))), sum(body))
  const got = events.filter(([e, d]) => e === 's3.ok' && d.op === 'get')
  assert.deepEqual([got.length, got[0]![1].status], [1, 206])

  const g = down(src.key, body.length)
  const t = await cutAt(g)
  const next = randomBytes(3 * PART)
  await uploadFile(step('up', up(src.key, next, { mode: 'replace' })))
  assert.equal(sum(fs.readFileSync(await downloadFile(t))), sum(next))
})

test('下载不盖掉已有的文件，不支持硬链接时也一样；不留半成品', { skip, timeout: 60_000 }, async () => {
  await putAll(store, 'demo', [['keep.txt', 'new']])
  const link = fs.promises.link
  for (const broken of [false, true]) {
    const home = fs.mkdtempSync(path.join(dir, 'keep-'))
    fs.writeFileSync(path.join(home, 'keep.txt'), 'mine')
    if (broken) fs.promises.link = async () => { throw Object.assign(new Error('no'), { code: 'EPERM' }) }
    try {
      for (const want of ['keep (2).txt', 'keep (3).txt']) {
        const f = { ...down('keep.txt', 3), local: path.join(home, 'keep.txt') }
        assert.equal(await downloadFile(step('down', f)), path.join(home, want))
        assert.equal(fs.readFileSync(path.join(home, want), 'utf8'), 'new')
      }
    } finally { fs.promises.link = link }
    assert.equal(fs.readFileSync(path.join(home, 'keep.txt'), 'utf8'), 'mine')
    assert.deepEqual(fs.readdirSync(home).sort(), ['keep (2).txt', 'keep (3).txt', 'keep.txt'])
  }
})

test('改名改到一半被停掉：认出已经改好的，不会多出一份', { skip }, async () => {
  await putAll(store, 'demo', [['land.txt', 'abc']])
  const home = fs.mkdtempSync(path.join(dir, 'land-'))
  const f = { ...down('land.txt', 3), local: path.join(home, 'land.txt'), got: 3, etag: '"x"', landing: path.join(home, 'land.txt') }
  const s = step('down', f)
  fs.writeFileSync(halfOf(s.task, 0), 'abc')
  fs.linkSync(halfOf(s.task, 0), f.local)
  assert.equal(await downloadFile(s), f.local)
  assert.deepEqual(fs.readdirSync(home), ['land.txt'])
})

test('存储里已经没有了', { skip }, async () => { assert.equal(await kind(downloadFile(step('down', down('nope', 3)))), 'gone') })

test('清点上传：里面的链接和特殊文件跳过并计数，直接选中的链接照传，空文件夹留住', { skip: skip || process.platform === 'win32' }, async () => {
  const src = fs.mkdtempSync(path.join(dir, 'tree-'))
  fs.mkdirSync(path.join(src, 'a/空'), { recursive: true })
  fs.writeFileSync(path.join(src, 'a/1'), '1')
  fs.symlinkSync('/etc/hostname', path.join(src, 'a/link'))
  fs.symlinkSync('..', path.join(src, 'a/loop'))
  fs.symlinkSync(path.join(src, 'a/1'), path.join(src, 'direct'))
  const t = { ...taskOf('up', up('x', null)), remote: 'tree/', sources: [{ path: path.join(src, 'a'), rel: 'a' }, { path: path.join(src, 'direct'), rel: 'direct' }] }
  const d = { signal: new AbortController().signal, platform: process.platform, log }
  const { files, links } = await planUpload(t, d)
  assert.deepEqual([files.map((f) => f.key).sort(), links], [['tree/a/1', 'tree/a/空/', 'tree/direct'], 2])

  const s3 = s3For(line.endpoint)
  assert.equal((await findConflicts(files, 'tree/', s3, o)).size, 0)
  await putAll(store, 'demo', [['tree/a/1', 'old'], ['tree/direct', 'old!']])
  const hits = await findConflicts(files, 'tree/', s3, o)
  assert.deepEqual([...hits].map(([i, x]) => [files[i]!.rel, x.size]).sort(), [['a/1', 3], ['direct', 4]])
  const many = Array.from({ length: 30 }, (_, i) => ({ ...up(`tree/${i}`, null), rel: String(i) }))
  await putAll(store, 'demo', [['tree/7', 'x']])
  assert.deepEqual([...(await findConflicts(many, 'tree/', s3, o)).keys()], [7])
})

test('清点下载：再坏的名字也只落在新建的文件夹里', { skip }, async () => {
  const names = ['ok.txt', 'a\\b', '夹/空/', '夹/一']
  await putAll(store, 'demo', names.map((k) => [`evil/${k}`, k.endsWith('/') ? '' : 'z']))
  const downloads = path.join(dir, '下载')
  fs.mkdirSync(path.join(downloads, 'evil'), { recursive: true })
  const t: Task = { ...taskOf('down', down('evil/', 0)), kind: 'folder', name: 'evil', remote: 'evil/' }
  const { root, files } = await planDownload(t, { o, downloads, signal: new AbortController().signal, platform: process.platform })
  assert.equal(root, path.join(downloads, 'evil (2)'))
  assert.equal(files.length, 4)
  for (const f of files) assert.ok(f.local.startsWith(root + path.sep), f.local)
  // 这个版本的 RustFS 不收这些名字，别的存储可能会有。
  const bad = ['../../etc/x', '/etc/passwd', 'x//y', '..', './a', '..\\..\\b', 'C:\\x', 'A', 'a', 'a.', 'CON']
  const fake = { ...o, walk: async function* () { yield bad.map((k): Found => [k, 1, 0, '']) } }
  for (const platform of ['linux', 'win32', 'darwin']) {
    const r = await planDownload({ ...t, name: '../..' }, { o: fake, downloads, signal: new AbortController().signal, platform })
    assert.equal(path.dirname(r.root!), downloads)
    for (const f of r.files) assert.ok(f.local.startsWith(r.root + path.sep), f.local)
    assert.equal(new Set(r.files.map((f) => f.local.toLowerCase())).size, bad.length - (platform === 'linux' ? 1 : 0))
  }
  const plan = (id: string, kindName: 'file' | 'folder') => planDownload({ ...t, kind: kindName, remote: id }, { o, downloads, signal: new AbortController().signal, platform: 'linux' })
  assert.equal(await kind(plan('没有/', 'folder')), 'gone')
  assert.equal(await kind(plan('没有', 'file')), 'gone')
})
