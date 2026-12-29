// 新建、改名、删除：对着真的 RustFS，中间放一道能拒绝、能掐断的门。
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { call, encodeKey, gate, limitedKey, makeBucket, putAll, rustfsMissing, startRustfs, uploadsLeft, type Rustfs } from '../dev/rustfs.ts'
import type { ManageNote, ManageView, Named } from '../src/protocol.ts'
import type { Log } from '../src/worker/log.ts'
import { createManager, type Manager, type Where } from '../src/worker/manage/manager.ts'
import { badNewName } from '../src/worker/manage/names.ts'
import { createS3 } from '../src/worker/s3/client.ts'
import { isOdd } from '../src/worker/s3/objects.ts'

test('新名字：空的、带斜杠的、前后有空格的、点、控制字符、太长的都不行', () => {
  const bad: [string, string][] = [
    ['', 'empty'], ['  ', 'empty'], ['\u3000', 'empty'], ['/', 'slash'], ['a/b', 'slash'], ['/a', 'slash'], ['a/', 'slash'], ['a\\b', 'slash'], [' a', 'space'], ['a ', 'space'], ['a\u3000', 'space'], ['\ta', 'space'],
    ['.', 'dots'], ['..', 'dots'], ['a\nb', 'control'], ['a\u202egnp.exe', 'control'], ['a\u200bb', 'control'], ['中'.repeat(86), 'long']
  ]
  for (const [name, why] of bad) assert.equal(badNewName(name), why, JSON.stringify(name))
  for (const ok of ['a', '...', '.git', '中 文', 'a.b.c', '😀', '中'.repeat(85)]) assert.equal(badNewName(ok), null, ok)
  for (const key of ['', '/', '/x', 'a//b', 'a//', 'a/../b', 'a/./b', '../a', 'a/..']) assert.equal(isOdd(key), true, key)
  for (const key of ['a', 'a/', 'a/b', 'a/...', 'a/.b/', ' a ']) assert.equal(isOdd(key), false, key)
})

const skip = await rustfsMissing()
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-manage-'))
let store: Rustfs
const managers: Manager[] = []
const gates: { close(): void }[] = []
const children: ChildProcess[] = []
before(async () => { if (!skip) store = await startRustfs() }, { timeout: 60_000 })
after(async () => {
  for (const m of managers) m.stop()
  for (const g of gates) g.close()
  for (const c of children) c.kill('SIGKILL')
  await store?.stop()
  fs.rmSync(base, { recursive: true, force: true })
})

