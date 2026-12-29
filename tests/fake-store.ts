// 内存里的假存储，只为分段上传的收尾出错而做：可以在收尾前动手脚、让它一直拒绝、列不出分段。
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

type Meta = Record<string, string>
type Part = { body: Buffer; etag: string }
export type FakeUpload = { id: string; key: string; meta: Meta; parts: Map<number, Part> }
const MESSAGE = 'One or more of the specified parts could not be found.'
const md5 = (b: Buffer | string) => createHash('md5').update(b).digest('hex')
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)

export async function fakeStore() {
  const files = new Map<string, { body: Buffer; etag: string; meta: Meta }>()
  const uploads = new Map<string, FakeUpload>()
  let ids = 0
  let requests = 0
  const s = {
    endpoint: '', files, uploads, message: MESSAGE,
    /** 每传一段记一笔：第几次分段上传的第几段。 */
    sent: [] as string[], begun: 0, aborted: 0, listed: 0, completes: 0,
    /** 收尾时先问它：返回错误代码就照着拒绝；返回 null 就老实核对。可以趁机改存储里的分段。 */
    atComplete: (async () => null) as (u: FakeUpload, nth: number) => Promise<string | null> | string | null,
    /** 列分段、撤分段时改回这个状态码。 */
    listFails: 0, abortFails: 0, pageSize: 1000,
    close() {}
  }
  const server = http.createServer(async (q, r) => {
    const chunks: Buffer[] = []
    try { for await (const d of q) chunks.push(d as Buffer) } catch { return }
    const body = Buffer.concat(chunks)
    const url = new URL(q.url!, 'http://x')
    const p = url.searchParams
    const key = decodeURIComponent(url.pathname).slice('/demo/'.length)
    r.setHeader('x-amz-request-id', `REQ${++requests}`)
    const say = (status: number, text = '', headers: Record<string, string> = {}) => { r.writeHead(status, headers); r.end(q.method === 'HEAD' ? undefined : text) }
    const no = (status: number, code: string, message = code) => say(status, `<Error><Code>${code}</Code><Message>${message}</Message></Error>`)
    const meta = Object.fromEntries(Object.entries(q.headers).filter(([k]) => k === 'content-type' || k.startsWith('x-amz-meta-'))) as Meta
    const id = p.get('uploadId')

    if (p.has('uploads') && q.method === 'POST') {
      s.begun++
      const u: FakeUpload = { id: `up${++ids}`, key, meta, parts: new Map() }
      uploads.set(u.id, u)
      return say(200, `<R><UploadId>${u.id}</UploadId></R>`)
    }
    if (id !== null) {
      const u = uploads.get(id)
      if (q.method === 'DELETE') {
        if (s.abortFails) return no(s.abortFails, s.abortFails === 403 ? 'AccessDenied' : 'InternalError')
        s.aborted++
        return uploads.delete(id) ? say(204) : no(404, 'NoSuchUpload')
      }
      if (!u) return no(404, 'NoSuchUpload')
      if (q.method === 'PUT') {
        const n = Number(p.get('partNumber'))
        const from = q.headers['x-amz-copy-source']
        let data: Buffer = body
        if (from) {
          const [, a, b] = /bytes=(\d+)-(\d+)/.exec(String(q.headers['x-amz-copy-source-range']))!
          data = files.get(decodeURIComponent(String(from)).slice('/demo/'.length))!.body.subarray(Number(a), Number(b) + 1)
        }
        const part = { body: data, etag: md5(data) }
        u.parts.set(n, part)
        s.sent.push(`${id}/${n}`)
        return from ? say(200, `<CopyPartResult><ETag>"${part.etag}"</ETag></CopyPartResult>`) : say(200, '', { etag: `"${part.etag}"` })
      }
      if (q.method === 'GET') {
        s.listed++
        if (s.listFails) return no(s.listFails, s.listFails === 501 ? 'NotImplemented' : 'InternalError')
        const after = [...u.parts.keys()].sort((a, b) => a - b).filter((n) => n > Number(p.get('part-number-marker') ?? 0))
        const page = after.slice(0, Math.min(s.pageSize, Number(p.get('max-parts') ?? 1000)))
        return say(200, `<ListPartsResult><UploadId>${id}</UploadId><NextPartNumberMarker>${page.at(-1) ?? 0}</NextPartNumberMarker><IsTruncated>${page.length < after.length}</IsTruncated>${page.map((n) => `<Part><PartNumber>${n}</PartNumber><ETag>&quot;${u.parts.get(n)!.etag}&quot;</ETag><Size>${u.parts.get(n)!.body.length}</Size></Part>`).join('')}</ListPartsResult>`)
      }
      // 收尾
      const code = await s.atComplete(u, ++s.completes)
      if (code) return no(400, code, s.message)
      const want = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>(.*?)<\/ETag>/g)].map((m) => [Number(m[1]), m[2]!.replaceAll('&#34;', '')] as const)
      if (want.some(([n, tag]) => u.parts.get(n)?.etag !== tag)) return no(400, 'InvalidPart', s.message)
      if (q.headers['if-none-match'] && files.has(key)) return no(412, 'PreconditionFailed')
      files.set(key, { body: Buffer.concat(want.map(([n]) => u.parts.get(n)!.body)), etag: `${md5(want.map(([, t]) => t).join())}-${want.length}`, meta: u.meta })
      uploads.delete(id)
      return say(200, '<CompleteMultipartUploadResult/>')
    }
    if (p.has('delete')) return no(501, 'NotImplemented')
    if (p.has('list-type')) {
      const prefix = p.get('prefix') ?? ''
      const names = [...files.keys()].filter((k) => k.startsWith(prefix)).sort()
      const deep = !p.has('delimiter')
      const folders = new Set(deep ? [] : names.map((k) => k.slice(prefix.length)).filter((k) => k.includes('/')).map((k) => prefix + k.slice(0, k.indexOf('/') + 1)))
      const here = names.filter((k) => deep || !k.slice(prefix.length).includes('/'))
      return say(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${here.map((k) => `<Contents><Key>${esc(k)}</Key><Size>${files.get(k)!.body.length}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>"${files.get(k)!.etag}"</ETag></Contents>`).join('')}${[...folders].map((f) => `<CommonPrefixes><Prefix>${esc(f)}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`)
    }
    const f = files.get(key)
    if (q.method === 'PUT') { files.set(key, { body, etag: md5(body), meta }); return say(200, '', { etag: `"${md5(body)}"` }) }
    if (q.method === 'DELETE') { files.delete(key); return say(204) }
    if (!f) return no(404, 'NoSuchKey')
    say(200, f.body.toString('latin1'), { ...f.meta, etag: `"${f.etag}"` })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()))
  s.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  s.close = () => { server.closeAllConnections(); server.close() }
  return s
}
