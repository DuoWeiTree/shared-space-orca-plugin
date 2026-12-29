// AWS Signature V4，放在 Authorization 头里。路径按 S3 的规矩只转义一次，用的就是 URL 里现成的写法。
import { createHash, createHmac } from 'node:crypto'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const hmac = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest()

export function signRequest(input: {
  method: string
  /** 查询参数要已经按 RFC 3986 转义好（空格是 %20）。 */
  url: URL
  /** 路径和参数的原样写法，默认从 url 里取。 */
  target?: string
  headers: Record<string, string>
  payloadHash: string
  accessKey: string
  secretKey: string
  region: string
  now: Date
}): Record<string, string> {
  const { method, url, payloadHash, accessKey, secretKey, region } = input
  const stamp = input.now.toISOString().replace(/[-:]|\.\d+/g, '')
  const day = stamp.slice(0, 8)
  const headers: Record<string, string> = { ...input.headers, 'x-amz-content-sha256': payloadHash, 'x-amz-date': stamp }
  const signed = Object.entries({ ...headers, host: url.host })
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, ' ')] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
  const names = signed.map(([k]) => k).join(';')
  const target = input.target ?? url.pathname + url.search
  const cut = target.indexOf('?')
  const path = cut < 0 ? target : target.slice(0, cut)
  const query = (cut < 0 ? '' : target.slice(cut + 1)).split('&').filter(Boolean).map((p) => (p.includes('=') ? p : p + '=')).sort().join('&')
  const canonical = [method, path, query, ...signed.map(([k, v]) => `${k}:${v}`), '', names, payloadHash].join('\n')
  const scope = `${day}/${region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n')
  const key = [region, 's3', 'aws4_request'].reduce<Buffer>((k, part) => hmac(k, part), hmac('AWS4' + secretKey, day))
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names}, Signature=${hmac(key, toSign).toString('hex')}` }
}
