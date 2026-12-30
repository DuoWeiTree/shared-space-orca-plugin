// 面板交小文件、状态栏的字，和整个后台带传输走一遍。
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { crc32 } from 'node:zlib'
import { fakeOrca, type FakeOrca } from '../dev/fake-orca.ts'
import { call, encodeKey, makeBucket, putAll, rustfsMissing, startRustfs, type Rustfs } from '../dev/rustfs.ts'
import type { ConnState, DropItem, TransferState, ManageView, TransferView } from '../src/protocol.ts'
import activate, { deactivate } from '../src/worker.ts'
import type { Log } from '../src/worker/log.ts'
import { createStatusItem } from '../src/worker/status-bar.ts'
import type { Engine } from '../src/worker/transfer/engine.ts'
import { createInbox, DROP_LIMIT } from '../src/worker/transfer/inbox.ts'

const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
const BLOCK = 47 * 1024
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-inbox-'))
type File = { rel: string; body: Buffer }
const many = (n: number): File[] => [...Array.from({ length: n }, (_, i) => ({ rel: `夹/${i % 5}/文件 ${i}.txt`, body: randomBytes(i * 7 % 900) })), { rel: '夹/空的/', body: Buffer.alloc(0) }, { rel: '夹/大.bin', body: randomBytes(BLOCK * 3 + 5) }]
const itemsOf = (files: File[]): DropItem[] => files.map((f) => ({ rel: f.rel, size: f.body.length, mtime: 1_700_000_000_000 }))

function bench() {
  const dir = fs.mkdtempSync(path.join(base, 'i-'))
  const got: { id: string; sources: { path: string; rel: string }[] }[] = []
  const unread: string[] = []
  let n = 0
  const live = new Set<string>()
  const engine = {
    addReading: () => { const id = `t${++n}`; live.add(id); return id }, reading() {}, isReading: (id: string) => live.has(id), inboxes: () => new Set<string>(),
    received: (id: string, sources: { path: string; rel: string }[]) => { live.delete(id); got.push({ id, sources }) }, unread: (id: string) => { live.delete(id); unread.push(id) }
  } as unknown as Engine
  const inbox = createInbox({ dir, engine, log, patience: 80 })
  const begin = (count: number, bytes: number) => inbox.begin({ current: { ref: '', conn: { endpoint: '', bucket: '', accessKey: '', region: '' } }, to: '', label: '', name: 'x', kind: 'many', count, bytes })
  return { dir, inbox, got, unread, live, begin }
}

test('交过来的内容逐字节一致；少一块、错一块、对不上，都整批作废', () => {
  const files = many(300)
  const all = Buffer.concat(files.map((f) => f.body))
  const send = (b: ReturnType<typeof bench>, change: (chunks: Buffer[]) => Buffer[] = (c) => c, crc = crc32(all)) => {
    const id = b.begin(files.length, all.length)
    const items = itemsOf(files)
    b.inbox.items(id, items.slice(0, 100))
    b.inbox.items(id, items.slice(100))
    const chunks = []
    for (let at = 0; at < all.length; at += BLOCK) chunks.push(all.subarray(at, at + BLOCK))
    change(chunks).forEach((c, i) => b.inbox.chunk(id, i, c.toString('base64')))
    b.inbox.end(id, crc)
  }
  const ok = bench()
  send(ok)
  assert.equal(ok.got[0]!.sources.length, files.length)
  for (const [i, s] of ok.got[0]!.sources.entries()) {
    assert.equal(s.rel, files[i]!.rel)
    if (s.rel.endsWith('/')) assert.ok(fs.statSync(s.path).isDirectory())
    else assert.ok(fs.readFileSync(s.path).equals(files[i]!.body), s.rel)
  }
  assert.equal(fs.statSync(ok.got[0]!.sources[0]!.path).mtimeMs, 1_700_000_000_000)
  const bad: [string, (c: Buffer[]) => Buffer[], number?][] = [
    ['少最后一块', (c) => c.slice(0, -1)], ['改一个字节', (c) => [Buffer.from(c[0]!).fill(1, 0, 1), ...c.slice(1).map((x) => x)], crc32(all) ^ 1], ['多一块', (c) => [...c, Buffer.from('x')]]
  ]
  for (const [why, change, crc] of bad) {
    const b = bench()
    assert.throws(() => send(b, change, crc), why)
    assert.deepEqual([b.got.length, b.unread.length], [0, 1], why)
  }
})