let n = 0
type Hook = Parameters<typeof gate>[1]
type World = Awaited<ReturnType<typeof setup>>
/** 每个测试一个桶，互不相干。 */
async function setup(files: Record<string, string> = {}, over: { base?: string; who?: { accessKey: string; secretKey: string }; copy?: { limit: number; partSize: number } } = {}) {
  const bucket = `b${++n}-test`
  await makeBucket(store, bucket)
  await putAll(store, bucket, Object.entries(files))
  let hook: Hook = () => null
  let afterwards: (q: Parameters<Hook>[0]) => Promise<void> | void = () => {}
  const g = await gate(store.endpoint, (q, b) => hook(q, b), (q) => afterwards(q))
  gates.push(g)
  const dir = fs.mkdtempSync(path.join(base, 'm-'))
  const who = over.who ?? store
  const current = { ref: 'k', conn: { endpoint: g.endpoint, bucket, accessKey: who.accessKey, region: '' } }
  const notes: ManageNote[] = []
  const views: (ManageView | null)[] = []
  const events: [string, Record<string, unknown>][] = []
  const idle: string[] = []
  const put = (ev: string, d: Record<string, unknown> = {}) => { events.push([ev, d]) }
  const log: Log = { info: put, warn: put, error: put, hide() {} }
  const world = { using: 0, secret: who.secretKey as string | null }
  const make = () => {
    const m = createManager({
      dir, log, every: 1, secretOf: async () => world.secret, current: () => current, using: () => world.using, onIdleKey: (r) => { idle.push(r) }, ...(over.copy ? { copy: over.copy } : {}),
      connect: (c, secretKey) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1, timeouts: { connect: 2_000, response: 5_000 } }),
      onChange: (v) => { views.push(v) }, onNote: (x) => { notes.push(x) }
    })
    m.load()
    managers.push(m)
    return m
  }
  const at = (folder = ''): Where => ({ current, base: over.base ?? '', path: folder, rev: 1 })
  const keys = async () => (await (await call(store, 'GET', `/${bucket}?list-type=2`)).text()).match(/<Key>[^<]*/g)?.map((k) => k.slice(5).replaceAll('&amp;', '&')).sort() ?? []
  const read = async (key: string) => { const r = await call(store, 'GET', `/${bucket}/${encodeKey(key)}`); return r.ok ? await r.text() : null }
  return {
    bucket, dir, make, m: make(), at, notes, views, events, idle, world, keys, read, endpoint: g.endpoint,
    put: (files: Record<string, string>) => putAll(store, bucket, Object.entries(files)),
    hook: (h: Hook) => { hook = h }, afterwards: (h: typeof afterwards) => { afterwards = h }
  }
}
const until = async <T>(what: string, ok: () => T | null | undefined | false, ms = 20_000): Promise<T> => {
  for (const end = Date.now() + ms; ;) { const v = ok(); if (v) return v; if (Date.now() > end) throw new Error(`等不到：${what}`); await new Promise((r) => setTimeout(r, 4)) }
}
const phase = (m: Manager, p: ManageView['phase']) => until(p, () => { const s = m.state(); return s?.phase === p && s })
const folder = (name: string): Named => ({ name, folder: true })
const file = (name: string): Named => ({ name, folder: false })
const fails = async (p: Promise<{ ok: boolean; fail?: { kind: string; code?: string } }>) => { const r = await p; return r.ok ? 'ok' : [r.fail!.kind, r.fail!.code].filter(Boolean).join(':') }
const isCopy = (q: Parameters<Hook>[0]) => q.method === 'PUT' && !!q.headers['x-amz-copy-source']
const isDelete = (q: Parameters<Hook>[0]) => q.method === 'DELETE' || (q.method === 'POST' && q.url!.includes('delete='))
const DENIED: [number, string] = [403, '<Error><Code>AccessDenied</Code></Error>']
const remove = async (w: World, items: Named[], where = '') => { assert.equal(await fails(w.m.count(w.at(where), items)), 'ok'); return phase(w.m, 'confirm') }

test('新建文件夹：能用；已有同名的文件或文件夹都不行；怪名字不行', { skip }, async () => {
  const w = await setup({ '甲/x': '1', '乙': '2' })
  assert.equal(await fails(w.m.mkdir(w.at(), '新 的')), 'ok')
  assert.equal(await fails(w.m.mkdir(w.at('甲/'), '里面')), 'ok')
  assert.deepEqual(await w.keys(), ['乙', '新 的/', '甲/x', '甲/里面/'].sort())
  for (const taken of ['甲', '乙', '新 的']) assert.equal(await fails(w.m.mkdir(w.at(), taken)), 'exists', taken)
  assert.deepEqual([await fails(w.m.mkdir(w.at(), ' a')), await fails(w.m.mkdir(w.at(), '/')), await fails(w.m.mkdir(w.at('甲//'), 'a')), await fails(w.m.mkdir(w.at('../'), 'a'))], ['bad-name:space', 'bad-name:slash', 'odd-name', 'odd-name'])
  assert.equal(await w.read('乙'), '2')
})

test('删除：数清楚才让确认；只删选中的，名字相近的不动', { skip }, async () => {
  const w = await setup({ 'a/': '', 'a/1': 'xx', 'a/b/2': 'yyy', 'a/b/': '', 'a2/3': 'z', 'a': 'file', 'ab': 'file', 'b/1': '1' })
  const s = await remove(w, [folder('a')])
  assert.deepEqual([s.files, s.bytes, s.count, s.items], [2, 5, 1, [folder('a')]])
  assert.equal((await w.keys()).length, 8, '没确认之前什么都不删')
  await w.m.act(s.id, 'confirm')
  await until('删完', () => w.notes.length)
  assert.deepEqual(await w.keys(), ['a', 'a2/3', 'ab', 'b/1'])
  assert.deepEqual([w.notes[0]!.kind, w.notes[0]!.files, w.m.state(), w.m.pending('k')], ['deleted', 2, null, false])
  assert.deepEqual(fs.readdirSync(w.dir), [])
  // 多选：文件和文件夹一起
  const t = await remove(w, [file('a'), folder('b'), file('ab')])
  assert.deepEqual([t.files, t.count], [3, 3])
  await w.m.act(t.id, 'confirm')
  await until('删完', () => w.notes.length === 2)
  assert.deepEqual(await w.keys(), ['a2/3'])
})

