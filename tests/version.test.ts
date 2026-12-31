// 版本号：几处写的要一致；后台读得到，读不到时说得清。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fakeOrca } from '../dev/fake-orca.ts'
import { createLog } from '../src/worker/log.ts'
import { readVersion } from '../src/worker/version.ts'

const root = path.resolve(import.meta.dirname, '..')
const json = (f: string) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'))
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ss-version-'))

test('写版本的几处都和清单一致；界面代码里没有写死', () => {
  const { version } = json('orca-plugin.json')
  const lock = json('package-lock.json')
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert.deepEqual([json('package.json').version, lock.version, lock.packages[''].version], [version, version, version])
  const fixed = new RegExp(`(?<![\\d.])${version.replaceAll('.', '\\.')}(?![\\d.])`)
  for (const f of fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })) {
    if (/\.(ts|html|css)$/.test(f)) assert.doesNotMatch(fs.readFileSync(path.join(root, 'src', f), 'utf8'), fixed, `src/${f} 里写死了版本号`)
  }
})

test('读不到清单、清单坏了、没有版本：都给空的，并记下原因和错误码', () => {
  const dir = temp()
  const lines: any[] = []
  const log = createLog({ dir: path.join(dir, 'logs'), echo: (l) => lines.push(JSON.parse(l)) })
  const file = path.join(dir, 'orca-plugin.json')
  const read = (text?: string) => { if (text !== undefined) fs.writeFileSync(file, text); return readVersion(log, file) }
  assert.equal(read(), null)
  assert.deepEqual([lines[0].level, lines[0].ev, lines[0].file, lines[0].code], ['error', 'version.unreadable', file, 'ENOENT'])
  for (const bad of ['{ 坏的', 'null', '{}', '{"version":7}', '{"version":""}']) assert.equal(read(bad), null, bad)
  assert.equal(lines.length, 6)
  assert.ok(lines.every((l) => l.error.message !== ''))
  assert.equal(lines.at(-1).code, 'SS_BAD_VERSION')
  assert.equal(read('{"version":"3.4.5"}'), '3.4.5')
  assert.equal(lines.length, 6)

  const cause = Object.assign(new Error('盘坏了'), { code: 'EIO' })
  const real = fs.readFileSync
  fs.readFileSync = (() => { throw new Error('读不了', { cause }) }) as typeof fs.readFileSync
  try { assert.equal(readVersion(log, file), null) } finally { fs.readFileSync = real }
  assert.deepEqual([lines.at(-1).code, lines.at(-1).error.cause.code], ['EIO', 'EIO'])
})

test('后台把清单里的版本交给面板，启动日志里也有；没连接时一样', async () => {
  process.env.SHARED_SPACE_ORCA_HOME = temp()
  const { default: activate, deactivate } = await import('../src/worker.ts')
  const { version } = json('orca-plugin.json')
  const o = fakeOrca()
  activate(o.orca)
  try {
    for (let i = 0; i < 100 && (await o.request('conn.get')).state.phase !== 'setup'; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal((await o.request('conn.get')).version, version)
    const said = o.posts.filter((p) => p.event === 'conn.changed').map((p) => (p.payload as { version: unknown }).version)
    assert.ok(said.length > 0 && said.every((v) => v === version))
    assert.equal(o.logs.map((l) => JSON.parse(l)).find((l) => l.ev === 'worker.start').version, version)
  } finally { await deactivate() }
})
