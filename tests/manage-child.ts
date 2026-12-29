// 给测试用：单独一个进程里跑改名和删除，好真的把它杀掉。
import { createManager } from '../src/worker/manage/manager.ts'
import { createS3 } from '../src/worker/s3/client.ts'

const o = JSON.parse(process.argv[2]!) as { dir: string; endpoint: string; bucket: string; accessKey: string; secretKey: string; kind: 'rename' | 'delete'; name: string; to?: string }
const out = (ev: string, d: object = {}) => console.log(JSON.stringify({ ev, ...d }))
const log = { info: out, warn: out, error: out, hide() {} }
const current = { ref: 'k', conn: { endpoint: o.endpoint, bucket: o.bucket, accessKey: o.accessKey, region: '' } }
const m = createManager({
  dir: o.dir, log, every: 1, secretOf: async () => o.secretKey, current: () => current, using: () => 0, onIdleKey() {}, onNote: (n) => out('note', n),
  connect: (c, secretKey) => createS3({ ...c, secretKey, router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1 }),
  onChange: (v) => { out('state', { ...v }); if (v?.phase === 'confirm') void m.act(v.id, 'confirm') }
})
m.load()
const at = { current, base: '', path: '', rev: 1 }
const item = { name: o.name, folder: true }
out('answer', { r: await (o.kind === 'rename' ? m.rename(at, item, o.to!) : m.count(at, [item])) })
setInterval(() => {}, 1000)