test('确认以后新放进来的、改过的都不删，并说出来', { skip }, async () => {
  const w = await setup({ 'a/1': '1', 'a/2': '2', 'a/3': '3' })
  const s = await remove(w, [folder('a')])
  await w.put({ 'a/2': '换过', 'a/新来的': 'n' })
  await w.m.act(s.id, 'confirm')
  const { result } = await phase(w.m, 'ended')
  assert.deepEqual(await w.keys(), ['a/2', 'a/新来的'])
  assert.deepEqual([result!.done, result!.left, result!.moved], [2, 0, 2])
  await w.m.act(s.id, 'dismiss')
  assert.equal(w.m.state(), null)
})

test('数到一半取消：马上停，什么都没动；不删也能退出', { skip }, async () => {
  const w = await setup({ 'a/1': '1' })
  let hold: (() => void) | null = null
  w.hook(async () => { await new Promise<void>((r) => { hold = r }); return null })
  assert.equal(await fails(w.m.count(w.at(), [folder('a')])), 'ok')
  const { id } = await phase(w.m, 'counting')
  await until('在数', () => hold)
  await w.m.act(id, 'cancel')
  assert.equal(w.m.state(), null)
  hold!()
  w.hook(() => null)
  const s = await remove(w, [folder('a')])
  await w.m.act(s.id, 'cancel')
  assert.deepEqual([w.m.state(), await w.keys(), w.notes], [null, ['a/1'], []])
})

test('一千个以上分批删；删到一半取消，说准还剩几个', { skip, timeout: 60_000 }, async () => {
  const w = await setup(Object.fromEntries(Array.from({ length: 1400 }, (_, i) => [`a/${String(i).padStart(4, '0')}`, 'x'])))
  const s = await remove(w, [folder('a')])
  assert.equal(s.files, 1400)
  let batches = 0
  w.hook((q) => { if (isDelete(q) && ++batches === 1) void w.m.act(s.id, 'cancel'); return null })
  await w.m.act(s.id, 'confirm')
  const { result } = await phase(w.m, 'ended')
  const left = (await w.keys()).length
  assert.deepEqual([result!.cancelled, result!.done, result!.left, left], [true, 1000, 400, 400])
  const again = await remove(w, [folder('a')])
  await w.m.act(again.id, 'confirm')
  await until('删完', () => w.notes.length)
  assert.deepEqual(await w.keys(), [])
})

test('有几个没删掉：逐个核对，说出是哪几个、为什么', { skip }, async () => {
  const w = await setup({ 'a/好': '1', 'a/锁住': '2', 'a/假装删了': '3' })
  const s = await remove(w, [folder('a')])
  w.hook((q, body) => {
    if (!isDelete(q)) return null
    return [200, `<DeleteResult>${[...body.toString().matchAll(/<Key>([^<]+)/g)].map(([, k]) => (k === 'a/锁住' ? `<Error><Key>${k}</Key><Code>AccessDenied</Code></Error>` : `<Deleted><Key>${k}</Key></Deleted>`)).join('')}</DeleteResult>`]
  })
  await call(store, 'DELETE', `/${w.bucket}/${encodeKey('a/好')}`)
  await w.m.act(s.id, 'confirm')
  const { result } = await phase(w.m, 'ended')
  assert.deepEqual([result!.done, result!.left, result!.leftNames.map((x) => [x.name, x.fail.kind]).sort()], [1, 2, [['a/假装删了', 'unknown'], ['a/锁住', 'denied']]])
})

