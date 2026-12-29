import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ConnInput, ConnState, FailKind, SavedConn } from '../src/protocol.ts'
import type { Config } from '../src/worker/config.ts'
import { createConnection } from '../src/worker/connection.ts'
import type { Log } from '../src/worker/log.ts'
import { S3Error, type S3 } from '../src/worker/s3/client.ts'

const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
const input = (over: Partial<ConnInput> = {}): ConnInput => ({ endpoint: 'http://a.test', bucket: 'good', accessKey: 'AK', secretKey: 'SK', region: '', name: '', startFolder: '', ...over })
const saved = (bucket: string): SavedConn => ({ endpoint: 'http://a.test', bucket, accessKey: 'AK', region: '', name: bucket, startFolder: '' })

function setup(stored: { conn: SavedConn; secret: string | null } | null = null, replaceFails = false) {
  /** 每个桶现在的结果：'ok'、失败原因，或一个要等的 Promise。 */
  const world: Record<string, 'ok' | FailKind | Promise<void>> = { good: 'ok', good2: 'ok' }
  const calls: string[] = []
  const closed: string[] = []
  const used: string[] = []
  const states: ConnState[] = []
  let disk = stored
  const config: Config = {
    load: async () => ({ conn: disk?.conn ?? null, secret: disk?.secret ?? null, ref: disk ? 'sk-1' : null, memoryOnly: false }),
    replace: async (conn, secret) => { if (replaceFails) throw new Error('disk full'); disk = { conn, secret }; return { ref: 'sk-1', memoryOnly: false } },
    secretOf: async () => null, release: async () => {}, tidy: async () => {},
    clear: async () => { disk = null; return { secretLeft: false } }
  }
  const connection = createConnection({
    config, log, onChange: (s) => states.push(s), retryDelays: [5, 10], heartbeat: 25,
    makeS3: (conn, secret): S3 => {
      used.push(secret)
      return {
        r2: false,
        close: () => { closed.push(conn.bucket) },
        call: async () => assert.fail('连接只用得到列目录'),
        log,
        sourceOf: () => assert.fail('连接只用得到列目录'),
        listPage: async () => {
          calls.push(conn.bucket)
          const now = world[conn.bucket] ?? 'bucket'
          if (now instanceof Promise) await now
          else if (now !== 'ok') throw new S3Error(now, 'TEST')
          return { folders: ['x'], files: [], etags: [], next: null }
        }
      }
    }
  })
  return { connection, world, calls, closed, used, states, disk: () => disk }
}
const until = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(ok(), '等了 2 秒还没到') }

test('第一次连上：存下来，状态可以给面板看，不含私有密钥', async (t) => {
  const s = setup(); t.after(() => s.connection.stop())
  await s.connection.start()
  assert.equal(s.connection.state().phase, 'setup')
  const r = await s.connection.save(input())
  assert.equal(r.ok, true)
  assert.deepEqual([r.state.phase, r.state.rev, r.state.conn?.name], ['connected', 1, 'good'])
  assert.equal(s.disk()?.secret, 'SK')
  assert.doesNotMatch(JSON.stringify(s.states), /SK/)
})

test('新设置没通过：原来的照用，什么都没改', async (t) => {
  const s = setup({ conn: saved('good'), secret: 'OLD' }); t.after(() => s.connection.stop())
  await s.connection.start()
  s.world.bad = 'auth'
  const r = await s.connection.save(input({ bucket: 'bad' }))
  assert.deepEqual([r.ok, !r.ok && r.fail.kind, r.state.phase, r.state.conn?.bucket, r.state.rev], [false, 'auth', 'connected', 'good', 1])
  assert.deepEqual(s.disk(), { conn: saved('good'), secret: 'OLD' })
  assert.deepEqual(s.closed, ['bad'])
})

test('通过了才切换：rev 加一，旧的关掉；没填私有密钥就用原来那把', async (t) => {
  const s = setup({ conn: saved('good'), secret: 'OLD' }); t.after(() => s.connection.stop())
  await s.connection.start()
  const r = await s.connection.save(input({ bucket: 'good2', secretKey: '' }))
  assert.deepEqual([r.ok, r.state.rev, s.used.at(-1), s.disk()?.secret], [true, 2, 'OLD', 'OLD'])
  assert.deepEqual(s.closed, ['good'])
})

