// 面板这边：请求排队、数拖进来的东西、分块。
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mock, test } from 'node:test'
import * as zlib from 'node:zlib'
import { base64, crc32, DROP_LIMIT, handOver, look } from '../src/panel/drop.ts'
import { createRequests, type Request } from '../src/panel/rpc.ts'

/** 照 Orca 的规矩：10 秒内超过上限就挡下，并说要等多久。 */
function gate(limit = 120) {
  const times: number[] = []
  const got: { name: string; input: any; at: number }[] = []
  let refused = 0
  const send = async (name: string, input: unknown) => {
    const now = Date.now()
    while (times.length > 0 && now - times[0]! >= 10_000) times.shift()
    if (times.length >= limit) { refused++; throw Object.assign(new Error('rate_limited'), { code: 'rate_limited', retryAfterMs: times[0]! + 10_000 - now }) }
    times.push(now)
    got.push({ name, input, at: now })
    return { id: 'x' }
  }
  return { send, got, refused: () => refused }
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

test('排队：不超过每 10 秒的上限；交内容占满时，人点的照样马上发；次序不乱', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const g = gate()
    const request = createRequests(g.send, () => {})
    const all = Array.from({ length: 300 }, (_, seq) => request('drop.chunk', { id: 'x', seq, data: '' }, { bulk: true }))
    await flush()
    assert.equal(g.got.length, 110)
    void request('conn.get')
    await flush()
    assert.equal(g.got.at(-1)!.name, 'conn.get')
    for (let i = 0; i < 35; i++) { mock.timers.tick(1_000); await flush() }
    await Promise.all(all)
    assert.equal(g.refused(), 0)
    assert.deepEqual(g.got.filter((x) => x.name === 'drop.chunk').map((x) => x.input.seq), Array.from({ length: 300 }, (_, i) => i))
  } finally { mock.timers.reset() }
})

test('被挡下：按给的时间等，再发一遍，不丢不重；别的错误照样抛出', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  try {
    const g = gate(40) // 比自己以为的上限低，例如别的页面也在发
    const request = createRequests(g.send, () => {})
    const all = Array.from({ length: 100 }, (_, seq) => request('drop.chunk', { id: 'x', seq, data: '' }, { bulk: true }))
    for (let i = 0; i < 60; i++) { await flush(); mock.timers.tick(1_000) }
    await Promise.all(all)
    assert.ok(g.refused() > 0)
    assert.deepEqual(g.got.map((x) => x.input.seq).sort((a, b) => a - b), Array.from({ length: 100 }, (_, i) => i))
  } finally { mock.timers.reset() }
  const bad = createRequests(async () => { throw Object.assign(new Error('x'), { code: 'unavailable' }) }, () => {})
  await assert.rejects(bad('conn.get'), /x/)
})

test('核对码和编码与标准一致', () => {
  const a = randomBytes(100_003)
  assert.equal(crc32(a.subarray(60_000), crc32(a.subarray(0, 60_000))), zlib.crc32(a))
  assert.equal(base64(a), a.toString('base64'))
})

type Tree = { [name: string]: Tree | Buffer | number }
const entry = (name: string, x: Tree | Buffer | number): FileSystemEntry => {
  if (typeof x === 'number' || Buffer.isBuffer(x)) {
    const file = typeof x === 'number' ? { size: x, lastModified: 5 } : new File([new Uint8Array(x)], name, { lastModified: 5 })
    return { name, isDirectory: false, isFile: true, file: (ok: (f: File) => void) => ok(file as File) } as unknown as FileSystemEntry
  }
  return { name, isDirectory: true, isFile: false, createReader: () => {
    const left = Object.entries(x).map(([n, v]) => entry(n, v))
    return { readEntries: (ok: (e: FileSystemEntry[]) => void) => ok(left.splice(0, 100)) }
  } } as unknown as FileSystemEntry
}

test('先数再读：20 MB 刚好可以，多一个字节就不读；数得清文件和文件夹', async () => {
  const edge = await look([entry('a', DROP_LIMIT - 1), entry('夹', { b: 1 })])
  assert.deepEqual([edge.big, edge.bytes, edge.files, edge.folders], [false, DROP_LIMIT, 1, 1])
  assert.equal((await look([entry('a', DROP_LIMIT), entry('b', 1)])).big, true)
  const many = await look([entry('夹', Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`f${i}`, 1])))])
  assert.equal(many.found.length, 250, '一次只给 100 个，要读完')
})

test('交接：每条消息不超过 64 KiB，拼起来逐字节一致', async () => {
  const tree: Tree = { 空: {}, 大: randomBytes(200_000), 零: Buffer.alloc(0), 多: Object.fromEntries(Array.from({ length: 900 }, (_, i) => [`一个比较长的文件名字用来撑大清单 ${i}.txt`, randomBytes(i % 50)])) }
  const d = await look([entry('夹', tree)])
  const seen: [string, any][] = []
  const request = (async (name: string, input: unknown) => {
    assert.ok(Buffer.byteLength(JSON.stringify({ name, input })) <= 65_536 - 500, name)
    seen.push([name, input])
    return { id: 'x' }
  }) as unknown as Request
  await handOver(d, { rev: 1, path: 'p/' }, request)
  const items = seen.filter(([n]) => n === 'drop.items').flatMap(([, i]) => i.items)
  const body = Buffer.concat(seen.filter(([n]) => n === 'drop.chunk').map(([, i]) => Buffer.from(i.data, 'base64')))
  assert.deepEqual([items.length, body.length], [903, d.bytes])
  assert.deepEqual(items[0], { rel: '夹/空/', size: 0, mtime: 0 })
  assert.ok(body.subarray(0, 200_000).equals(tree['大'] as Buffer))
  assert.equal(seen.at(-1)![1].crc, zlib.crc32(body))
  assert.deepEqual([seen[0]![1].kind, seen[0]![1].count], ['folder', 903])

  const fail = (async (name: string) => { seen.push([name, null]); if (name === 'drop.chunk') throw new Error('gone'); return { id: 'x' } }) as unknown as Request
  await assert.rejects(handOver(d, { rev: 1, path: '' }, fail), /gone/)
  assert.equal(seen.at(-1)![0], 'drop.abort')
})