test('没有删除权限：整批被拒就停，一个都没少', { skip }, async () => {
  const w = await setup({ 'a/1': '1', 'a/2': '2' })
  const s = await remove(w, [folder('a')])
  w.hook((q) => (isDelete(q) ? DENIED : null))
  await w.m.act(s.id, 'confirm')
  const { result } = await phase(w.m, 'ended')
  assert.deepEqual([result!.done, result!.left, result!.leftNames[0]!.fail.kind, (await w.keys()).length], [0, 2, 'denied', 2])
})

test('删到一半断网：停下说原因，恢复后接着删', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ 'a/1': '1', 'b/2': '2' })
  const s = await remove(w, [folder('a'), folder('b')])
  let deletes = 0
  w.hook((q) => (isDelete(q) && ++deletes > 1 ? [503, '<Error><Code>SlowDown</Code></Error>'] : null))
  await w.m.act(s.id, 'confirm')
  const stopped = await phase(w.m, 'stopped')
  assert.deepEqual([stopped.fail!.kind, stopped.done, await w.keys(), w.m.pending('k')], ['server', 1, ['b/2'], true])
  assert.equal(await fails(w.m.rename(w.at(), folder('b'), 'c')), 'in-manage')
  w.hook(() => null)
  await w.m.act(s.id, 'resume')
  await until('删完', () => w.notes.length)
  assert.deepEqual(await w.keys(), [])
})

test('空名字、斜杠、起始文件夹外面：一个请求都不发，外面的一个字节不变', { skip }, async () => {
  const outside = { 'safe': '外', '别人的/1': '外', '我的2/1': '外', '我的': '外' }
  const w = await setup({ ...outside, '我的/safe': '里', '我的/a/1': '里', '我的/a/safe': '里' }, { base: '我的/' })
  let asked = 0
  w.hook(() => { asked++; return null })
  for (const x of [folder(''), file(''), folder('/'), folder('a/b'), folder('..'), file('../safe'), folder('.')]) {
    assert.equal(await fails(w.m.count(w.at(), [x])), 'odd-name', JSON.stringify(x))
    assert.equal(await fails(w.m.rename(w.at(), x, '新')), 'odd-name', JSON.stringify(x))
  }
  for (const p of ['/', '../', 'a//', 'a/../../']) assert.equal(await fails(w.m.count(w.at(p), [file('safe')])), 'odd-name', p)
  for (const to of ['', '/', ' a', 'a ', '../b', '..']) assert.match(await fails(w.m.rename(w.at(), folder('a'), to)), /^bad-name/, to)
  assert.equal(asked, 0)
  assert.equal(await fails(w.m.rename(w.at(), folder('a'), 'b')), 'ok')
  await until('改完', () => w.notes.length)
  const s = await remove(w, [folder('b'), file('safe')])
  await w.m.act(s.id, 'confirm')
  await until('删完', () => w.notes.length === 2)
  assert.deepEqual(await w.keys(), Object.keys(outside).sort())
  for (const [k, v] of Object.entries(outside)) assert.equal(await w.read(k), v)
})

test('前后带空格的旧文件：删得掉、改得了，不碰名字一样只是没空格的那个', { skip }, async () => {
  const w = await setup({ 'a.txt': '好', 'a.txt ': '坏', ' a.txt': '坏2' })
  const s = await remove(w, [file('a.txt ')])
  await w.m.act(s.id, 'confirm')
  await until('删完', () => w.notes.length)
  assert.equal(await fails(w.m.rename(w.at(), file(' a.txt'), 'b.txt')), 'ok')
  await until('改完', () => w.notes.length === 2)
  assert.deepEqual([await w.keys(), await w.read('a.txt'), await w.read('b.txt')], [['a.txt', 'b.txt'], '好', '坏2'])
})

const TREE = Object.fromEntries([['旧/', ''], ['旧/空的/', ''], ...Array.from({ length: 60 }, (_, i) => [`旧/${i % 5}/文 件&${i}.txt`, `内容 ${i}`])]) as Record<string, string>
const moved = (from: string, to: string) => Object.keys(TREE).map((k) => k.replace(from, to)).sort()
const intact = async (w: World, prefix = '旧') => { for (const [k, v] of Object.entries(TREE)) assert.equal(await w.read(k.replace('旧', prefix)), v, k) }