test('检查通过但存不下来：原来的照用', async (t) => {
  const s = setup({ conn: saved('good'), secret: 'OLD' }, true); t.after(() => s.connection.stop())
  await s.connection.start()
  const r = await s.connection.save(input({ bucket: 'good2' }))
  assert.deepEqual([r.ok, !r.ok && r.fail.kind, r.state.conn?.bucket, r.state.phase], [false, 'local', 'good', 'connected'])
})

test('没有可用的私有密钥时直接说，不去连', async (t) => {
  const s = setup({ conn: saved('good'), secret: null }); t.after(() => s.connection.stop())
  await s.connection.start()
  assert.deepEqual([s.connection.state().phase, s.connection.state().fail?.kind, s.calls.length], ['failed', 'no-secret', 0])
  const r = await s.connection.save(input({ secretKey: ' ' }))
  assert.equal(!r.ok && r.fail.kind, 'no-secret')
})

test('连点两次：只认最后一次', async (t) => {
  const s = setup(); t.after(() => s.connection.stop())
  await s.connection.start()
  let open = () => {}
  s.world.slow = new Promise((r) => { open = r })
  const first = s.connection.save(input({ bucket: 'slow' }))
  const second = await s.connection.save(input())
  open()
  const late = await first
  assert.deepEqual([second.ok, late.ok, !late.ok && late.superseded], [true, false, true])
  assert.equal(s.connection.state().conn?.bucket, 'good')
})

test('检查到一半断开：检查结果作废，不会又连回来', async (t) => {
  const s = setup(); t.after(() => s.connection.stop())
  await s.connection.start()
  let open = () => {}
  s.world.slow = new Promise((r) => { open = r })
  const p = s.connection.save(input({ bucket: 'slow' }))
  await s.connection.disconnect()
  open()
  assert.equal((await p).ok, false)
  assert.deepEqual([s.connection.state().phase, s.disk()], ['setup', null])
})

test('断网：重连中，次数往上走；恢复后自动连上，rev 不变', async (t) => {
  const s = setup({ conn: saved('good'), secret: 'OLD' }); t.after(() => s.connection.stop())
  await s.connection.start()
  s.world.good = 'timeout'
  s.connection.report(new S3Error('timeout', 'X'), s.connection.state().rev)
  assert.deepEqual([s.connection.state().phase, s.connection.state().attempt], ['reconnecting', 1])
  await until(() => s.connection.state().attempt >= 3)
  s.world.good = 'ok'
  await until(() => s.connection.state().phase === 'connected')
  assert.deepEqual([s.connection.state().rev, s.connection.state().fail, s.connection.state().attempt], [1, null, 0])
})

test('没人操作时也能发现断网', async (t) => {
  const s = setup({ conn: saved('good'), secret: 'OLD' }); t.after(() => s.connection.stop())
  await s.connection.start()
  s.world.good = 'network'
  await until(() => s.connection.state().phase === 'reconnecting')
})

test('一打开就连不上：继续自动重连；密钥不对则停下等人处理，可以手动重试', async (t) => {
  const s = setup({ conn: saved('good'), secret: 'OLD' }); t.after(() => s.connection.stop())
  s.world.good = 'refused'
  await s.connection.start()
  assert.deepEqual([s.connection.state().phase, s.connection.state().fail?.kind], ['reconnecting', 'refused'])
  s.world.good = 'auth'
  await until(() => s.connection.state().phase === 'failed')
  const n = s.calls.length
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(s.calls.length, n)
  s.world.good = 'ok'
  assert.equal((await s.connection.retry()).phase, 'connected')
})

test('某个文件夹没权限不影响连接；旧连接晚到的失败不算数', async (t) => {
  const s = setup({ conn: saved('good'), secret: 'OLD' }); t.after(() => s.connection.stop())
  await s.connection.start()
  s.connection.report(new S3Error('denied', 'X'), 1)
  assert.equal(s.connection.state().phase, 'connected')
  await s.connection.save(input({ bucket: 'good2' }))
  s.connection.report(new S3Error('timeout', 'X'), 1)
  assert.equal(s.connection.state().phase, 'connected')
})
