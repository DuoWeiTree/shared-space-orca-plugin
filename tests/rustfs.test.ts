// 对着真的 RustFS（临时容器）跑。
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { limitedKey, makeBucket, putAll, rustfsMissing, startRustfs, type Admin, type Rustfs } from '../dev/rustfs.ts'
import type { Log } from '../src/worker/log.ts'
import { createS3, S3Error } from '../src/worker/s3/client.ts'

const skip = await rustfsMissing()
const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
const ODD = ['a b+c.txt', '100%.txt', '反斜杠\\名字.txt', '<b>&"\'.txt', '😀 emoji.txt', "it's (1)*!.txt", '#?=.txt']
let fs: Rustfs
const open = (who: Admin, bucket = 'demo') => createS3({ ...who, bucket, region: '', router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 20 })
const kind = (who: Admin, bucket: string, prefix = '') => open(who, bucket).listPage({ prefix, max: 1, quick: true }).then(() => 'ok', (e) => (e as S3Error).kind)

before(async () => {
  if (skip) return
  fs = await startRustfs()
  await makeBucket(fs, 'demo')
  await putAll(fs, 'demo', [
    ...Array.from({ length: 2500 }, (_, i): [string, string] => [`many/文件_${String(i).padStart(4, '0')}.txt`, 'x']),
    ...ODD.map((n): [string, string] => [`odd/${n}`, n]),
    ['odd/夹 +%&/里面.txt', '1'], ['empty/', ''], ['only/this/a.txt', 'a']
  ])
}, { timeout: 60_000 })
after(async () => { await fs?.stop() })

test('几千个文件分页取全，一个不多一个不少', { skip }, async () => {
  const s3 = open(fs)
  const names = new Set<string>()
  let token: string | undefined
  let pages = 0
  do {
    const p = await s3.listPage({ prefix: 'many/', max: 1000, ...(token ? { token } : {}) })
    p.files.forEach((f) => names.add(f[0]))
    token = p.next ?? undefined
    pages++
  } while (token)
  assert.deepEqual([pages, names.size], [3, 2500])
})

test('特殊名字原样回来，特殊名字的文件夹进得去', { skip }, async () => {
  const p = await open(fs).listPage({ prefix: 'odd/', max: 1000 })
  assert.deepEqual(p.files.map((f) => f[0]).sort(), [...ODD].sort())
  assert.deepEqual(p.folders, ['夹 +%&'])
  assert.ok(p.files.every((f) => f[1] > 0 && Math.abs(Date.now() - f[2]) < 600_000))
  assert.deepEqual((await open(fs).listPage({ prefix: 'odd/夹 +%&/', max: 9 })).files.map((f) => f[0]), ['里面.txt'])
  assert.deepEqual(await open(fs).listPage({ prefix: 'empty/', max: 9 }), { folders: [], files: [], etags: [], next: null })
})

test('密钥错、桶不存在', { skip }, async () => {
  assert.equal(await kind({ ...fs, secretKey: 'wrong-secret-value' }, 'demo'), 'auth')
  assert.equal(await kind({ ...fs, accessKey: 'nobody-here' }, 'demo'), 'auth')
  assert.equal(await kind(fs, 'no-such-bucket'), 'bucket')
})

test('只能看一个文件夹的密钥：那个文件夹可以，别处没有权限', { skip }, async () => {
  const who = await limitedKey(fs, 'demo', 'only/')
  assert.equal(await kind(who, 'demo', 'only/'), 'ok')
  assert.equal(await kind(who, 'demo', ''), 'denied')
  assert.equal(await kind(who, 'demo', 'many/'), 'denied')
})