test('改名：文件和文件夹，内容一样，旧的没了，旁边的不动', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ ...TREE, '旧的别的/1': '别动', '旧.txt': '文件' })
  assert.equal(await fails(w.m.rename(w.at(), folder('旧'), '新 名')), 'ok')
  assert.equal(await fails(w.m.rename(w.at(), file('旧.txt'), 'x.txt')), 'in-manage', '一次一件')
  await until('改完', () => w.notes.length)
  assert.deepEqual([w.notes[0]!.kind, w.notes[0]!.files], ['renamed', 60])
  await intact(w, '新 名')
  assert.deepEqual(await w.keys(), [...moved('旧', '新 名'), '旧的别的/1', '旧.txt'].sort())
  assert.equal(await fails(w.m.rename(w.at(), file('旧.txt'), '改 过.md')), 'ok')
  await until('改完', () => w.notes.length === 2)
  assert.deepEqual([await w.read('旧.txt'), await w.read('改 过.md')], [null, '文件'])
  assert.equal(await fails(w.m.rename(w.at(), file('改 过.md'), '改 过.md')), 'ok', '没改等于不用做')
  assert.equal(w.m.state(), null)
})

test('改名要分段复制的大文件：内容一样，不留分段', { skip, timeout: 60_000 }, async () => {
  const w = await setup({}, { copy: { limit: 1024, partSize: 5 * 1024 * 1024 } })
  const body = randomBytes(6 * 1024 * 1024).toString('hex')
  await w.put({ '大.mp4': body })
  assert.equal(await fails(w.m.rename(w.at(), file('大.mp4'), '新.mp4')), 'ok')
  await until('改完', () => w.notes.length)
  assert.deepEqual([await w.keys(), await w.read('新.mp4') === body, await uploadsLeft(store, w.bucket, '新.mp4')], [['新.mp4'], true, 0])
})

test('改名：目标已有就不改，文件和文件夹都算', { skip }, async () => {
  const w = await setup({ '旧/1': '1', '有文件': 'f', '有文件夹/x': 'x', '文件': 't' })
  for (const [item, to] of [[folder('旧'), '有文件'], [folder('旧'), '有文件夹'], [file('文件'), '有文件'], [file('文件'), '有文件夹']] as const) assert.equal(await fails(w.m.rename(w.at(), item, to)), 'exists', to)
  assert.equal(await fails(w.m.rename(w.at(), folder('没有'), '新')), 'ok')
  await until('说一声', () => w.notes.length)
  assert.deepEqual([w.notes[0]!.kind, w.notes[0]!.fail!.kind, w.m.state()], ['failed', 'gone', null])
  assert.deepEqual(await w.keys(), ['旧/1', '有文件', '有文件夹/x', '文件'].sort())
})

test('改名复制到一半出错：旧的一个不少；能接着改，也能撤回', { skip, timeout: 60_000 }, async () => {
  for (const how of ['resume', 'undo'] as const) {
    const w = await setup({ ...TREE })
    let copies = 0
    w.hook((q) => (isCopy(q) && ++copies > 20 ? [500, '<Error><Code>InternalError</Code></Error>'] : null))
    assert.equal(await fails(w.m.rename(w.at(), folder('旧'), '新')), 'ok')
    const s = await phase(w.m, 'stopped')
    assert.deepEqual([s.step, s.fail!.kind], ['copy', 'server'])
    assert.ok(s.done > 0 && s.done <= 20 && s.fail!.name?.startsWith('旧/'), JSON.stringify(s))
    await intact(w)
    w.hook(() => null)
    await w.m.act(s.id, how)
    await until(how, () => w.notes.length)
    assert.equal(w.notes[0]!.kind, how === 'undo' ? 'undone' : 'renamed')
    assert.deepEqual(await w.keys(), how === 'undo' ? Object.keys(TREE).sort() : moved('旧', '新'))
    await intact(w, how === 'undo' ? '旧' : '新')
  }
})

