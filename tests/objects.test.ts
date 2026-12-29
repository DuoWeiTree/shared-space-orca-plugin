// 查、传、取、分段：先对着假的存储测少见情况，再对着真的 RustFS 走一遍。
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { makeBucket, rustfsMissing, startRustfs, uploadsLeft, type Rustfs } from '../dev/rustfs.ts'
import { errorCode, type Log } from '../src/worker/log.ts'
import { createS3, type S3Error } from '../src/worker/s3/client.ts'
import { objects } from '../src/worker/s3/objects.ts'

const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
const closers: (() => void)[] = []
after(() => closers.forEach((c) => c()))
const open = (endpoint: string, who = { accessKey: 'AK', secretKey: 'SK' }, response = 400, base = '') =>
  objects(createS3({ endpoint, ...who, bucket: 'demo', region: '', router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1, timeouts: { connect: 400, response } }), base)
async function serve(server: net.Server): Promise<string> {
  const live = new Set<net.Socket>()
  server.on('connection', (s) => { live.add(s); s.on('error', () => {}) })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()))
  closers.push(() => { for (const s of live) s.destroy(); server.close() })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const fake = (answer: (q: http.IncomingMessage, r: http.ServerResponse, body: Buffer) => void) => serve(http.createServer(async (q, r) => {
  const parts: Buffer[] = []
  for await (const d of q) parts.push(d as Buffer)
  answer(q, r, Buffer.concat(parts))
}))
const kindOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: S3Error) => e.kind ?? errorCode(e))
const sending = { mark: 'm', type: 'text/plain', onlyNew: false }
const EMPTY = '<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>'

test('对方收得慢：只要还在动就不算超时；完全不动才算', async () => {
  // 每 60 毫秒收 512 KB，共 6 MB，要 700 多毫秒，比等回应的 400 毫秒长。
  const slow = await serve(net.createServer((s) => {
    let got = 0
    s.pause()
    const t = setInterval(() => {
      got += (s.read(512 * 1024) ?? s.read() ?? '').length
      if (got >= 6 * 1024 * 1024) { clearInterval(t); s.write('HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n') }
    }, 60)
    s.on('close', () => clearInterval(t))
  }))
  const seen: number[] = []
  await open(slow).put('a', Buffer.alloc(6 * 1024 * 1024, 1), { ...sending, onSent: (n) => seen.push(n) })
  assert.equal(seen.at(-1), 6 * 1024 * 1024)
  assert.ok(seen.every((n, i) => i === 0 || n > seen[i - 1]!))
  const mute = await serve(net.createServer(() => {}))
  assert.equal(await kindOf(open(mute).put('a', Buffer.from('x'), sending)), 'timeout')
})

test('写盘慢时先不收，也不误判超时；写盘出错原样抛出', async () => {
  const body = randomBytes(1024 * 1024)
  const url = await fake((_q, r) => { r.setHeader('etag', '"e"'); r.end(body) })
  const got: Buffer[] = []
  let busy = false
  let first = true
  await open(url).get('a', { from: 0, etag: null, onStart: () => {}, sink: async (d) => {
    assert.equal(busy, false, '上一块还没写完又来一块')
    busy = true
    await new Promise((ok) => setTimeout(ok, first ? 600 : 1))
    first = busy = false
    got.push(d)
  } })
  assert.ok(Buffer.concat(got).equals(body))
  const full = Object.assign(new Error('disk'), { code: 'ENOSPC' })
  assert.equal(await kindOf(open(url).get('a', { from: 0, etag: null, onStart: () => {}, sink: async () => { throw full } })), 'ENOSPC')
})

test('压缩过的内容原样收下，不自作主张解开', async () => {
  const body = gzipSync('hello')
  const url = await fake((_q, r) => { r.writeHead(200, { etag: '"e"', 'content-encoding': 'gzip', 'content-length': body.length }); r.end(body) })
  const got: Buffer[] = []
  await open(url).get('a', { from: 0, etag: null, onStart: () => {}, sink: (d) => { got.push(d) } })
  assert.ok(Buffer.concat(got).equals(body))
})

test('要后半截却给了整份：不能接着写', async () => {
  const url = await fake((_q, r) => { r.setHeader('etag', '"e"'); r.end('whole') })
  const got: Buffer[] = []
  await assert.rejects(open(url).get('a', { from: 2, etag: '"e"', onStart: () => {}, sink: (d) => { got.push(d) } }), /RANGE_IGNORED/)
  assert.equal(got.length, 0)
})

