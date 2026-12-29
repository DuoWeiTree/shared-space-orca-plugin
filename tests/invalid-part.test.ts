// 收尾时存储说「分段对不上」（InvalidPart）：查清差在哪，只补差的，不行再从头来；日志要能查清。
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fakeStore } from './fake-store.ts'
import type { ManageNote, ManageView } from '../src/protocol.ts'
import type { Log } from '../src/worker/log.ts'
import { createManager, type Manager } from '../src/worker/manage/manager.ts'
import { createS3, type S3Error } from '../src/worker/s3/client.ts'
import { objects } from '../src/worker/s3/objects.ts'
import { createEngine, type Engine } from '../src/worker/transfer/engine.ts'
import { PART } from '../src/worker/transfer/upload.ts'

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-invalid-'))
const closers: (() => void)[] = []
after(() => { closers.forEach((c) => c()); fs.rmSync(base, { recursive: true, force: true }) })
const until = async (what: string, ok: () => unknown, ms = 20_000) => {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) throw new Error(`等不到：${what}`); await new Promise((r) => setTimeout(r, 4)) }
}

async function setup() {
  const store = await fakeStore()
  closers.push(store.close)
  const dir = fs.mkdtempSync(path.join(base, 't-'))
  const events: [string, Record<string, any>][] = []
  const put = (ev: string, d: Record<string, unknown> = {}) => { events.push([ev, d]) }
  const log: Log = { info: put, warn: put, error: put, hide() {} }
  const conn = { endpoint: store.endpoint, bucket: 'demo', accessKey: 'AK', region: '' }
  const current = { ref: 'k', conn }
  const connect = (c: typeof conn, secretKey: string) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1, timeouts: { connect: 2_000, response: 10_000 } })
  const make = (): Engine => {
    const e = createEngine({ dir, log, every: 5, delays: [30], downloads: async () => dir, secretOf: async () => 'SK', connect, current: () => current, onIdleKey() {}, onChange() {} })
    closers.push(() => e.stop())
    return e
  }
  const manager = (notes: ManageNote[], views: (ManageView | null)[]): Manager => {
    const m = createManager({ dir, log, every: 1, secretOf: async () => 'SK', current: () => current, using: () => 0, onIdleKey() {}, connect, copy: { limit: 10, partSize: 10 }, onChange: (v) => { views.push(v) }, onNote: (x) => { notes.push(x) } })
    m.load()
    closers.push(() => m.stop())
    return m
  }
  const body = randomBytes(3 * PART + 100) // 4 段，最后一段很小
  const file = path.join(dir, 'a.bin')
  fs.writeFileSync(file, body)
  return { store, dir, events, log, make, manager, body, file, current, add: (e: Engine) => e.addUpload({ current, to: '', label: '夹', paths: [file] }), of: (ev: string) => events.filter(([x]) => x === ev).map(([, d]) => d) }
}
type World = Awaited<ReturnType<typeof setup>>
const status = (e: Engine) => e.state().tasks[0]?.status
const good = (w: World) => { assert.ok(w.store.files.get('a.bin')?.body.equals(w.body), '存储里的内容不对'); assert.equal(w.store.uploads.size, 0, '还留着分段') }

for (const [what, spoil] of [
  ['缺一段', (parts) => { parts.delete(2) }],
  ['一段标记对不上', (parts) => { parts.set(2, { ...parts.get(2)!, etag: 'f'.repeat(32) }) }],
  ['一段大小不对', (parts) => { parts.set(2, { body: Buffer.from('短'), etag: 'e'.repeat(32) }) }]
] as [string, (parts: Map<number, { body: Buffer; etag: string }>) => void][]) {
  test(`收尾回一次 InvalidPart，${what}：只补这一段，自己传完`, { timeout: 30_000 }, async () => {
    const w = await setup()
    w.store.pageSize = 2 // 列分段要翻页
    w.store.atComplete = (u, n) => { if (n === 1) spoil(u.parts); return null }
    const e = w.make()
    await w.add(e)
    await until('有结果', () => status(e) === 'done' || status(e) === 'failed')
    assert.equal(status(e), 'done')
    good(w)
    assert.deepEqual(w.store.sent.slice(4), ['up1/2'], '应该只补第 2 段')
    assert.equal(w.store.begun, 1)
    assert.equal(w.store.listed, 2)
    const [said] = w.of('mpu.parts_rejected')
    assert.equal(said!.message, w.store.message)
    assert.match(said!.requestId, /^REQ\d+$/)
    assert.equal(said!.recorded.length, 4)
    assert.match(said!.recorded[1], new RegExp(`^2:${PART}:[0-9a-f]{8}$`))
    assert.equal(said!.stored.length, what === '缺一段' ? 3 : 4)
    assert.deepEqual(said!.wrong, [2])
  })
}