test('改名复制到一半真的断了连接：停下说原因，旧的一个不少；连上后接着改完', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ ...TREE })
  let copies = 0
  let cut = false
  w.hook((q) => { if (isCopy(q) && ++copies > 20) cut = true; if (!cut) return null; q.socket.destroy(); return new Promise(() => {}) })
  await w.m.rename(w.at(), folder('旧'), '新')
  const s = await phase(w.m, 'stopped')
  assert.deepEqual([s.step, s.fail!.kind, w.m.pending('k')], ['copy', 'network', true])
  await intact(w)
  cut = false
  copies = -1e9
  await w.m.act(s.id, 'resume')
  await until('改完', () => w.notes.length)
  assert.deepEqual(await w.keys(), moved('旧', '新'))
  await intact(w, '新')
})

test('改名途中点取消：撤回干净，旧的一个不少', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ ...TREE })
  let copies = 0
  w.hook((q) => { if (isCopy(q) && ++copies === 15) void w.m.act(w.m.state()!.id, 'cancel'); return null })
  assert.equal(await fails(w.m.rename(w.at(), folder('旧'), '新')), 'ok')
  await until('撤回', () => w.notes.length)
  assert.equal(w.notes[0]!.kind, 'undone')
  assert.deepEqual(await w.keys(), Object.keys(TREE).sort())
  await intact(w)
})

test('改名没有写入权限：什么都没动，直接说；能复制不能删：两份都在，说清楚', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ '旧/1': '1' })
  w.hook((q) => (isCopy(q) ? DENIED : null))
  await w.m.rename(w.at(), folder('旧'), '新')
  await until('说一声', () => w.notes.length)
  assert.deepEqual([w.notes[0]!.kind, w.notes[0]!.fail!.kind, await w.keys(), w.m.state()], ['failed', 'denied', ['旧/1'], null])
  w.hook((q) => (isDelete(q) ? DENIED : null))
  await w.m.rename(w.at(), folder('旧'), '新')
  const { result, step } = await phase(w.m, 'ended')
  assert.deepEqual([step, result!.left, result!.leftNames[0]!.fail.kind, await w.keys()], ['sweep', 1, 'denied', ['旧/1', '新/1'].sort()])
})

test('改名途中，旧文件夹来了新文件、有一个被改过：都留着，说出来', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ '旧/1': '1', '旧/2': '2', '旧/3': '3' })
  let once = false
  w.afterwards(async (q) => { if (isCopy(q) && q.url!.endsWith('/2') && !once) { once = true; await w.put({ '旧/2': '同事刚改的', '旧/新来的': 'n' }) } })
  await w.m.rename(w.at(), folder('旧'), '新')
  const { result } = await phase(w.m, 'ended')
  assert.deepEqual([result!.left, result!.moved], [0, 2])
  assert.deepEqual(await w.keys(), ['旧/2', '旧/新来的', '新/1', '新/2', '新/3'].sort())
  assert.equal(await w.read('旧/2'), '同事刚改的')
})

test('复制过去的不见了或大小不对：不删旧的', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ '旧/1': '1', '旧/2': '2' })
  let copies = 0
  w.afterwards(async (q) => { if (isCopy(q) && ++copies === 2) await w.put({ '新/1': '被别人写成别的了' }) })
  await w.m.rename(w.at(), folder('旧'), '新')
  const s = await phase(w.m, 'stopped')
  assert.deepEqual([s.fail!.kind, s.fail!.name, await w.read('旧/1'), await w.read('旧/2')], ['mismatch', '旧/1', '1', '2'])
  // 撤回：别人写的那份不删
  await w.m.act(s.id, 'undo')
  const { result } = await phase(w.m, 'ended')
  assert.deepEqual([result!.undone, result!.moved, await w.keys()], [true, 1, ['旧/1', '旧/2', '新/1'].sort()])
})

test('撤回时旧的已经被别人删了：复制出来的是唯一一份，留着', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ '旧/1': '1', '旧/2': '2', '旧/3': '3', '旧/4': '4', '旧/5': '5', '旧/6': '6' })
  let copies = 0
  w.hook((q) => (isCopy(q) && ++copies > 5 ? [500, ''] : null))
  await w.m.rename(w.at(), folder('旧'), '新')
  const s = await phase(w.m, 'stopped')
  const done = (await w.keys()).filter((k) => k.startsWith('新/'))
  const gone = done[0]!.replace('新', '旧')
  await call(store, 'DELETE', `/${w.bucket}/${encodeKey(gone)}`)
  w.hook(() => null)
  await w.m.act(s.id, 'undo')
  const { result } = await phase(w.m, 'ended')
  assert.deepEqual([result!.undone, result!.moved, (await w.keys()).filter((k) => k.startsWith('新/'))], [true, 1, [done[0]]])
})