test('收尾回 200 但内容是错误：不算成功', async () => {
  let n = 0
  const url = await fake((_q, r) => r.end(n++ < 2 ? '<Error><Code>InternalError</Code></Error>' : '<CompleteMultipartUploadResult/>'))
  await open(url).complete('a', 'id', ['"1"'], { onlyNew: false })
  assert.equal(n, 3)
})

test('存储不支持「不存在才写入」：退回先查再写，之后不再试', async () => {
  const seen: string[] = []
  let exists = false
  const url = await fake((q, r) => {
    seen.push(`${q.method}${q.headers['if-none-match'] ? '*' : ''}`)
    if (q.method === 'GET') return void r.end(exists ? EMPTY.replace('<Is', '<Contents><Key>a</Key><Size>1</Size></Contents><Is') : EMPTY)
    if (q.headers['if-none-match']) { r.statusCode = 501; return void r.end('<Error><Code>NotImplemented</Code></Error>') }
    r.end()
  })
  const o = open(url)
  await o.put('a', Buffer.from('1'), { ...sending, onlyNew: true })
  exists = true
  assert.equal(await kindOf(o.put('a', Buffer.from('1'), { ...sending, onlyNew: true })), 'exists')
  assert.deepEqual(seen, ['GET', 'PUT*', 'PUT', 'GET'])
})

test('存储不吭声地忽略「不存在才写入」：写之前先查，不盖掉别人的', async () => {
  const wrote: string[] = []
  const url = await fake((q, r) => {
    if (q.method === 'GET') return void r.end(EMPTY.replace('<Is', '<Contents><Key>a</Key><Size>1</Size></Contents><Is'))
    wrote.push(q.method!)
    r.setHeader('etag', '"e"')
    r.end('<CompleteMultipartUploadResult/>')
  })
  const o = open(url)
  assert.equal(await kindOf(o.put('a', Buffer.from('1'), { ...sending, onlyNew: true })), 'exists')
  assert.equal(await kindOf(o.complete('a', 'id', ['"1"'], { onlyNew: true })), 'exists')
  assert.deepEqual(wrote, [])
})

test('批量删除：逐个核对回答，没提到的再查，出错的说原因', async () => {
  const here = new Set(['没提到', '拒绝'])
  const url = await fake((q, r, body) => {
    if (q.method === 'GET') {
      const prefix = new URL(q.url!, 'http://x').searchParams.get('prefix')!
      return void r.end(here.has(prefix) ? EMPTY.replace('<Is', `<Contents><Key>${prefix}</Key><Size>1</Size></Contents><Is`) : EMPTY)
    }
    assert.ok(q.headers['content-md5'])
    assert.match(body.toString(), /<Key>a&#38;b<\/Key>/)
    r.end('<DeleteResult><Deleted><Key>a&amp;b</Key></Deleted><Error><Key>拒绝</Key><Code>AccessDenied</Code></Error></DeleteResult>')
  })
  const failed = await open(url).remove(['a&b', '拒绝', '没提到', '其实没了'])
  assert.deepEqual([...failed].map(([k, e]) => [k, e.kind, e.code]), [['拒绝', 'denied', 'AccessDenied'], ['没提到', 'unknown', 'STILL_THERE']])
})

test('批量删除不支持：改成一个一个删，之后不再试；特殊名字一个请求都不发', async () => {
  const seen: string[] = []
  const url = await fake((q, r) => {
    seen.push(`${q.method} ${decodeURIComponent(q.url!)}`)
    if (q.method === 'POST') { r.statusCode = 501; return void r.end('<Error><Code>NotImplemented</Code></Error>') }
    r.statusCode = 204
    r.end()
  })
  const o = open(url)
  assert.equal((await o.remove(['a', 'b'])).size, 0)
  assert.equal((await o.remove(['c'])).size, 0)
  assert.deepEqual(seen, ['POST /demo?delete=', 'DELETE /demo/a', 'DELETE /demo/b', 'DELETE /demo/c'])
  seen.length = 0
  const odd = ['/safe', 'a//b', 'a/../b', './b', 'a/..', '', '/']
  const failed = await o.remove(odd)
  assert.deepEqual([...failed].map(([k, e]) => [k, e.kind]), odd.map((k) => [k, 'odd-name']))
  for (const k of odd) assert.equal(await kindOf(o.copy(k, 'x', { size: 1, etag: 'e', mark: 'm' })), 'odd-name')
  assert.equal(await kindOf(o.copy('x', 'a//b', { size: 1, etag: 'e', mark: 'm' })), 'odd-name')
  assert.deepEqual(seen, [])
})

test('起始文件夹外面的，写、删、复制都在发请求前拦下', async () => {
  let n = 0
  const url = await fake((_q, r) => { n++; r.end(EMPTY) })
  const o = open(url, undefined, 400, '我的/')
  const out = ['别的/a', '我的', '我的/', '我的2/a', 'a']
  assert.deepEqual([...(await o.remove(out))].map(([k, e]) => [k, e.kind]), out.map((k) => [k, 'odd-name']))
  assert.equal(await kindOf(o.put('别的/a', Buffer.from('1'), sending)), 'odd-name')
  assert.equal(await kindOf(o.copy('我的/a', '别的/a', { size: 1, etag: 'e', mark: 'm' })), 'odd-name')
  assert.equal(n, 0)
})

test('复制回 200 但内容是错误：不算成功', async () => {
  const url = await fake((q, r) => r.end(q.method === 'GET' ? EMPTY : '<Error><Code>AccessDenied</Code></Error>'))
  assert.equal(await kindOf(open(url).copy('a', 'b', { size: 1, etag: 'e', mark: 'm' })), 'denied')
})

test('取消：马上停，不重试', async () => {
  let n = 0
  const url = await serve(net.createServer(() => { n++ }))
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 50)
  assert.equal(await kindOf(open(url).put('a', Buffer.alloc(100), { ...sending, signal: stop.signal })), 'SS_ABORTED')
  assert.equal(n, 1)
})

