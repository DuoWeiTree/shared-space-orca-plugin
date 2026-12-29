// 只能由 `orca plugin test` 跑：用 Orca 自带的测试工具确认没有会被拒绝的调用。
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('后台能启动，没有越权的调用；没有加密存储时也说得清', async () => {
  process.env.SHARED_SPACE_ORCA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-kit-'))
  const main = await import('../src/worker.ts')
  const worker = await mountWorker(main, { host: mockHost() })
  for (let i = 0; i < 100 && (await worker.request('conn.get')).state.phase !== 'setup'; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal((await worker.request('conn.get')).state.phase, 'setup')
  const bad = await worker.request('conn.save', { endpoint: 'files.example.test', bucket: 'b', accessKey: 'a', secretKey: 's', region: '', name: '', startFolder: '' })
  assert.equal(!bad.ok && bad.fail.kind, 'address')
  assert.deepEqual(worker.refusals, [])
  assert.ok(worker.host.callsOf('statusBar.update').length > 0)
  await worker.deactivate()
})