test('走样的名字、超过 20 MB、顺序不对：不收', () => {
  for (const rel of ['../x', 'a/../../x', '/etc/x', 'a//b', '.', 'a/./b', '', 'a\0b']) {
    const b = bench()
    const id = b.begin(1, 1)
    assert.throws(() => b.inbox.items(id, [{ rel, size: 1, mtime: 0 }]), /./, JSON.stringify(rel))
    assert.equal(b.unread.length, 1)
  }
  const b = bench()
  assert.throws(() => b.begin(1, DROP_LIMIT + 1))
  b.begin(1, DROP_LIMIT)
  const id = b.begin(1, 3)
  b.inbox.items(id, [{ rel: 'a', size: 3, mtime: 0 }])
  assert.throws(() => b.inbox.chunk(id, 1, 'YWJj'))
  assert.throws(() => b.inbox.chunk(id, 0, 'YWJj'), /不收了/)
  b.inbox.stop()
})

test('停住不交、面板说不交了、中途取消：都不会当成传完', async () => {
  const b = bench()
  const [quiet, quit, cancelled] = [b.begin(1, 3), b.begin(1, 3), b.begin(1, 3)]
  b.inbox.abort(quit)
  b.live.delete(cancelled)
  assert.throws(() => b.inbox.items(cancelled, []), /不收了/)
  await new Promise((r) => setTimeout(r, 200))
  assert.deepEqual(b.unread, [quit, quiet])
  assert.equal(b.got.length, 0)
  fs.mkdirSync(path.join(b.dir, 'left'))
  b.inbox.sweep()
  assert.deepEqual(fs.readdirSync(b.dir), [])
})

test('状态栏：进度、等你选、重连中；没有任务恢复成连接状态', () => {
  const conn: ConnState = { rev: 1, phase: 'connected', conn: null, fail: null, attempt: 0, secretInMemoryOnly: false }
  const t = (id: string, status: TransferView['status'], bytes: number, total: number): TransferView => ({ id, dir: 'up', kind: 'file', name: id, remote: '', target: '', status, bytes, total, files: 1, filesDone: 0, filesFailed: 0, links: 0, fail: null, failed: [] })
  const item = createStatusItem()
  const text = (tasks: TransferView[], c = conn) => item(c, { tasks, conflicts: 0 }).text
  assert.equal(text([]), '')
  assert.equal(text([t('old', 'done', 9, 9), t('a', 'running', 42, 100)]), '传输 42%')
  assert.equal(text([t('a', 'done', 100, 100), t('b', 'running', 50, 100)]), '传输 75%', '先传完的也算在内')
  assert.equal(text([t('a', 'offline', 1, 2)]), '重连中')
  assert.equal(text([t('a', 'ask', 0, 2)]), '等你选')
  assert.equal(text([t('a', 'done', 1, 1), t('b', 'failed', 0, 1)]), '')
  assert.equal(text([t('a', 'running', 1, 2)], { ...conn, phase: 'failed' }), '要处理')
  const m: ManageView = { id: 'x', kind: 'delete', phase: 'running', step: 'delete', rev: 1, path: '', items: [{ name: 'a', folder: true }], count: 1, to: null, files: 5, bytes: 5, done: 2, percent: 40, fail: null, result: null }
  const both = (v: ManageView, tasks: TransferView[] = []) => item(conn, { tasks, conflicts: 0 }, v).text
  assert.deepEqual([both(m), both({ ...m, kind: 'rename', phase: 'stopped' }), both({ ...m, phase: 'confirm' }), both(m, [t('b', 'running', 50, 100)])], ['删除 40%', '等你选', '', '传输 50%'])
})

