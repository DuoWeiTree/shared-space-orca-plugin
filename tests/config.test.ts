import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createConfig, normalizeInput, type Secrets } from '../src/worker/config.ts'
import type { Log } from '../src/worker/log.ts'

const conn = { endpoint: 'https://files.example.test', bucket: 'demo', accessKey: 'AK', region: '', name: 'demo', startFolder: '' }
function setup(over: Partial<Secrets> = {}) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-cfg-')), 'home')
  const vault = new Map<string, string>()
  const events: string[] = []
  const put = (ev: string) => { events.push(ev) }
  const log: Log = { info: put, warn: put, error: put, hide() {} }
  const secrets: Secrets = {
    protection: async () => 'os-keyring', get: async (k) => vault.get(k) ?? null,
    set: async (k, v) => { vault.set(k, v) }, delete: async (k) => { vault.delete(k) }, ...over
  }
  const make = (inUse?: (ref: string) => boolean) => createConfig({ dir, secrets, log, inUse })
  return { dir, file: path.join(dir, 'config.json'), vault, events, make }
}

test('存了再读；文件里没有私有密钥，别人读不了', async () => {
  const s = setup()
  const saved = await s.make().replace(conn, 'SECRET-1')
  assert.equal(saved.memoryOnly, false)
  assert.deepEqual(await s.make().load(), { conn, secret: 'SECRET-1', ref: [...s.vault.keys()][0], memoryOnly: false })
  assert.doesNotMatch(fs.readFileSync(s.file, 'utf8'), /SECRET-1/)
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.file).mode & 0o077, 0)
})

test('换新的以后，旧密钥不留', async () => {
  const s = setup()
  const c = s.make()
  await c.replace(conn, 'SECRET-1')
  await c.replace({ ...conn, bucket: 'two' }, 'SECRET-2')
  assert.deepEqual([...s.vault.values()], ['SECRET-2'])
  assert.equal((await s.make().load()).conn?.bucket, 'two')
})

test('设置写不进去：抛错，原来的设置和密钥都还在，新密钥不留', async () => {
  const s = setup()
  const c = s.make()
  await c.replace(conn, 'SECRET-1')
  const rename = fs.promises.rename
  let n = 0
  fs.promises.rename = async (a, b) => { if (++n === 2) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return rename(a, b) }
  try { await assert.rejects(c.replace({ ...conn, bucket: 'two' }, 'SECRET-2'), /disk full/) } finally { fs.promises.rename = rename }
  assert.deepEqual([...s.vault.values()], ['SECRET-1'])
  assert.deepEqual(await s.make().load(), { conn, secret: 'SECRET-1', ref: [...s.vault.keys()][0], memoryOnly: false })
})

test('没有加密存储，或存的时候出错：只留内存，重启后要重填', async () => {
  for (const over of [{ protection: async () => 'unavailable' }, { set: async () => { throw new Error('locked') } }] as Partial<Secrets>[]) {
    const s = setup(over)
    const c = s.make()
    const saved = await c.replace(conn, 'SECRET-1')
    assert.equal(saved.memoryOnly, true)
    assert.match(saved.ref, /^mem-/)
    assert.equal(await c.secretOf(saved.ref), 'SECRET-1')
    assert.deepEqual(await s.make().load(), { conn, secret: null, ref: null, memoryOnly: true })
    assert.doesNotMatch(fs.readFileSync(s.file, 'utf8'), /SECRET-1/)
  }
})

test('断开：设置和密钥都没了；密钥删不掉时说出来，下次启动补删', async () => {
  const s = setup()
  await s.make().replace(conn, 'SECRET-1')
  assert.deepEqual(await s.make().clear(), { secretLeft: false })
  assert.equal(s.vault.size, 0)
  assert.equal((await s.make().load()).conn, null)

  let broken = true
  const t = setup({ delete: async (k) => { if (broken) throw new Error('locked'); t.vault.delete(k) } })
  await t.make().replace(conn, 'SECRET-1')
  assert.deepEqual(await t.make().clear(), { secretLeft: true })
  assert.equal((await t.make().load()).conn, null)
  assert.equal(t.vault.size, 1)
  broken = false
  await t.make().load()
  assert.equal(t.vault.size, 0)
})

