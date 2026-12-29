// 测试自己不能把磁盘占满：空间不够不开跑；报错、被中断都要把临时存储和大文件删干净。
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { bigSkip } from '../dev/big.ts'
import { rustfsMissing } from '../dev/rustfs.ts'

const skip = await rustfsMissing()

test('大文件测试：没指定文件夹、空间不够，都不跑，并说清原因', () => {
  assert.match(String(bigSkip(undefined, 1)), /SS_BIG_DIR/)
  assert.match(String(bigSkip(os.tmpdir(), 10 ** 9)), /要 1000000000 GB，只剩 [\d.]+ GB/)
  assert.equal(bigSkip(os.tmpdir(), 0), false)
})

for (const how of ['SIGTERM', 'SIGINT', 'throw']) {
  test(`${how === 'throw' ? '报错' : `收到 ${how}`}：临时存储和大文件都不留下`, { skip, timeout: 60_000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-leave-'))
    try {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, 'leave-child.ts'), root, how], { stdio: ['ignore', 'pipe', 'pipe'] })
      const gone = once(child, 'exit')
      let err = ''
      child.stderr.on('data', (d) => { err += d })
      const said = await Promise.race([once(child.stdout, 'data'), gone.then(() => { throw new Error(`没起来就退出了：${err}`) })])
      const { dir, name } = JSON.parse(String(said[0])) as { dir: string; name: string }
      assert.ok(dir.startsWith(root))
      if (how !== 'throw') { assert.ok(fs.existsSync(dir)); child.kill(how as NodeJS.Signals) }
      const [code] = await gone as [number]
      assert.equal(code, { SIGTERM: 143, SIGINT: 130, throw: 1 }[how], err)
      assert.deepEqual(fs.readdirSync(root), [])
      const { stdout } = await promisify(execFile)('docker', ['ps', '-aq', '--filter', `name=${name}`])
      assert.equal(stdout, '')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}
