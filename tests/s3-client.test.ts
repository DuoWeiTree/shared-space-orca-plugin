import assert from 'node:assert/strict'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { after, test } from 'node:test'
import type { Log } from '../src/worker/log.ts'
import type { Router } from '../src/worker/net/route.ts'
import { createS3, S3Error, type S3 } from '../src/worker/s3/client.ts'
import { decodeXml } from '../src/worker/s3/xml.ts'

const direct: Router = { route: async () => ({ proxy: null, why: '' }), reset() {} }
const closers: (() => void)[] = []
after(() => closers.forEach((c) => c()))

type Reply = { status?: number; body?: string; headers?: Record<string, string> } | 'drop'
async function setup(replies: Reply[] | ((q: http.IncomingMessage) => Reply)) {
  const seen: { url: string; auth: string }[] = []
  let n = 0
  const server = http.createServer((q, r) => {
    seen.push({ url: q.url ?? '', auth: q.headers.authorization ?? '' })
    const a = typeof replies === 'function' ? replies(q) : replies[Math.min(n++, replies.length - 1)]!
    if (a === 'drop') return void q.socket.destroy()
    r.writeHead(a.status ?? 200, a.headers)
    r.end(a.body ?? '')
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()))
  const lines: string[] = []
  const put = (ev: string, d?: object) => { lines.push(JSON.stringify({ ev, ...d })) }
  const log: Log = { info: put, warn: put, error: put, hide() {} }
  const s3 = createS3({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bucket: 'demo', accessKey: 'AK-DEMO', secretKey: 'SK-VERY-SECRET', region: '', router: direct, log, backoff: 1, timeouts: { connect: 300, response: 300 } })
  closers.push(() => { s3.close(); server.closeAllConnections(); server.close() })
  return { s3, seen, lines }
}
const page = (inner = '', extra = '') => `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${extra}${inner}</ListBucketResult>`
const err = (code: string, inner = '') => `<?xml version="1.0"?><Error><Code>${code}</Code><Message>m</Message>${inner}</Error>`
const kind = (s3: S3, quick = false) => s3.listPage({ prefix: '', max: 1, quick }).then(() => 'ok', (e) => (e instanceof S3Error ? e.kind : `不是 S3Error：${e}`))

test('读出文件夹、文件、下一页；不带自己这一层的空对象', async () => {
  const { s3, seen } = await setup([{ body: page(
    '<Contents><Key>a%2F</Key><Size>0</Size><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>' +
    '<Contents><Key>a%2Fx+y%2B%26%3C%0A%E4%B8%AD.txt</Key><ETag>&quot;ab&quot;</ETag><Size>12</Size><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>' +
    '<CommonPrefixes><Prefix>a%2Fsub%2F</Prefix></CommonPrefixes><CommonPrefixes><Prefix>a%2F%2F</Prefix></CommonPrefixes>',
    '<EncodingType>url</EncodingType><NextContinuationToken>t/+=</NextContinuationToken>').replace('false', 'true') }])
  const r = await s3.listPage({ prefix: 'a/', token: 'p+1', max: 1000 })
  assert.deepEqual(r, { folders: ['sub', ''], files: [['x y+&<\n中.txt', 12, Date.UTC(2026, 0, 2, 3, 4, 5)]], etags: ['ab'], next: 't/+=' })
  assert.match(seen[0]!.url, /^\/demo\?continuation-token=p%2B1&delimiter=%2F&encoding-type=url&list-type=2&max-keys=1000&prefix=a%2F$/)
  assert.match(seen[0]!.auth, /Credential=AK-DEMO\/\d{8}\/us-east-1\/s3\/aws4_request/)
})

test('存储没按要求转义时，按原样读', async () => {
  const { s3 } = await setup([{ body: page('<Contents><Key>100%25 &amp; a+b&#x4E2D;.txt</Key><Size>1</Size><LastModified>x</LastModified></Contents>') }])
  assert.deepEqual((await s3.listPage({ prefix: '', max: 9 })).files, [['100%25 & a+b中.txt', 1, 0]])
  assert.equal(decodeXml('&lt;&gt;&quot;&apos;&amp;lt;&#128512;'), '<>"\'&lt;😀')
})

test('每种返回分到对应的失败原因', async () => {
  const table: [string, Reply][] = [
    ['auth', { status: 403, body: err('InvalidAccessKeyId') }],
    ['auth', { status: 403, body: err('SignatureDoesNotMatch') }],
    ['auth', { status: 401, body: err('Unauthorized') }],
    ['auth', { status: 400, body: err('InvalidArgument').replace('>m<', '>Credential access key has length 4, should be 32<') }],
    ['unknown', { status: 400, body: err('InvalidArgument') }],
    ['clock', { status: 403, body: err('RequestTimeTooSkewed') }],
    ['clock', { status: 403, body: err('ExpiredRequest') }],
    ['denied', { status: 403, body: err('AccessDenied') }],
    ['bucket', { status: 404, body: err('NoSuchBucket') }],
    ['bucket', { status: 400, body: err('InvalidBucketName') }],
    ['server', { status: 503, body: err('SlowDown') }],
    ['server', { status: 429, body: err('TooManyRequests') }],
    ['server', { status: 409, body: err('OperationAborted') }],
    ['server', { status: 502, body: '<html>bad gateway</html>' }],
    ['not-s3', { status: 200, body: '<!doctype html><title>Console</title>' }],
    ['not-s3', { status: 404, body: 'not found' }],
    ['not-s3', { status: 302, headers: { location: '/login' } }],
    ['scheme', { status: 400, body: 'Client sent an HTTP request to an HTTPS server.\n' }],
    ['network', 'drop'],
    ['unknown', { status: 400, body: err('SomethingNew') }]
  ]
  for (const [want, reply] of table) assert.equal(await kind((await setup([reply])).s3), want, JSON.stringify(reply))
})

