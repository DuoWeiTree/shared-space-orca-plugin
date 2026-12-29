// 给测试用：单独一个进程里跑传输引擎，好真的把它杀掉，或让它只看得到一块小磁盘。
import fs from 'node:fs'
import path from 'node:path'
import { createS3 } from '../src/worker/s3/client.ts'
import { createEngine } from '../src/worker/transfer/engine.ts'

const o = JSON.parse(process.argv[2]!) as {
  dir: string; downloads: string; endpoint: string; accessKey: string; secretKey: string
  up?: string[]; down?: { name: string; folder: boolean }[]; base?: string
  /** 有进度以后，往下载盘里塞满东西。 */
  fill?: boolean
}
const log = { info: out, warn: out, error: out, hide() {} }
function out(ev: string, d: Record<string, unknown> = {}) { if (!ev.startsWith('s3.ok')) console.log(JSON.stringify({ ev, ...d })) }
const conn = { endpoint: o.endpoint, bucket: 'demo', accessKey: o.accessKey, region: '' }
let filled = false
const engine = createEngine({
  dir: o.dir, log, every: 20, delays: [50],
  downloads: async () => o.downloads,
  secretOf: async () => o.secretKey,
  connect: (c, secretKey) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1 }),
  current: () => ({ ref: 'k', conn }),
  onIdleKey() {},
  onChange(state) {
    if (o.fill && !filled && state.tasks.some((t) => t.bytes > 0)) {
      filled = true
      try { for (let n = 0; ; n++) fs.writeFileSync(path.join(o.downloads, `filler-${n}`), Buffer.alloc(4 * 1024 * 1024, 1)) } catch (e) { out('filled', { code: (e as { code?: string }).code }) }
    }
    console.log(JSON.stringify({ ev: 'state', tasks: state.tasks, files: fs.existsSync(o.downloads) ? fs.readdirSync(o.downloads) : [] }))
  }
})
if (o.up) await engine.addUpload({ current: { ref: 'k', conn }, to: o.base ?? '', label: 'x', paths: o.up })
if (o.down) engine.addDownload({ current: { ref: 'k', conn }, base: o.base ?? '', items: o.down })