test('收尾回一次 InvalidPart 或 InvalidPartOrder，但分段都对得上：再收尾一次就好，一段都不重传', { timeout: 30_000 }, async () => {
  for (const code of ['InvalidPart', 'InvalidPartOrder']) {
    const w = await setup()
    w.store.atComplete = (_, n) => (n === 1 ? code : null)
    const e = w.make()
    await w.add(e)
    await until('传完', () => status(e) === 'done')
    good(w)
    assert.deepEqual([w.store.sent.length, w.store.begun, w.store.completes], [4, 1, 2])
    assert.deepEqual(w.of('mpu.parts_rejected')[0]!.wrong, [])
  }
})

test('列不出分段：撤掉，从头传一遍', { timeout: 30_000 }, async () => {
  for (const status501 of [501, 500]) {
    const w = await setup()
    w.store.listFails = status501
    w.store.atComplete = (_, n) => (n === 1 ? 'InvalidPart' : null)
    const e = w.make()
    await w.add(e)
    await until('传完', () => status(e) === 'done')
    good(w)
    assert.deepEqual([w.store.sent.length, w.store.begun, w.store.aborted], [8, 2, 1])
    assert.equal(w.of('mpu.parts_rejected')[0]!.stored, null)
    assert.equal(w.of('upload.parts_lost').length, 1)
  }
})

for (const abortFails of [0, 403]) {
  test(`一直回 InvalidPart${abortFails ? '，分段还撤不掉' : ''}：试够次数就停下；手动点重试能恢复`, { timeout: 60_000 }, async () => {
    const w = await setup()
    Object.assign(w.store, { abortFails, atComplete: () => 'InvalidPart' })
    const e = w.make()
    await w.add(e)
    await until('停下', () => status(e) === 'failed')
    const [t] = e.state().tasks
    assert.deepEqual(t!.failed[0]!.fail, { kind: 'unknown', code: 'InvalidPart' })
    assert.deepEqual([w.store.begun, w.store.completes], [3, 6], '每一轮收尾两次，一共三轮')
    assert.equal(w.store.files.size, 0)
    if (abortFails) assert.ok(w.of('upload.parts_left').length > 0)
    else assert.equal(w.store.uploads.size, 0)
    // 以前的分段一直不认，新的才认：还拿旧的那套去收尾就永远过不了。
    const old = new Set(w.store.uploads.keys())
    w.store.atComplete = (u) => (old.has(u.id) ? 'InvalidPart' : null)
    assert.equal(e.retry(t!.id), true)
    await until('重试有结果', () => status(e) === 'done' || status(e) === 'failed')
    assert.equal(status(e), 'done')
    assert.ok(w.store.files.get('a.bin')!.body.equals(w.body))
  })
}

test('重开后台后能恢复：停在收尾、停在补传，再开都能传完，只补差的', { timeout: 60_000 }, async () => {
  const w = await setup()
  let hold = true
  w.store.atComplete = async (u) => {
    if (!hold) return null
    u.parts.delete(3)
    hold = false
    await new Promise(() => {}) // 不回答，后台就在这时没了
    return null
  }
  const first = w.make()
  await w.add(first)
  await until('停在收尾', () => !hold)
  first.stop()
  // 第二个后台：收尾被拒，查出缺第 3 段，正要补的时候又没了。
  const second = w.make()
  await until('查出缺一段', () => w.of('mpu.parts_rejected').length > 0)
  second.stop()
  const third = w.make()
  await until('传完', () => status(third) === 'done')
  good(w)
  assert.equal(w.store.begun, 1)
  assert.deepEqual([...new Set(w.store.sent.slice(4))], ['up1/3'])
})

