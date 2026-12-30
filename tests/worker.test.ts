// 整个后台对着真的 RustFS 走一遍。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fakeOrca } from '../dev/fake-orca.ts'
import { cable, call, limitedKey, makeBucket, putAll, rustfsMissing, startRustfs, type Rustfs } from '../dev/rustfs.ts'
import activate, { deactivate } from '../src/worker.ts'

const skip = await rustfsMissing()
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-worker-'))
let store: Rustfs
before(async () => {
  process.env.SHARED_SPACE_ORCA_HOME = home
  if (skip) return
  store = await startRustfs()
  await makeBucket(store, 'demo')
  await makeBucket(store, 'other')
  await putAll(store, 'demo', [['资料/一.txt', '1'], ['资料/内/二.txt', '22'], ['顶.txt', '3']])
}, { timeout: 60_000 })
after(async () => { deactivate(); await store?.stop() })
const input = (over = {}) => ({ endpoint: store.endpoint, bucket: 'demo', accessKey: store.accessKey, secretKey: store.secretKey, region: '', name: '资料库', startFolder: '', ...over })
const until = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 300; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 50)) } assert.fail('等太久') }

test('从连接到断开走一遍', { skip, timeout: 60_000 }, async () => {
  const o = fakeOrca()
  activate(o.orca)
  await until(async () => (await o.request('conn.get')).state.phase === 'setup')

  const bad = await o.request('conn.save', input({ secretKey: 'not-the-right-one' }))
  assert.deepEqual([bad.ok, bad.fail.kind, bad.state.phase], [false, 'auth', 'setup'])
  const good = await o.request('conn.save', input())
  assert.deepEqual([good.ok, good.state.phase, good.state.rev], [true, 'connected', 1])

  const list = async (rev: number, folder: string) => o.request('files.list', { rev, path: folder, token: null })
  const top = await list(1, '')
  assert.deepEqual([top.page.folders, top.page.files.map((f: unknown[]) => f.slice(0, 2)), top.page.next], [['资料'], [['顶.txt', 1]], null])
  assert.deepEqual((await list(1, '资料/')).page.folders, ['内'])

  // 改错：原来的照用
  const wrong = await o.request('conn.save', input({ bucket: 'missing-bucket', secretKey: '' }))
  assert.deepEqual([wrong.ok, wrong.fail.kind, wrong.state.conn.bucket], [false, 'bucket', 'demo'])
  assert.equal((await list(1, '')).ok, true)

  // 改对：旧的 rev 不再有效
  const moved = await o.request('conn.save', input({ bucket: 'other', secretKey: '' }))
  assert.deepEqual([moved.ok, moved.state.rev], [true, 2])
  assert.deepEqual([(await list(1, '')).ok, (await list(2, '')).page.files], [false, []])

  // 起始文件夹：给只能看一个文件夹的密钥用
  const only = await limitedKey(store, 'demo', '资料/')
  assert.equal((await o.request('conn.save', input({ ...only }))).fail.kind, 'denied')
  assert.equal((await o.request('conn.save', input({ ...only, startFolder: '资料' }))).ok, true)
  assert.deepEqual((await list(3, '')).page.files.map((f: unknown[]) => f[0]), ['一.txt'])
  assert.equal((await o.request('conn.save', input({ startFolder: '没有这个' }))).startFolderEmpty, true)

  const saved = fs.readFileSync(path.join(home, 'config.json'), 'utf8')
  assert.equal(o.vault.size, 1)
  const gone = await o.request('conn.disconnect')
  assert.deepEqual([gone.state.phase, gone.secretLeft, o.vault.size], ['setup', false, 0])

  const everything = saved + o.logs.join('') + JSON.stringify(o.posts) + JSON.stringify(o.status) +
    fs.readdirSync(path.join(home, 'logs')).map((f) => fs.readFileSync(path.join(home, 'logs', f), 'utf8')).join('')
  for (const secret of [store.secretKey, only.secretKey, 'not-the-right-one']) assert.ok(!everything.includes(secret), '机密漏出来了')
  assert.doesNotMatch(everything, /Signature=/)
  deactivate()
})

test('重启后不用重填；断网给出上次的内容，恢复后自动连上', { skip, timeout: 60_000 }, async (t) => {
  const vault = new Map<string, string>()
  const wire = await cable(store.endpoint)
  t.after(() => { deactivate(); return wire.off().catch(() => {}) })
  const a = fakeOrca(vault)
  activate(a.orca)
  assert.equal((await a.request('conn.save', input({ endpoint: wire.endpoint }))).ok, true)
  deactivate()

  const o = fakeOrca(vault)
  activate(o.orca)
  await until(async () => (await o.request('conn.get')).state.phase === 'connected')
  const list = () => o.request('files.list', { rev: 1, path: '', token: null })
  assert.equal((await list()).page.stale, false)

  await wire.off()
  const old = await list()
  assert.ok(old.ok, `${JSON.stringify(old)} ${o.logs.slice(-5).join('')}`)
  assert.deepEqual([old.ok, old.page.stale, old.page.folders], [true, true, ['资料']])
  const down = (await o.request('conn.get')).state
  assert.deepEqual([down.phase, down.rev, ['refused', 'network'].includes(down.fail.kind)], ['reconnecting', 1, true])
  await until(async () => o.status.at(-1)?.tone === 'warning') // 状态栏每秒最多改一次
  const never = await o.request('files.list', { rev: 1, path: '资料/', token: null })
  assert.equal(never.ok, false)

  await wire.on()
  await until(async () => (await o.request('conn.get')).state.phase === 'connected')
  assert.equal((await list()).page.stale, false)
  deactivate()
})