// ---------- Amazon S3 和 Cloudflare R2 与 RustFS 不同的地方 ----------
const listed = (key: string, size: number, etag: string) => EMPTY.replace('<Is', `<Contents><Key>${key}</Key><Size>${size}</Size><ETag>"${etag}"</ETag></Contents><Is`)
const COPIED = '<CopyObjectResult><ETag>"new"</ETag></CopyObjectResult>'
const COPIED_PART = '<CopyPartResult><ETag>"p"</ETag></CopyPartResult>'
const asR2 = (endpoint: string) => objects({ ...createS3({ endpoint, accessKey: 'AK', secretKey: 'SK', bucket: 'demo', region: '', router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log, backoff: 1 }), r2: true })

test('R2 复制：「目标还没有才写」用它自己的请求头；分段复制不发它不认的条件', async () => {
  const seen: [string, Record<string, unknown>][] = []
  const url = await fake((q, r) => {
    const { search, searchParams: s } = new URL(q.url!, 'http://x')
    const { 'if-none-match': std, 'cf-copy-destination-if-none-match': cf, 'x-amz-copy-source-if-match': src } = q.headers
    if (q.method === 'GET') return void r.end(s.get('prefix') === 'a' ? listed('a', 9, 'e') : EMPTY)
    if (q.method === 'HEAD') return void r.end()
    seen.push([search ? [...s.keys()][0]! : 'copy', { std, cf, src }])
    r.end(search === '?uploads=' ? '<R><UploadId>u</UploadId></R>' : s.has('partNumber') ? COPIED_PART : search ? '<CompleteMultipartUploadResult/>' : COPIED)
  })
  const src = { size: 9, etag: 'e', mark: 'm' }
  await asR2(url).copy('a', 'b', src)
  await asR2(url).copy('a', 'b', { ...src, limit: 1, partSize: 9 })
  assert.deepEqual(seen, [
    ['copy', { std: undefined, cf: '*', src: '"e"' }],
    ['uploads', { std: undefined, cf: undefined, src: undefined }],
    ['partNumber', { std: undefined, cf: undefined, src: undefined }],
    ['uploadId', { std: '*', cf: undefined, src: undefined }]
  ])
  seen.length = 0
  await open(url).copy('a', 'b', src)
  assert.deepEqual(seen, [['copy', { std: '*', cf: undefined, src: '"e"' }]])
})