test('复制成功但回答丢了：认得出是自己的，不当成已有同名', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ '旧/1': '1', '旧/2': '2' })
  let lost = 0
  w.afterwards((q) => { if (isCopy(q) && lost++ === 0) q.socket.destroy() })
  await w.m.rename(w.at(), folder('旧'), '新')
  await until('改完', () => w.notes.length)
  assert.deepEqual([w.notes[0]!.kind, await w.keys()], ['renamed', ['新/1', '新/2']])
})

test('文件夹里有名字特殊的文件：不改名，一个都不动', { skip }, async () => {
  const w = await setup({ '旧/1': '1' })
  w.hook((q) => (q.method === 'GET' && q.url!.includes('prefix=%E6%97%A7%2F') ? [200, '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>旧/1</Key><Size>1</Size></Contents><Contents><Key>旧//1</Key><Size>1</Size></Contents></ListBucketResult>'] : null))
  await w.m.rename(w.at(), folder('旧'), '新')
  await until('说一声', () => w.notes.length)
  assert.deepEqual([w.notes[0]!.fail!.kind, w.notes[0]!.fail!.name, await w.keys()], ['odd-name', '旧//1', ['旧/1']])
})

test('有没传完的在用：改名和删除都不让；确认的那一刻再查一次；反过来也拦得住', { skip }, async () => {
  const w = await setup({ '甲/1': '1' })
  w.world.using = 3
  assert.equal(await fails(w.m.rename(w.at(), folder('甲'), '乙')), 'in-transfer')
  assert.equal(await fails(w.m.count(w.at(), [folder('甲')])), 'in-transfer')
  w.world.using = 0
  const s = await remove(w, [folder('甲')])
  w.world.using = 1
  assert.equal(await fails(w.m.act(s.id, 'confirm')), 'in-transfer')
  assert.deepEqual([w.m.state(), await w.keys()], [null, ['甲/1']])
  w.world.using = 0
  let go: (() => void) | null = null
  w.hook(async (q) => { if (isCopy(q)) await new Promise<void>((r) => { go = r }); return null })
  await w.m.rename(w.at(), folder('甲'), '乙')
  await until('在复制', () => go)
  const at = w.at().current.conn
  assert.deepEqual(['甲/', '甲/里/', '乙/', '丙/', '', '甲2/'].map((k) => w.m.busy(at, k)), [true, true, true, false, false, false])
  assert.equal(w.m.busy(at, '', true), true, '下载整个上层也算')
  assert.equal(await fails(w.m.mkdir(w.at('甲/'), '新')), 'in-manage')
  go!()
  await until('改完', () => w.notes.length)
})

test('断开连接：改到一半的撤回；还没确认的作废', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ ...TREE })
  let copies = 0
  w.hook((q) => { if (isCopy(q)) copies++; return null })
  await w.m.rename(w.at(), folder('旧'), '新')
  await until('在复制', () => copies > 10)
  await w.m.drop(5_000)
  assert.deepEqual([await w.keys(), w.m.state(), fs.readdirSync(w.dir)], [Object.keys(TREE).sort(), null, []])
  await intact(w)
  await remove(w, [folder('旧')])
  await w.m.drop(1_000)
  assert.deepEqual([w.m.state(), (await w.keys()).length], [null, 62])
})

function child(w: World, over: object) {
  const p = spawn(process.execPath, [path.join(import.meta.dirname, 'manage-child.ts'), JSON.stringify({ dir: w.dir, endpoint: w.endpoint, bucket: w.bucket, accessKey: store.accessKey, secretKey: store.secretKey, ...over })], { stdio: ['ignore', 'pipe', 'inherit'] })
  children.push(p)
  const gone = once(p, 'exit')
  return { kill: async () => { p.kill('SIGKILL'); await gone } }
}