test('连不上的几种：没有服务、找不到地址、不回话', async () => {
  const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
  const hang = net.createServer().listen(0, '127.0.0.1')
  await new Promise((ok) => hang.once('listening', ok))
  const at = (endpoint: string) => createS3({ endpoint, bucket: 'd', accessKey: 'a', secretKey: 'b', region: '', router: direct, log, backoff: 1, timeouts: { connect: 300, response: 300 } })
  assert.equal(await kind(at('http://127.0.0.1:1'), true), 'refused')
  assert.equal(await kind(at('http://nope.invalid'), true), 'dns')
  assert.equal(await kind(at(`http://127.0.0.1:${(hang.address() as AddressInfo).port}`), true), 'timeout')
  hang.close()
})

test('抖一次再成功：结果正常，并留下记录', async () => {
  const { s3, lines } = await setup(['drop', { status: 500, body: err('InternalError') }, { body: page() }])
  assert.equal(await kind(s3), 'ok')
  const rows = lines.map((l) => JSON.parse(l))
  assert.deepEqual(rows.map((r) => r.ev), ['s3.failed', 's3.failed', 's3.ok', 's3.recovered'])
  assert.equal(rows[0].code, 'ECONNRESET')
  assert.equal(rows[1].status, 500)
  assert.match(rows[0].host, /^127\.0\.0\.1:\d+$/)
  assert.ok(rows.slice(0, 3).every((r) => typeof r.ms === 'number' && r.path === '/demo'))
})

test('密钥不对、没权限不重试；一直坏最多三次；检查时超时只等一次', async () => {
  const denied = await setup([{ status: 403, body: err('AccessDenied') }])
  await kind(denied.s3)
  assert.equal(denied.seen.length, 1)
  const down = await setup([{ status: 503, body: err('SlowDown') }])
  await kind(down.s3)
  assert.equal(down.seen.length, 3)
  const logs: string[] = []
  const put = (ev: string) => { logs.push(ev) }
  await kind(createS3({ endpoint: 'http://127.0.0.1:1', bucket: 'd', accessKey: 'a', secretKey: 'b', region: '', router: direct, log: { info: put, warn: put, error: put, hide() {} }, backoff: 1 }), true)
  assert.equal(logs.length, 1)
})

test('区域不对：按返回里的区域再试，并记住', async () => {
  const { s3, seen } = await setup((q) => q.headers.authorization?.includes('/eu-west-1/s3/')
    ? { body: page() }
    : { status: 400, body: err('AuthorizationHeaderMalformed', '<Region>eu-west-1</Region>') })
  assert.equal(await kind(s3), 'ok')
  assert.equal(await kind(s3), 'ok')
  assert.equal(seen.length, 3)
})

test('R2 不认填的区域：改用 auto 再试', async () => {
  const { s3, seen } = await setup((q) => q.headers.authorization?.includes('/auto/s3/') ? { body: page() } : { status: 400, body: err('InvalidRegionName') })
  assert.equal(await kind(s3), 'ok')
  assert.equal(seen.length, 2)
  assert.equal(await kind((await setup([{ status: 400, body: err('InvalidRegionName') }])).s3), 'unknown', '不会没完没了')
})

test('按地址认出 R2', () => {
  const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
  const r2 = (endpoint: string) => createS3({ endpoint, bucket: 'd', accessKey: 'a', secretKey: 'b', region: '', router: direct, log }).r2
  assert.deepEqual(['https://abc.r2.cloudflarestorage.com', 'https://abc.eu.r2.cloudflarestorage.com', 'https://s3.amazonaws.com', 'https://r2.cloudflarestorage.com.example.test'].map(r2), [true, true, false, false])
})

test('存储一直说区域不对，不会没完没了', async () => {
  const { s3, seen } = await setup([{ status: 301, body: err('PermanentRedirect'), headers: { 'x-amz-bucket-region': 'eu-west-1' } }])
  assert.equal(await kind(s3), 'unknown')
  assert.equal(seen.length, 2)
})

test('日志里没有私有密钥和签名', async () => {
  const { s3, lines } = await setup(['drop', { status: 403, body: err('SignatureDoesNotMatch') }])
  await kind(s3)
  assert.doesNotMatch(lines.join('\n'), /SK-VERY-SECRET|Signature=|[0-9a-f]{64}/)
})
