// 5 GB 以上的文件真的改一次名：一次复制不了，要分段。
// 要 13 GB 空闲，平时不跑：SS_BIG_DIR=某个空间够的目录 时才跑，用完即删。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { call, makeBucket, rustfsMissing, startRustfs, uploadsLeft } from '../dev/rustfs.ts'
import type { Log } from '../src/worker/log.ts'
import { createManager } from '../src/worker/manage/manager.ts'
import { createS3 } from '../src/worker/s3/client.ts'

const root = process.env.SS_BIG_DIR
const room = root ? fs.statfsSync(root) : null
const skip = !root ? '没有给 SS_BIG_DIR' : room!.bavail * room!.bsize < 13 * 2 ** 30 ? '磁盘空闲不到 13 GB' : await rustfsMissing()
const PART = 128 * 1024 * 1024
const PARTS = 41 // 5.1 GB，再加一小段零头

test('5 GB 以上的文件改名：内容和类型不变，不留分段，旧的没了', { skip, timeout: 280_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(root!, 'ss-big-'))
  fs.mkdirSync(path.join(dir, 'data'))
  const store = await startRustfs(path.join(dir, 'data'))
  const events: string[] = []
  const log: Log = { info: (ev) => { events.push(ev) }, warn: (ev, d) => { events.push(`${ev} ${JSON.stringify(d)}`) }, error: (ev, d) => { events.push(`${ev} ${JSON.stringify(d)}`) }, hide() {} }
  const conn = { endpoint: store.endpoint, bucket: 'demo', accessKey: store.accessKey, region: '' }
  const current = { ref: 'k', conn }
  const s3 = createS3({ ...conn, secretKey: store.secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log })
  try {
    await makeBucket(store, 'demo')
    // 两块随机内容轮着拼，免得段的次序错了看不出来。
    const seeds = [randomBytes(PART), randomBytes(PART)]
    for (const [i, body] of seeds.entries()) await s3.call('test.prepare', { method: 'PUT', key: `seed${i}`, body })
    const tail = randomBytes(12_345)
    const id = /<UploadId>([^<]+)/.exec((await s3.call('test.prepare', { method: 'POST', key: '大视频.mp4', query: { uploads: '' }, headers: { 'content-type': 'video/mp4', 'x-amz-meta-from': 'camera' } })).body.toString())![1]!
    const tags: string[] = []
    for (let i = 0; i < PARTS; i++) {
      const r = await s3.call('test.prepare', { method: 'PUT', key: '大视频.mp4', query: { partNumber: String(i + 1), uploadId: id }, headers: { 'x-amz-copy-source': `/demo/seed${i % 2}` } })
      tags.push(/<ETag>(.*?)<\/ETag>/.exec(r.body.toString())![1]!)
    }
    const last = await s3.call('test.prepare', { method: 'PUT', key: '大视频.mp4', query: { partNumber: String(PARTS + 1), uploadId: id }, body: tail })
    tags.push(String(last.headers.etag))
    await s3.call('test.prepare', { method: 'POST', key: '大视频.mp4', query: { uploadId: id }, body: Buffer.from(`<CompleteMultipartUpload>${tags.map((t, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${t}</ETag></Part>`).join('')}</CompleteMultipartUpload>`) })
    for (const i of [0, 1]) await s3.call('test.prepare', { method: 'DELETE', key: `seed${i}` })

    let tell: (v: { kind: string }) => void = () => {}
    const noted = new Promise<{ kind: string }>((ok) => { tell = ok })
    const m = createManager({
      dir: path.join(dir, 'm'), log, secretOf: async () => store.secretKey, current: () => current, using: () => 0, onIdleKey() {}, onChange: (v) => { if (v?.phase === 'stopped' || v?.phase === 'ended') tell({ kind: JSON.stringify(v) }) }, onNote: tell,
      connect: (c, secretKey) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log })
    })
    m.load()
    const began = Date.now()
    assert.deepEqual(await m.rename({ current, base: '', path: '', rev: 1 }, { name: '大视频.mp4', folder: false }, '定稿.mp4'), { ok: true })
    assert.equal((await noted).kind, 'renamed')
    m.stop()
    console.log(`改名 ${((PARTS * PART) / 2 ** 30).toFixed(2)} GB 用了 ${Date.now() - began} 毫秒`)

    const r = await call(store, 'GET', `/demo/${encodeURIComponent('定稿.mp4')}`)
    assert.deepEqual([Number(r.headers.get('content-length')), r.headers.get('content-type'), r.headers.get('x-amz-meta-from')], [PARTS * PART + tail.length, 'video/mp4', 'camera'])
    const want = createHash('sha256')
    for (let i = 0; i < PARTS; i++) want.update(seeds[i % 2]!)
    want.update(tail)
    const got = createHash('sha256')
    for await (const d of r.body as unknown as AsyncIterable<Uint8Array>) got.update(d)
    assert.equal(got.digest('hex'), want.digest('hex'))
    assert.equal((await call(store, 'HEAD', `/demo/${encodeURIComponent('大视频.mp4')}`)).status, 404)
    assert.equal(await uploadsLeft(store, 'demo', '定稿.mp4'), 0)
    assert.ok(!events.some((e) => e.startsWith('manage.stopped')), events.join('\n').slice(0, 2000))
  } finally {
    s3.close()
    await store.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