test('分段复制途中源文件被换掉：不拼成文件，分段也撤掉', async () => {
  const seen: string[] = []
  const url = await fake((q, r) => {
    const s = new URL(q.url!, 'http://x').searchParams
    if (q.method === 'GET') return void r.end(s.get('prefix') === 'a' ? listed('a', 9, 'changed') : EMPTY)
    if (q.method === 'HEAD') return void r.end()
    seen.push(`${q.method} ${[...s.keys()][0]}`)
    if (q.method === 'DELETE') { r.statusCode = 204; return void r.end() }
    r.end(s.has('uploads') ? '<R><UploadId>u</UploadId></R>' : COPIED_PART)
  })
  assert.equal(await kindOf(asR2(url).copy('a', 'b', { size: 9, etag: 'e', mark: 'm', limit: 1, partSize: 9 })), 'changed')
  assert.deepEqual(seen, ['POST uploads', 'PUT partNumber', 'DELETE uploadId'])
})

test('复制不支持「不存在才写入」，不影响上传继续用它', async () => {
  const seen: string[] = []
  const url = await fake((q, r) => {
    if (q.method === 'GET') return void r.end(EMPTY)
    const copy = 'x-amz-copy-source' in q.headers
    seen.push(`${copy ? '复制' : '上传'}${q.headers['if-none-match'] ? '*' : ''}`)
    if (copy && q.headers['if-none-match']) { r.statusCode = 501; return void r.end('<Error><Code>NotImplemented</Code></Error>') }
    r.end(copy ? COPIED : '')
  })
  const o = open(url)
  await o.copy('a', 'b', { size: 1, etag: 'e', mark: 'm' })
  await o.put('c', Buffer.from('1'), { ...sending, onlyNew: true })
  await o.copy('a', 'd', { size: 1, etag: 'e', mark: 'm' })
  assert.deepEqual(seen, ['复制*', '复制', '上传*', '复制'])
})

test('存储说「正好有别的操作撞上」（409）：一次写完的再试；分段的要整个重来', async () => {
  let n = 0
  const url = await fake((q, r) => {
    const s = new URL(q.url!, 'http://x').searchParams
    if (q.method === 'GET') return void r.end(s.get('prefix') === 'a' ? listed('a', 9, 'e') : EMPTY)
    if (q.method === 'HEAD') return void r.end()
    if (q.method === 'DELETE') { r.statusCode = 204; return void r.end() }
    if (s.has('uploads')) return void r.end('<R><UploadId>u</UploadId></R>')
    if (s.has('partNumber')) return void r.end(COPIED_PART)
    if (n++ === 0 || s.has('uploadId')) { r.statusCode = 409; return void r.end('<Error><Code>ConditionalRequestConflict</Code></Error>') }
    r.end()
  })
  await open(url).put('b', Buffer.from('1'), { ...sending, onlyNew: true })
  assert.equal(n, 2)
  assert.equal(await kindOf(open(url).complete('b', 'u', ['"1"'], { onlyNew: true })), 'gone')
  assert.equal(n, 3, '分段的收尾再发一遍没有用')
  assert.equal(await kindOf(open(url).copy('a', 'b', { size: 9, etag: 'e', mark: 'm', limit: 1, partSize: 9 })), 'changed')
})

test('复制成了但回答丢了，而且 S3 给了新的 ETag：靠跟着复制过去的记号认出来', async () => {
  const marks: Record<string, string> = { a: 'k1', b: 'k1', c: 'k2', d: 'dir', e: 'dir' }
  let tried = false
  const url = await fake((q, r) => {
    const u = new URL(q.url!, 'http://x')
    const key = u.pathname.split('/')[2]!
    if (q.method === 'GET') {
      const p = u.searchParams.get('prefix')!
      return void r.end(p === 'a' || p === 'd' ? listed(p, 9, 'e-2') : tried ? listed(p, 9, 'md5') : EMPTY)
    }
    if (q.method === 'HEAD') { r.setHeader('x-amz-meta-ss-upload', marks[key]!); return void r.end() }
    tried = true
    r.statusCode = 412
    r.end('<Error><Code>PreconditionFailed</Code></Error>')
  })
  const src = { size: 9, etag: 'e-2', mark: 'm' }
  assert.equal(await open(url).copy('a', 'b', src), 'md5')
  tried = false
  assert.equal(await kindOf(open(url).copy('a', 'c', src)), 'exists', '记号不同，是别人的')
  tried = false
  assert.equal(await kindOf(open(url).copy('d', 'e', src)), 'exists', '空文件夹的记号都一样，不能当凭据')
})