test('没有加密存储：能用，但标明只在本次有效；重启后要重填，其他项还在', { skip, timeout: 60_000 }, async () => {
  const o = fakeOrca()
  o.setProtection('unavailable')
  activate(o.orca)
  const r = await o.request('conn.save', input())
  assert.deepEqual([r.ok, r.state.secretInMemoryOnly, o.vault.size], [true, true, 0])
  deactivate()
  const again = fakeOrca()
  again.setProtection('unavailable')
  activate(again.orca)
  await until(async () => (await again.request('conn.get')).state.phase === 'failed')
  const { state } = await again.request('conn.get')
  assert.deepEqual([state.fail.kind, state.conn.bucket], ['no-secret', 'demo'])
  await again.request('conn.disconnect')
  deactivate()
})

test('整个后台：新建、改名、删除；正在改名的文件夹不能传；断开时撤回', { skip, timeout: 60_000 }, async (t) => {
  t.after(() => deactivate())
  await makeBucket(store, 'manage')
  await putAll(store, 'manage', [['共用/外面.txt', '别动'], ...Array.from({ length: 30 }, (_, i): [string, string] => [`共用/里/旧/${i}.txt`, `${i}`])])
  const o = fakeOrca()
  activate(o.orca)
  const { rev } = (await o.request('conn.save', input({ bucket: 'manage', startFolder: '共用/里' }))).state
  const names = async (folder: string) => { const { page } = await o.request('files.list', { rev, path: folder, token: null }); return [page.folders, page.files.length] }
  const manage = async () => (await o.request('conn.get')).manage

  assert.deepEqual(await o.request('manage.mkdir', { rev, path: '', name: '新的' }), { ok: true })
  assert.equal((await o.request('manage.mkdir', { rev, path: '', name: '../外面' })).fail.kind, 'bad-name')
  assert.equal((await o.request('manage.count', { rev, path: '../', items: [{ name: '外面.txt', folder: false }] })).fail.kind, 'odd-name')
  assert.equal((await o.request('manage.count', { rev: rev + 9, path: '', items: [{ name: '旧', folder: true }] })).fail.kind, 'not-ready')
  assert.deepEqual(await names(''), [['新的', '旧'], 0])

  assert.deepEqual(await o.request('manage.rename', { rev, path: '', item: { name: '旧', folder: true }, to: '改过' }), { ok: true })
  // 趁还在改：往里传、从里面下载都不行
  await assert.rejects(o.request('drop.begin', { rev, path: '旧/', name: 'a', kind: 'file', count: 1, bytes: 1 }))
  await o.request('transfer.download', { rev, path: '', items: [{ name: '旧', folder: true }] })
  assert.deepEqual((await o.request('conn.get')).transfers.tasks, [])
  await until(async () => (await manage()) === null)
  assert.deepEqual([await names(''), await names('改过/')], [[['改过', '新的'], 0], [[], 30]])

  // 反过来：正在往里传，不让改名也不让删
  const { id } = await o.request('drop.begin', { rev, path: '改过/', name: 'a', kind: 'file', count: 1, bytes: 1 })
  const no = await o.request('manage.rename', { rev, path: '', item: { name: '改过', folder: true }, to: '再改' })
  assert.deepEqual([no.fail.kind, no.fail.count], ['in-transfer', 1])
  assert.equal((await o.request('manage.count', { rev, path: '', items: [{ name: '改过', folder: true }] })).fail.kind, 'in-transfer')
  await o.request('drop.abort', { id })
  await o.request('transfer.clear', { id })

  await o.request('manage.count', { rev, path: '', items: [{ name: '改过', folder: true }, { name: '新的', folder: true }] })
  await until(async () => (await manage())?.phase === 'confirm')
  const v = await manage()
  assert.deepEqual([v.files, v.count], [30, 2])
  await o.request('manage.act', { id: v.id, act: 'confirm' })
  await until(async () => (await manage()) === null)
  const left = await (await call(store, 'GET', '/manage?list-type=2')).text()
  assert.deepEqual(left.match(/<Key>[^<]*/g), ['<Key>共用/外面.txt'])
  assert.ok(o.posts.some((p: any) => JSON.stringify(p).includes('"deleted"')))
  const logs = fs.readdirSync(path.join(home, 'logs')).map((f) => fs.readFileSync(path.join(home, 'logs', f), 'utf8')).join('')
  for (const ev of ['manage.mkdir', 'manage.copied', 'manage.finished']) assert.ok(logs.includes(ev), ev)
  assert.ok(!logs.includes(store.secretKey))
  await o.request('conn.disconnect')
})
