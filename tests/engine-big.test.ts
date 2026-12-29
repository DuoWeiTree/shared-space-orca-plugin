// 2 GB 以上的文件来回一趟。平时不跑：SS_BIG_DIR=某个空间够的文件夹 时才跑，不够就跳过并说明；怎么结束都会删。
// 本机的原文件是稀疏的，几乎不占空间；存储里一份、下载回来一份，最多约 4.1 GB。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { bigDir, bigSkip } from '../dev/big.ts'
import { makeBucket, rustfsMissing, startRustfs } from '../dev/rustfs.ts'
import type { Log } from '../src/worker/log.ts'
import { createS3 } from '../src/worker/s3/client.ts'
import { createEngine } from '../src/worker/transfer/engine.ts'

const SIZE = 2 ** 31 + 5 * 1024 * 1024 + 3 // 比 2 GB 多一点，不是整段
const root = process.env.SS_BIG_DIR
const skip = bigSkip(root, 6) || await rustfsMissing()

const sumOf = async (file: string) => {
  const h = createHash('sha256')
  for await (const d of fs.createReadStream(file, { highWaterMark: 4 << 20 })) h.update(d as Buffer)
  return h.digest('hex')
}

test('2 GB 以上的文件来回一趟，逐字节一致', { skip, timeout: 170_000 }, async (t) => {
  const dir = bigDir(root!)
  fs.mkdirSync(path.join(dir, 'data'))
  const store = await startRustfs(path.join(dir, 'data'))
  let peak = 0
  const mem = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 100)
  const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
  const conn = { endpoint: store.endpoint, bucket: 'demo', accessKey: store.accessKey, region: '' }
  const current = { ref: 'k', conn }
  let done: () => void = () => {}
  let fail: (e: Error) => void = () => {}
  const engine = createEngine({
    dir, log, downloads: async () => path.join(dir, 'down'), secretOf: async () => store.secretKey, current: () => current, onIdleKey() {},
    connect: (c, secretKey) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log }),
    onChange: (s) => { if (s.tasks.some((x) => x.status === 'failed')) return fail(new Error(JSON.stringify(s.tasks))); if (s.tasks.length > 0 && s.tasks.every((x) => x.status === 'done')) done() }
  })
  try {
    await makeBucket(store, 'demo')
    const src = path.join(dir, 'big.bin')
    const fd = fs.openSync(src, 'w')
    const mark = Buffer.alloc(8)
    for (let at = 0; at < SIZE - 8; at += 1 << 20) { // 每 1 MB 写上自己的位置，错位或漏段才看得出来
      mark.writeDoubleBE(at + 1)
      fs.writeSync(fd, mark, 0, 8, at)
    }
    fs.writeSync(fd, 'end', SIZE - 3)
    fs.closeSync(fd)
    const want = sumOf(src)
    const wait = async () => { await new Promise<void>((ok, no) => { done = ok; fail = no }); engine.clear(null) }
    let at = Date.now()
    await engine.addUpload({ current, to: '', label: '', paths: [src] })
    await wait()
    console.log(`上传 ${Date.now() - at} 毫秒`)
    await want
    fs.rmSync(src)
    at = Date.now()
    engine.addDownload({ current, base: '', items: [{ name: 'big.bin', folder: false }] })
    await wait()
    console.log(`下载 ${Date.now() - at} 毫秒，内存最高 ${Math.round(peak / 2 ** 20)} MB`)
    const got = path.join(dir, 'down/big.bin')
    assert.equal(fs.statSync(got).size, SIZE)
    assert.equal(await sumOf(got), await want)
  } finally {
    clearInterval(mem)
    engine.stop()
    await store.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