test('改名时后台被强行杀掉：旧的一个不少，重开后说停在哪，接着改和撤回都对', { skip, timeout: 60_000 }, async () => {
  for (const how of ['resume', 'undo'] as const) {
    const w = await setup({ ...TREE })
    let copies = 0
    w.hook((q) => { if (isCopy(q)) copies++; return null })
    let held = 0
    w.afterwards((q) => { if (!isCopy(q) || copies <= 12) return; held++; return new Promise(() => {}) }) // 存储做完了，但回答没送到
    const c = child(w, { kind: 'rename', name: '旧', to: '新' })
    await until('同时做的 4 个都没等到回答', () => held === 4)
    await c.kill()
    await intact(w)
    w.hook(() => null)
    w.afterwards(() => {})
    const m = w.make()
    const s = m.state()!
    assert.deepEqual([s.phase, s.step, s.fail!.kind, s.to, s.files], ['stopped', 'copy', 'interrupted', '新', 60])
    assert.ok(s.done > 0 && s.done < 60, String(s.done))
    await m.act(s.id, how)
    await until(how, () => w.notes.length)
    assert.deepEqual(await w.keys(), how === 'undo' ? Object.keys(TREE).sort() : moved('旧', '新'))
    await intact(w, how === 'undo' ? '旧' : '新')
  }
})

test('删旧的那一步被杀掉：新的已经完整，重开后接着删完', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ ...TREE })
  let reached = false
  w.hook((q) => { if (!isDelete(q)) return null; reached = true; return new Promise(() => {}) })
  const c = child(w, { kind: 'rename', name: '旧', to: '新' })
  await until('到了删旧的', () => reached)
  await c.kill()
  await intact(w, '新')
  w.hook(() => null)
  const m = w.make()
  const s = m.state()!
  assert.deepEqual([s.phase, s.step, s.fail!.kind], ['stopped', 'sweep', 'interrupted'])
  assert.equal(await fails(m.act(s.id, 'undo')), 'not-ready', '旧的可能已经删了一些，不能撤回')
  await m.act(s.id, 'resume')
  await until('删完', () => w.notes.length)
  assert.deepEqual(await w.keys(), moved('旧', '新'))
})

test('删除时被杀掉：重开后不自己接着删，说删到哪；密钥没了也说得清', { skip, timeout: 60_000 }, async () => {
  const w = await setup({ 'a/1': '1', 'a/2': '2' })
  let reached = false
  w.hook((q) => { if (!isDelete(q)) return null; reached = true; return new Promise(() => {}) })
  const c = child(w, { kind: 'delete', name: 'a' })
  await until('在删', () => reached)
  await c.kill()
  w.hook(() => null)
  const m = w.make()
  const s = m.state()!
  assert.deepEqual([s.phase, s.step, s.fail!.kind, s.done, s.files], ['stopped', 'delete', 'interrupted', 0, 2])
  await new Promise((r) => setTimeout(r, 200))
  assert.equal((await w.keys()).length, 2)
  w.world.secret = null
  await m.act(s.id, 'resume')
  assert.equal((await until('又停下', () => { const v = m.state(); return v?.phase === 'stopped' && v.fail!.kind === 'no-secret' && v })).step, 'delete')
  await m.act(s.id, 'dismiss')
  assert.deepEqual([m.state(), fs.readdirSync(w.dir), (await w.keys()).length], [null, [], 2])
})

test('只读的密钥：真的由存储来拒绝', { skip }, async () => {
  const w = await setup({ '旧/1': '1' })
  const who = await limitedKey(store, w.bucket, '')
  const r = await setup({}, { who })
  const at = { ...r.at(), current: { ref: 'k', conn: { ...w.at().current.conn, accessKey: who.accessKey } } }
  assert.equal(await fails(r.m.mkdir(at, '新')), 'denied:AccessDenied')
  await r.m.rename(at, folder('旧'), '新')
  await until('说一声', () => r.notes.length)
  assert.equal(r.notes[0]!.fail!.kind, 'denied')
  await r.m.count(at, [folder('旧')])
  const s = await phase(r.m, 'confirm')
  await r.m.act(s.id, 'confirm')
  assert.equal((await phase(r.m, 'ended')).result!.leftNames[0]!.fail.kind, 'denied')
  assert.deepEqual(await w.keys(), ['旧/1'])
})