const skip = await rustfsMissing()
let store: Rustfs
before(async () => { if (!skip) { store = await startRustfs(); await makeBucket(store, 'demo') } }, { timeout: 60_000 })
after(async () => { await store?.stop() })

test('真存储：写、查、认记号、只在不存在时写', { skip }, async () => {
  const o = open(store.endpoint, store, 10_000)
  const key = '夹/a b+%#?\\"\'.txt'
  assert.equal(await o.stat(key), null)
  await o.put(key, Buffer.from('一'), { ...sending, mark: 'mine', onlyNew: true })
  assert.equal((await o.stat(key))?.size, 3)
  assert.equal(await o.stat('夹/a b'), null, '只是开头一样不算')
  assert.equal(await o.mark(key), 'mine')
  assert.equal(await o.mark('没有'), null)
  assert.equal(await kindOf(o.put(key, Buffer.from('二'), { ...sending, onlyNew: true })), 'exists')
  await o.put(key, Buffer.from('二二'), sending)
  assert.equal((await o.stat(key))?.size, 6)
  await o.put('空/', Buffer.alloc(0), sending)
  assert.equal((await o.stat('空/'))?.size, 0)
})

test('真存储：分段、断点续取、换过内容后续取被拒、取消不留分段', { skip, timeout: 60_000 }, async () => {
  const o = open(store.endpoint, store, 10_000)
  const data = randomBytes(11 * 1024 * 1024)
  const cut = 8 * 1024 * 1024
  const id = await o.begin('big', { mark: 'big1', type: 'video/mp4' })
  const etags = [await o.part('big', id, 1, data.subarray(0, cut), {}), await o.part('big', id, 2, data.subarray(cut), {})]
  assert.equal(await uploadsLeft(store, 'demo', 'big'), 1)
  await o.complete('big', id, etags, { onlyNew: true })
  assert.deepEqual([await uploadsLeft(store, 'demo', 'big'), await o.mark('big'), (await o.stat('big'))?.size], [0, 'big1', data.length])

  const read = async (from: number, etag: string | null) => {
    const got: Buffer[] = []
    let info = { etag: '', size: 0 }
    await o.get('big', { from, etag, onStart: (i) => { info = i }, sink: (d) => { got.push(d) } })
    return { info, body: Buffer.concat(got) }
  }
  const whole = await read(0, null)
  assert.ok(whole.body.equals(data))
  const rest = await read(9_999_999, whole.info.etag)
  assert.ok(rest.body.equals(data.subarray(9_999_999)))
  assert.equal(rest.info.size, data.length)

  const again = await o.begin('big', { mark: 'big2', type: '' })
  const tag = await o.part('big', again, 1, Buffer.from('new'), {})
  assert.equal(await kindOf(o.complete('big', again, [tag], { onlyNew: true })), 'exists')
  await o.complete('big', again, [tag], { onlyNew: false })
  assert.equal(await kindOf(read(5, whole.info.etag)), 'exists', '内容换过，不能接着取')

  const drop = await o.begin('big', { mark: 'x', type: '' })
  await o.part('big', drop, 1, Buffer.from('zz'), {})
  await o.abort('big', drop)
  await o.abort('big', drop)
  assert.equal(await uploadsLeft(store, 'demo', 'big'), 0)
  assert.equal(await kindOf(o.part('big', drop, 2, Buffer.from('zz'), {})), 'gone')
})

test('真存储：走遍一个文件夹', { skip }, async () => {
  const o = open(store.endpoint, store, 10_000)
  for (const k of ['w/', 'w/1', 'w/x/2', 'w/x/y/3', 'w2/4']) await o.put(k, Buffer.from(k), sending)
  const names: string[] = []
  for await (const page of o.walk('w/')) names.push(...page.map((f) => f[0]))
  assert.deepEqual(names.sort(), ['', '1', 'x/2', 'x/y/3'])
})