test('补传时原文件变了：照旧从头传新的内容', { timeout: 30_000 }, async () => {
  const w = await setup()
  const fresh = randomBytes(2 * PART + 9)
  w.store.atComplete = (u, n) => { if (n === 1) { u.parts.delete(1); fs.writeFileSync(w.file, fresh) } return null }
  const e = w.make()
  await w.add(e)
  await until('传完', () => status(e) === 'done')
  assert.ok(w.store.files.get('a.bin')!.body.equals(fresh))
  assert.equal(w.store.uploads.size, 0)
})

test('改名大文件收尾回 InvalidPart：撤掉分段自动重来一次；还不行就停下，旧文件还在，不留分段', { timeout: 30_000 }, async () => {
  for (const always of [false, true]) {
    const w = await setup()
    const old = Buffer.from('0123456789'.repeat(3) + '尾巴')
    w.store.files.set('旧.mp4', { body: old, etag: 'e1', meta: { 'content-type': 'video/mp4' } })
    w.store.atComplete = (_, n) => (always || n === 1 ? 'InvalidPart' : null)
    const notes: ManageNote[] = []
    const views: (ManageView | null)[] = []
    const m = w.manager(notes, views)
    assert.deepEqual(await m.rename({ current: w.current, base: '', path: '', rev: 1 }, { name: '旧.mp4', folder: false }, '新.mp4'), { ok: true })
    await until('有结果', () => notes.length > 0 || m.state()?.phase === 'stopped')
    assert.deepEqual([w.store.begun, w.store.completes, w.store.uploads.size], [2, 2, 0])
    const said = w.of('mpu.parts_rejected')
    assert.equal(said.length, always ? 2 : 1)
    assert.deepEqual([said[0]!.message, said[0]!.recorded.length, said[0]!.stored.length], [w.store.message, 4, 4])
    for (const v of views) if (v) assert.ok((v as { bytes?: number }).bytes === undefined || (v as { bytes: number }).bytes <= old.length, '进度算重了')
    if (always) {
      assert.deepEqual([...w.store.files.keys()], ['旧.mp4'])
      assert.ok(w.store.files.get('旧.mp4')!.body.equals(old))
    } else {
      assert.deepEqual([...w.store.files.keys()], ['新.mp4'])
      assert.ok(w.store.files.get('新.mp4')!.body.equals(old))
    }
  }
})

test('一千多段：翻页列全；日志只写对不上的，不会撑爆；原话里的密钥抹掉', { timeout: 30_000 }, async () => {
  const w = await setup()
  const s3 = createS3({ endpoint: w.store.endpoint, bucket: 'demo', accessKey: 'ACCESSKEY1', secretKey: 'SECRETKEY1', region: '', router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log: w.log, backoff: 1 })
  closers.push(() => s3.close())
  const o = objects(s3)
  const id = await o.begin('多段', { mark: 'm', type: 'text/plain' })
  const { parts } = w.store.uploads.get(id)!
  for (let n = 1; n <= 1200; n++) parts.set(n, { body: Buffer.from(String(n)), etag: `tag${n}` })
  const recorded = Array.from({ length: 1200 }, (_, i) => ({ etag: `"tag${i + 1}"`, size: String(i + 1).length }))
  parts.delete(7)
  parts.set(1100, { body: Buffer.from('1100'), etag: 'other' })
  w.store.message = 'key ACCESSKEY1 secret SECRETKEY1 bad'
  w.store.atComplete = () => 'InvalidPart'
  const e = await o.complete('多段', id, recorded.map((r) => r.etag), { onlyNew: false }).then(() => assert.fail('应该被拒'), (x: S3Error) => x)
  assert.deepEqual(await o.inspect('多段', id, recorded, e), [7, 1100])
  assert.equal(w.store.listed, 2)
  const said = w.of('mpu.parts_rejected')[0]!
  assert.deepEqual([said.recordedCount, said.storedCount, said.recorded, said.stored], [1200, 1199, ['7:1:tag7', '1100:4:tag1100'], ['1100:4:other']])
  assert.ok(w.of('s3.failed').some((d) => d.message && d.requestId))
  assert.ok(!/ACCESSKEY1|SECRETKEY1/.test(JSON.stringify(w.events)))
})
