// 2 GB 以上的文件来回一趟。要 7 GB 空闲，不够就跳过并说明；用完即删。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { makeBucket, rustfsMissing, startRustfs } from '../dev/rustfs.ts'
import type { Log } from '../src/worker/log.ts'
import { createS3 } from '../src/worker/s3/client.ts'
import { createEngine } from '../src/worker/transfer/engine.ts'

const SIZE = 2 ** 31 + 5 * 1024 * 1024 + 3 // 比 2 GB 多一点，不是整段
const room = fs.statfsSync(os.tmpdir())
const skip = (await rustfsMissing()) || (room.bavail * room.bsize < 7 * 2 ** 30 ? '磁盘空闲不到 7 GB' : false)

const sumOf = async (file: string) => {
  const h = createHash('sha256')
  for await (const d of fs.createReadStream(file, { highWaterMark: 4 << 20 })) h.update(d as Buffer)
  return h.digest('hex')
}

test('2 GB 以上的文件来回一趟，逐字节一致', { skip, timeout: 170_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-big-'))
  const store = await startRustfs()
  let peak = 0
  const mem = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 100)
  const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
  const conn = { endpoint: store.endpoint, bucket: 'demo', accessKey: store.accessKey, region: '' }
  const current = { ref: 'k', conn }
  let done: () => void = () => {}
  const engine = createEngine({
    dir, log, downloads: async () => path.join(dir, 'down'), secretOf: async () => store.secretKey, current: () => current, onIdleKey() {},
    connect: (c, secretKey) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log }),
    onChange: (s) => { if (s.tasks.some((x) => x.status === 'failed')) throw new Error(JSON.stringify(s.tasks)); if (s.tasks.length > 0 && s.tasks.every((x) => x.status === 'done')) done() }
  })
  try {
    await makeBucket(store, 'demo')
    const src = path.join(dir, 'big.bin')
    const fd = fs.openSync(src, 'w')
    const block = randomBytes(1 << 20)
    for (let at = 0; at < SIZE; at += block.length) { // 每一块都不一样，错位或漏段才看得出来
      block.writeDoubleBE(at, 0)
      fs.writeSync(fd, block, 0, Math.min(block.length, SIZE - at), at)
    }
    fs.closeSync(fd)
    const want = sumOf(src)
    const wait = async () => { await new Promise<void>((ok) => { done = ok }); engine.clear(null) }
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
