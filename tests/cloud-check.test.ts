// 云存储检查脚本：对着临时的 RustFS 跑通；存储不守规矩时要能查出来；怎么结束都不留东西、不露密钥。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { after, before, test } from 'node:test'
import { call, gate, makeBucket, putAll, rustfsMissing, startRustfs, uploadsLeft, type Rustfs } from '../dev/rustfs.ts'
import { signRequest } from '../src/worker/s3/sign.ts'

const skip = await rustfsMissing()
let store: Rustfs
before(async () => { if (!skip) { store = await startRustfs(); await makeBucket(store, 'demo'); await putAll(store, 'demo', [['别人的.txt', '别动'], ['夹/别人的.txt', '别动']]) } }, { timeout: 60_000 })
after(async () => { await store?.stop() })

const start = (over: Record<string, string | undefined> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, NODE_TEST_CONTEXT: undefined, SS_CHECK_ENDPOINT: store?.endpoint, SS_CHECK_BUCKET: 'demo', SS_CHECK_ACCESS_KEY: store?.accessKey, SS_CHECK_SECRET_KEY: store?.secretKey, SS_CHECK_REGION: undefined, SS_CHECK_FOLDER: undefined, ...over }
  const child = spawn(process.execPath, ['dev/cloud-check.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => { out += d; if (/通过.*普通上传/.test(out)) onFirst?.() })
  let onFirst: (() => void) | undefined
  return { child, whenFirst: (f: () => void) => { let done = false; onFirst = () => { if (!done) { done = true; f() } } }, end: new Promise<{ code: number | null; out: string }>((ok) => child.on('close', (code) => ok({ code, out }))) }
}
const keys = async () => [...(await (await call(store, 'GET', '/demo?list-type=2&max-keys=1000')).text()).matchAll(/<Key>(.*?)<\/Key>/g)].map((m) => m[1])
const untouched = async (out: string) => {
  assert.deepEqual((await keys()).sort(), ['别人的.txt', '夹/别人的.txt'].sort(), out)
  assert.ok(!out.includes(store.secretKey) && !out.includes(store.accessKey), '输出里有密钥')
}

test('全部通过，前后桶里一样', { skip, timeout: 60_000 }, async () => {
  const { code, out } = await start().end
  if (process.env.SHOW) console.log(out)
  assert.equal(code, 0, out)
  assert.equal(out.match(/^通过 /gm)?.length, 18, out)
  assert.ok(Number(/传输 (\d+) MB/.exec(out)?.[1]) < 200, out)
  await untouched(out)
})

test('存储不认「不存在才写入」，也不报错：查得出来，仍然收拾干净', { skip, timeout: 60_000 }, async () => {
  const front = await gate(store.endpoint, async (q, body) => {
    if (q.method !== 'PUT' || !q.headers['if-none-match']) return null
    // 请求头在签名里，去掉就要重新签：等于存储看不见它，照样写进去。
    const url = new URL(store.endpoint + q.url!)
    const headers = Object.fromEntries(Object.entries(q.headers).filter(([k]) => k === 'content-type' || (k.startsWith('x-amz-') && !/date|sha256/.test(k)))) as Record<string, string>
    const signed = signRequest({ method: 'PUT', url, headers, payloadHash: createHash('sha256').update(body).digest('hex'), accessKey: store.accessKey, secretKey: store.secretKey, region: 'us-east-1', now: new Date() })
    const r = await fetch(url, { method: 'PUT', headers: signed, ...(body.length ? { body: new Uint8Array(body) } : {}) })
    return [r.status, await r.text()]
  })
  try {
    const { code, out } = await start({ SS_CHECK_ENDPOINT: front.endpoint, SS_CHECK_FOLDER: '夹' }).end
    assert.equal(code, 1, out)
    if (process.env.SHOW) console.log(out)
    for (const name of ['已有的不盖掉', '三个同时写', '三个同时抢一个名字']) assert.match(out, new RegExp(`没通过.*${name}`))
    assert.match(out, /通过 .*收拾干净/)
    await untouched(out)
  } finally { front.close() }
})

test('分段上传收不了尾：留下的分段也撤掉', { skip, timeout: 60_000 }, async () => {
  const front = await gate(store.endpoint, (q) => (q.method === 'POST' && q.url!.includes('uploadId=') ? [403, '<Error><Code>AccessDenied</Code></Error>'] : null))
  try {
    const { code, out } = await start({ SS_CHECK_ENDPOINT: front.endpoint }).end
    assert.equal(code, 1, out)
    assert.match(out, /没通过.*断开后接着传：denied\/AccessDenied/)
    assert.match(out, /通过 .*收拾干净/)
    const folder = /动：(\S+)/.exec(out)![1]!
    assert.equal(await uploadsLeft(store, 'demo', folder + '大.bin'), 0)
    await untouched(out)
  } finally { front.close() }
})

test('收尾时说分段对不上：一次就自己恢复，照样打出两边各有什么；一直这样，也只有真用到分段的几项没通过', { skip, timeout: 60_000 }, async () => {
  const body = '<Error><Code>InvalidPart</Code><Message>One or more parts</Message><RequestId>REQ-7</RequestId></Error>'
  await Promise.all([false, true].map(async (always) => {
    let n = 0
    const front = await gate(store.endpoint, (q) => (q.method === 'POST' && q.url!.includes('uploadId=') && (n++ === 0 || always) ? [400, body] : null))
    const { code, out } = await start({ SS_CHECK_ENDPOINT: front.endpoint, SS_CHECK_FOLDER: always ? '一直' : '一次' }).end
    front.close()
    if (process.env.SHOW) console.log(out)
    assert.equal(code, always ? 1 : 0, out)
    assert.match(out, /收尾被拒：InvalidPart 状态 400，请求编号 REQ-7，原话「One or more parts」/)
    assert.match(out, /记下的.*  1:8388608:[0-9a-f]{8}  2:8388608:[0-9a-f]{8}  3:2097159:[0-9a-f]{8}/)
    assert.match(out, /存储里的 .*  1:8388608:/)
    if (always) for (const name of ['下载：断开后接着下', '批量删除', '复制', '特殊名字']) assert.match(out, new RegExp(`通过 .*毫秒  ${name}`))
    else assert.match(out, /通过 .*断开后接着传.*收尾被拒过，自己恢复了/)
    assert.match(out, /通过 .*收拾干净/)
  }))
  assert.deepEqual((await keys()).sort(), ['别人的.txt', '夹/别人的.txt'].sort())
})

test('普通上传一直不行：后面用到它的几项自己备文件，不连带失败', { skip, timeout: 60_000 }, async () => {
  const front = await gate(store.endpoint, (q) => (q.method === 'PUT' && /%E6%99%AE%E9%80%9A\.txt/.test(q.url!) ? [403, '<Error><Code>AccessDenied</Code></Error>'] : null))
  const { code, out } = await start({ SS_CHECK_ENDPOINT: front.endpoint }).end
  front.close()
  assert.equal(code, 1, out)
  assert.equal(out.match(/^没通过/gm)?.length, 1, out)
  await untouched(out)
})

test('中途按 Ctrl-C：停下，删掉自己建的', { skip: skip || process.platform === 'win32', timeout: 60_000 }, async () => {
  // 写进去的回答都慢一点，按下时必有还没回答的。
  const front = await gate(store.endpoint, () => null, (q) => (q.method === 'PUT' ? new Promise((ok) => setTimeout(ok, 40)) : undefined))
  const r = start({ SS_CHECK_ENDPOINT: front.endpoint })
  r.whenFirst(() => setTimeout(() => r.child.kill('SIGINT'), 20))
  const { code, out } = await r.end
  front.close()
  assert.equal(code, 1, out)
  assert.match(out, /通过 .*收拾干净/)
  assert.match(out, /中途停下/)
  await untouched(out)
})

test('密钥不对：说清原因，什么都不做', { skip }, async () => {
  const secret = 'WRONG-SECRET-VALUE'
  const { code, out } = await start({ SS_CHECK_SECRET_KEY: secret }).end
  assert.equal(code, 2, out)
  assert.match(out, /auth\/SignatureDoesNotMatch/)
  assert.ok(!out.includes(secret))
  await untouched(out)
})

test('缺环境变量：说缺哪个', async () => {
  const { code, out } = await start({ SS_CHECK_BUCKET: '', SS_CHECK_SECRET_KEY: undefined, SS_CHECK_ENDPOINT: 'http://127.0.0.1:1', SS_CHECK_ACCESS_KEY: 'a' }).end
  assert.equal(code, 2)
  assert.match(out, /SS_CHECK_BUCKET、SS_CHECK_SECRET_KEY/)
})