test('真存储：复制后内容和文件类型等信息都一样；分段的也一样；源变了、目标已有都不写', { skip, timeout: 60_000 }, async () => {
  const o = open(store.endpoint, store, 10_000)
  const body = randomBytes(11 * 1024 * 1024 + 3)
  const from = '源/中 文+%&.bin'
  const id = await o.begin(from, { mark: 'was', type: 'video/x-odd' })
  await o.complete(from, id, [await o.part(from, id, 1, body, {})], { onlyNew: true })
  const s3 = createS3({ endpoint: store.endpoint, accessKey: store.accessKey, secretKey: store.secretKey, bucket: 'demo', region: '', router: { route: async () => ({ proxy: null, why: '' }), reset() {} }, log })
  const facts = { 'content-type': 'text/x-odd', 'cache-control': 'max-age=9', 'content-disposition': 'attachment; filename="x"', 'content-language': 'zh', 'x-amz-meta-who': 'me' }
  await s3.call('put', { method: 'PUT', key: from, body, headers: facts })
  const src = (await o.stat(from))!
  const infoOf = async (key: string) => { const { headers } = await s3.call('head', { method: 'HEAD', key }); return Object.fromEntries(Object.keys(facts).map((k) => [k, headers[k]])) }
  const read = async (key: string) => { const got: Buffer[] = []; await o.get(key, { from: 0, etag: null, onStart: () => {}, sink: (d) => { got.push(d) } }); return Buffer.concat(got) }

  const etag = await o.copy(from, '去/整个', { ...src, mark: 'm1' })
  assert.equal(etag, (await o.stat('去/整个'))!.etag)
  const seen: number[] = []
  const big = await o.copy(from, '去/分段', { ...src, mark: 'm2', limit: 1024, partSize: 5 * 1024 * 1024, onDone: (n) => seen.push(n) })
  assert.equal(big, (await o.stat('去/分段'))!.etag)
  assert.equal(seen.reduce((a, b) => a + b, 0), body.length)
  for (const key of ['去/整个', '去/分段']) {
    assert.ok((await read(key)).equals(body), key)
    assert.deepEqual(await infoOf(key), facts, key)
  }
  assert.equal(await uploadsLeft(store, 'demo', '去/分段'), 0)

  assert.equal(await o.copy(from, '去/整个', { ...src, mark: 'm3' }), etag, '回答丢了再来一次：认得出是同一份')
  await o.put('去/别人的', Buffer.from('别动'), sending)
  assert.equal(await kindOf(o.copy(from, '去/别人的', { ...src, mark: 'm4' })), 'exists')
  assert.equal(await kindOf(o.copy(from, '去/别人的', { ...src, mark: 'm4', limit: 1024, partSize: 5 * 1024 * 1024 })), 'exists')
  assert.equal(await uploadsLeft(store, 'demo', '去/别人的'), 0)
  assert.equal((await read('去/别人的')).toString(), '别动')
  await o.put(from, Buffer.from('换了'), sending)
  assert.equal(await kindOf(o.copy(from, '去/新的', { ...src, mark: 'm5' })), 'changed')
  assert.equal(await kindOf(o.copy(from, '去/新的', { ...src, mark: 'm5', limit: 1024, partSize: 5 * 1024 * 1024 })), 'changed')
  assert.equal(await kindOf(o.copy('没有', '去/新的', { ...src, mark: 'm5' })), 'gone')
  assert.equal(await o.stat('去/新的'), null)
})

test('真存储：删除只动说好的那几个，名字只差空格、斜杠的不受影响', { skip }, async () => {
  const o = open(store.endpoint, store, 10_000)
  const keep = ['删/a.txt', '删/b', 'safe', '删/c/d']
  const drop = ['删/a.txt ', '删/ a.txt', '删/b&<>"\'', '删/中文 😀', '删/c/']
  for (const k of [...keep, ...drop]) await o.put(k, Buffer.from(k.endsWith('/') ? '' : k), sending)
  const failed = await o.remove([...drop, '删/本来就没有', '/safe', '删//b'])
  assert.deepEqual([...failed.keys()].sort(), ['/safe', '删//b'])
  for (const k of keep) assert.ok(await o.stat(k), `不该删掉 ${k}`)
  for (const k of drop) assert.equal(await o.stat(k), null, `没删掉 ${k}`)
})

test('名字里有「..」的文件，不会跑去动别的文件', { skip }, async () => {
  const o = open(store.endpoint, store, 10_000)
  await o.put('safe', Buffer.from('原来的'), sending)
  const how = await kindOf(o.put('up/../safe', Buffer.from('坏'), sending))
  assert.ok(how === 'ok' || how === 'unknown' || how === 'gone', how)
  const got: Buffer[] = []
  await o.get('safe', { from: 0, etag: null, onStart: () => {}, sink: (d) => { got.push(d) } })
  assert.equal(Buffer.concat(got).toString(), '原来的')
})