const skip = await rustfsMissing()
let store: Rustfs
before(async () => { if (!skip) { store = await startRustfs(); await makeBucket(store, 'demo') } }, { timeout: 60_000 })
after(async () => { deactivate(); await store?.stop(); fs.rmSync(base, { recursive: true, force: true }) })
const until = async (what: string, ok: () => Promise<boolean> | boolean) => { for (const end = Date.now() + 15_000; !(await ok());) { if (Date.now() > end) assert.fail(`等不到：${what}`); await new Promise((r) => setTimeout(r, 20)) } }
const stored = async (key: string) => { const r = await call(store, 'GET', `/demo/${encodeKey(key)}`); return r.ok ? Buffer.from(await r.arrayBuffer()) : null }

test('整个后台：拖入、选择窗口上传、下载、交到一半重启、断开时取消', { skip, timeout: 60_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(base, 'w-'))
  const downloads = path.join(home, '下载')
  const bin = path.join(home, 'bin')
  fs.mkdirSync(bin)
  fs.mkdirSync(path.join(home, 'cfg'))
  fs.writeFileSync(path.join(home, 'cfg/user-dirs.dirs'), `XDG_DOWNLOAD_DIR="${downloads}"\n`)
  const picked = path.join(home, '选中 的.txt')
  fs.writeFileSync(picked, 'picked')
  fs.writeFileSync(path.join(bin, 'zenity'), `#!/bin/sh\necho "${picked}"\n`, { mode: 0o755 })
  const old = { ...process.env }
  // 不碰真的桌面：没有会话总线，zenity 换成假的。
  Object.assign(process.env, { SHARED_SPACE_ORCA_HOME: path.join(home, 'data'), XDG_CONFIG_HOME: path.join(home, 'cfg'), PATH: `${bin}:${process.env.PATH}` })
  delete process.env.DBUS_SESSION_BUS_ADDRESS
  delete process.env.XDG_RUNTIME_DIR
  t.after(() => { deactivate(); process.env = old })

  const vault = new Map<string, string>()
  let o: FakeOrca = fakeOrca(vault)
  activate(o.orca)
  const tasks = async (): Promise<TransferState> => (await o.request('conn.get')).transfers
  const allDone = async () => { const s = await tasks(); return s.tasks.length > 0 && s.tasks.every((x) => x.status === 'done') }
  assert.equal((await o.request('conn.save', { endpoint: store.endpoint, bucket: 'demo', accessKey: store.accessKey, secretKey: store.secretKey, region: '', name: '资料库', startFolder: '' })).ok, true)

  const files = many(200)
  const all = Buffer.concat(files.map((f) => f.body))
  const drop = async (stopAt = Infinity) => {
    const { id } = await o.request('drop.begin', { rev: 1, path: '收/', name: '夹', kind: 'folder', count: files.length, bytes: all.length })
    await o.request('drop.items', { id, items: itemsOf(files) })
    for (let at = 0, seq = 0; at < all.length; at += BLOCK, seq++) {
      if (seq === stopAt) return
      await o.request('drop.chunk', { id, seq, data: all.subarray(at, at + BLOCK).toString('base64') })
    }
    await o.request('drop.end', { id, crc: crc32(all) })
  }
  await drop()
  await until('传完', allDone)
  for (const f of files) assert.ok((await stored(`收/${f.rel}`))?.equals(f.body), f.rel)
  assert.deepEqual(fs.readdirSync(path.join(home, 'data/inbox')), [], '传完要删掉暂存')

  await o.request('transfer.clear', { id: null })
  await o.request('transfer.pick', { rev: 1, path: '收/', folder: false })
  await until('传完', allDone)
  assert.equal(String(await stored('收/选中 的.txt')), 'picked')
  assert.deepEqual(o.posts.filter((p) => p.event === 'transfer.note').map((p) => p.payload), [{ kind: 'picked', count: 1 }])
  // 选择窗口一直没有结果：再点一次能重开，前一个窗口被关掉，它的结果不算数
  const fake = (body: string) => fs.writeFileSync(path.join(bin, 'zenity'), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  const notes = () => o.posts.filter((p) => p.event === 'transfer.note').map((p) => (p.payload as { kind: string }).kind)
  const logged = (ev: string) => o.logs.filter((l) => l.includes(`"${ev}"`)).length
  const good = `echo "${picked}"`
  const pidFile = path.join(home, 'pid')
  fake(`echo $$ > "${pidFile}"; exec sleep 60`)
  await o.request('transfer.pick', { rev: 1, path: '再/', folder: false })
  await until('窗口开着', async () => (await tasks()).picking && fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '')
  await o.request('transfer.pick', { rev: 1, path: '再/', folder: false })
  assert.equal(logged('pick.still_open'), 1)
  fake(good)
  await o.request('transfer.pick', { rev: 1, path: '再/', folder: false, again: true })
  await until('传上去', async () => String(await stored('再/选中 的.txt')) === 'picked')
  await until('前一个窗口收掉', () => { try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0); return false } catch { return true } })
  await until('记下换了窗口', () => logged('pick.replaced') === 1)
  assert.deepEqual([(await tasks()).picking, notes(), logged('pick.failed')], [false, ['picked', 'picked'], 0])
  await until('都传完', allDone)
  await o.request('transfer.clear', { id: (await tasks()).tasks.at(-1)!.id })
  await o.request('transfer.download', { rev: 1, path: '收/', items: [{ name: '夹', folder: true }, { name: '选中 的.txt', folder: false }] })
  await until('下完', async () => (await tasks()).tasks.length === 3 && await allDone())
  assert.deepEqual(fs.readdirSync(downloads).sort(), ['夹', '选中 的.txt'])
  for (const f of files) if (!f.rel.endsWith('/')) assert.ok(fs.readFileSync(path.join(downloads, f.rel)).equals(f.body))
  await assert.rejects(o.request('transfer.download', { rev: 9, path: '', items: [] }), /换过/)

  // 交到一半后台重启：不算传完，也不留暂存
  await drop(2)
  deactivate()
  const picks = path.join(home, 'data/picker') // 上次没来得及删的选择结果，启动时清掉
  fs.mkdirSync(picks, { recursive: true })
  fs.writeFileSync(path.join(picks, '旧.txt'), 'OK\nEND')
  o = fakeOrca(vault)
  activate(o.orca)
  assert.deepEqual([fs.readdirSync(picks), logged('pick.swept')], [[], 1])
  const left = (await tasks()).tasks.at(-1)!
  assert.deepEqual([left.status, left.fail?.kind], ['failed', 'unread'])
  assert.deepEqual(await o.request('transfer.retry', { id: left.id }), { ok: false })
  await until('连上', async () => (await o.request('conn.get')).state.phase === 'connected')
  await until('清掉暂存', () => fs.readdirSync(path.join(home, 'data/inbox')).length === 0)

  // 换密钥时有任务没做完（等人选），旧密钥留着；断开时全删
  await putAll(store, 'demo', [['同/选中 的.txt', 'old']])
  await o.request('transfer.pick', { rev: 1, path: '同/', folder: false })
  await until('等人选', async () => (await tasks()).conflicts === 1)
  await until('状态栏', () => o.status.at(-1)?.text === '等你选')
  assert.equal((await o.request('conn.save', { endpoint: store.endpoint, bucket: 'demo', accessKey: store.accessKey, secretKey: '', region: '', name: '新名字', startFolder: '' })).ok, true)
  assert.equal(vault.size, 2)
  const c = (await tasks()).conflict!
  await o.request('transfer.resolve', { task: c.task, file: c.file, action: 'both', all: false })
  await until('旧密钥删掉', () => vault.size === 1)
  assert.equal(String(await stored('同/选中 的 (2).txt')), 'picked')
  await until('状态栏恢复', () => o.status.at(-1)?.text === '')
  await o.request('transfer.pick', { rev: 2, path: '同/', folder: false })
  await until('等人选', async () => (await tasks()).conflicts === 1)
  // 选好的时候连接已经断开：说「没能开始传」，不说窗口打不开
  const gate = path.join(home, 'gate')
  fake(`while [ ! -e "${gate}" ]; do sleep 0.05; done; ${good}`)
  await o.request('transfer.pick', { rev: 2, path: '同/', folder: false })
  await o.request('conn.disconnect')
  assert.deepEqual([(await tasks()).tasks.length, vault.size], [0, 0])
  fs.writeFileSync(gate, '')
  await until('说一声', () => notes().at(-1) === 'not-started')
  assert.equal(logged('pick.not_started'), 1)
})