test('设置文件坏了：当作没设置过，坏文件改名留底', async () => {
  const s = setup()
  fs.mkdirSync(s.dir, { recursive: true })
  for (const bad of ['{ not json', '{"version":1,"conn":{"endpoint":5}}', 'null']) {
    fs.writeFileSync(s.file, bad)
    assert.equal((await s.make().load()).conn, null)
  }
  assert.ok(fs.readdirSync(s.dir).filter((f) => f.startsWith('config.broken-')).length >= 1)
  assert.ok(s.events.includes('config.broken'))
})

test('读不出密钥：设置还在，提示重填，不会把密钥删掉', async () => {
  let locked = false
  const s = setup({ get: async (k) => { if (locked) throw new Error('locked'); return s.vault.get(k) ?? null } })
  await s.make().replace(conn, 'SECRET-1')
  locked = true
  const r = await s.make().load()
  assert.deepEqual([r.conn?.bucket, r.secret, s.vault.size], ['demo', null, 1])
})

test('自动去掉粘贴时带进来的空白、斜杠和桶名', () => {
  const base = { endpoint: ' https://Files.example.test:9000/ \n', bucket: ' /demo/ ', accessKey: 'AK\u200b ', secretKey: '\tSK \n', region: ' ', name: '', startFolder: '/a/b c/' }
  assert.deepEqual(normalizeInput(base), { ok: true, conn: { endpoint: 'https://files.example.test:9000', bucket: 'demo', accessKey: 'AK', region: '', name: 'demo', startFolder: 'a/b c' }, secretKey: 'SK' })
  const e = (endpoint: string) => { const r = normalizeInput({ ...base, endpoint }); return r.ok ? r.conn.endpoint : r.fail.kind }
  assert.equal(e('http://10.0.0.8:9000/demo'), 'http://10.0.0.8:9000')
  for (const bad of ['files.example.test', '10.0.0.8:9000', 'ftp://a.test', 'http://', 'https://a.test/other/path', 'https://u:p@a.test', '']) assert.equal(e(bad), 'address', bad)
})

test('旧密钥还有任务在用：先留着，用完即删；断开时一起删', async () => {
  const s = setup()
  const busy = new Set<string>()
  const c = s.make((r) => busy.has(r))
  const one = (await c.replace(conn, 'SECRET-1')).ref
  busy.add(one)
  const two = (await c.replace({ ...conn, accessKey: 'AK2' }, 'SECRET-2')).ref
  assert.equal(await c.secretOf(one), 'SECRET-1')
  assert.equal((await c.load()).ref, two)
  assert.equal(await c.secretOf(one), 'SECRET-1')
  busy.clear()
  await c.release(two) // 正在用的那把不受影响
  await c.release(one)
  assert.deepEqual([...s.vault.values()], ['SECRET-2'])
  assert.equal(await c.secretOf(one), null)

  busy.add(two)
  await c.replace(conn, 'SECRET-3')
  assert.equal(s.vault.size, 2)
  assert.deepEqual(await c.clear(), { secretLeft: false })
  assert.equal(s.vault.size, 0)
})

test('旧密钥留着的时候后台被停，任务也没了：下次启动删掉；没有 held 的旧设置文件照样能读', async () => {
  const s = setup()
  const c = s.make(() => true)
  await c.replace(conn, 'SECRET-1')
  await c.replace(conn, 'SECRET-2')
  assert.equal(s.vault.size, 2)
  assert.equal((await s.make().load()).secret, 'SECRET-2')
  assert.equal(s.vault.size, 1)
  const raw = JSON.parse(fs.readFileSync(s.file, 'utf8'))
  delete raw.held
  fs.writeFileSync(s.file, JSON.stringify(raw))
  assert.equal((await s.make().load()).secret, 'SECRET-2')
})

test('两次更换挤在一起：不留多余的密钥', async () => {
  const s = setup()
  const c = s.make()
  await Promise.all([c.replace(conn, 'SECRET-1'), c.replace(conn, 'SECRET-2'), c.load()])
  assert.deepEqual([...s.vault.values()], ['SECRET-2'])
})
