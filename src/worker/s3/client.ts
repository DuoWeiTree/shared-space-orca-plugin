// 最小的 S3 客户端：签名、重试、把各种失败归成几类。每次访问都记一条日志。
import { createHash } from 'node:crypto'
import type { FailKind, FileEntry } from '../../protocol.ts'
import { describeError, errorCode, type Log } from '../log.ts'
import { createSender, type SendInput, type SendOutput, type Timeouts } from '../net/request.ts'
import type { Router } from '../net/route.ts'
import { signRequest } from './sign.ts'
import { blocksOf, textOf } from './xml.ts'

/** exists：说好不存在才写，结果已经有了。gone：要的东西不在了。changed：复制时源文件已经变了。odd-name：名字特殊，碰了可能动到别的文件。 */
export type S3Kind = FailKind | 'exists' | 'gone' | 'changed' | 'odd-name'

export class S3Error extends Error {
  readonly kind: S3Kind
  readonly code: string
  readonly status: number | undefined
  /** 存储自己的原话和请求编号，查原因、找存储客服都要用。 */
  said: { message?: string; requestId?: string } = {}
  constructor(kind: S3Kind, code: string, status?: number, cause?: unknown) {
    super(`${kind}: ${code}`, { cause })
    this.name = 'S3Error'
    this.kind = kind
    this.code = code
    this.status = status
  }
}

export type Listing = { folders: string[]; files: FileEntry[]; /** 和 files 一一对应，不带引号。 */ etags: string[]; next: string | null }
export type S3Request = {
  method?: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE'
  key?: string
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: Buffer
  onSent?: (bytes: number) => void
  sink?: (chunk: Buffer) => void | Promise<void>
  onHead?: SendInput['onHead']
  signal?: AbortSignal
  /** 等回应最多多少毫秒，默认 20 秒。 */
  patience?: number
  tries?: number
  quick?: boolean
  /** 状态码是 2xx 还不够，内容也要对。 */
  good?: (body: string) => boolean
  /** 遇到这个错误代码，原样再发一遍没有用。 */
  hopeless?: string
  /** 意料之中的状态码，不当成故障记日志。 */
  quiet?: number[]
}
export type S3 = {
  call(op: string, request: S3Request): Promise<SendOutput>
  /** `quick`：有人在等检查结果，连不上和超时就不再重试。 */
  listPage(q: { prefix: string; token?: string; max: number; quick?: boolean; /** 连同里面各层一起列。 */ deep?: boolean; signal?: AbortSignal }): Promise<Listing>
  /** 是不是 Cloudflare R2。它复制文件时认的条件和别家不同。 */
  readonly r2: boolean
  /** 复制时用来指明源文件的写法。 */
  sourceOf(key: string): string
  readonly log: Log
  close(): void
}
export type S3Options = {
  endpoint: string
  bucket: string
  accessKey: string
  secretKey: string
  region: string
  router: Router
  log: Log
  timeouts?: Timeouts
  /** 第一次重试前等多少毫秒。 */
  backoff?: number
}

const EMPTY_HASH = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const ATTEMPTS = 3
const RETRY: ReadonlySet<S3Kind> = new Set(['network', 'server', 'timeout', 'refused', 'dns', 'proxy'])
const RETRY_QUICK: ReadonlySet<S3Kind> = new Set(['network', 'server'])

const BY_CODE: Record<string, S3Kind> = {
  PreconditionFailed: 'exists', NoSuchKey: 'gone', NoSuchUpload: 'gone',
  InvalidAccessKeyId: 'auth', SignatureDoesNotMatch: 'auth', InvalidToken: 'auth', ExpiredToken: 'auth', MissingAuthenticationToken: 'auth', Unauthorized: 'auth',
  RequestTimeTooSkewed: 'clock', RequestExpired: 'clock', ExpiredRequest: 'clock',
  NoSuchBucket: 'bucket', InvalidBucketName: 'bucket',
  AccessDenied: 'denied', AllAccessDisabled: 'denied', AccountProblem: 'denied',
  SlowDown: 'server', ServiceUnavailable: 'server', InternalError: 'server', RequestTimeout: 'server',
  // 下面几个是「现在撞上了，过会儿再来」。撞上了不等于已经有这个文件。
  ConditionalRequestConflict: 'server', OperationAborted: 'server', TooManyRequests: 'server', TooMuchConcurrency: 'server'
}

export const kindOfCode = (code: string): S3Kind => BY_CODE[code] ?? 'unknown'

function networkKind(code: string): FailKind {
  if (code === 'SS_PROXY') return 'proxy'
  if (/^(ENOTFOUND|EAI_)/.test(code)) return 'dns'
  if (code === 'ECONNREFUSED') return 'refused'
  if (/TIMEOUT|ETIMEDOUT/.test(code)) return 'timeout'
  if (/CERT|SELF_SIGNED|UNABLE_TO_/.test(code)) return 'tls'
  if (/^(EPROTO|ERR_SSL_|HPE_)/.test(code)) return 'scheme'
  return 'network'
}

const isListing = (body: string) => /<ListBucketResult[\s>]/.test(body)

/** 写本机文件失败，不是网络的问题。被防火墙拦下的连接也可能是 EACCES，要排除。 */
const isLocal = (e: unknown) => {
  const { code = '', syscall } = e as { code?: string; syscall?: string }
  return syscall !== 'connect' && /^E(NOSPC|DQUOT|FBIG|IO|ROFS|ACCES|PERM|BADF|NOENT|BUSY)$/.test(code)
}

const BY_STATUS: Record<number, S3Kind> = { 401: 'auth', 403: 'denied', 404: 'gone', 412: 'exists' }

function refusal(res: SendOutput, body: string, object: boolean): S3Error {
  const { status } = res
  const code = /<Error[\s>]/.test(body) ? (textOf(body, 'Code') ?? '') : ''
  // R2：访问密钥长度不对时，不说密钥错，只说参数不对。
  if (code === 'InvalidArgument' && /credential access key/i.test(textOf(body, 'Message') ?? '')) return new S3Error('auth', code, status)
  if (code && BY_CODE[code]) return new S3Error(BY_CODE[code], code, status)
  if (status === 501) return new S3Error('unknown', code || 'HTTP_501', status) // 不支持这种请求，再试也一样
  if (status >= 500 || status === 429) return new S3Error('server', code || `HTTP_${status}`, status)
  if (status === 407) return new S3Error('proxy', 'HTTP_407', status)
  if (code) return new S3Error(status === 401 ? 'auth' : status === 403 ? 'denied' : 'unknown', code, status)
  if (status === 400 && /HTTP request (was sent )?to (an )?HTTPS/i.test(body)) return new S3Error('scheme', 'HTTP_TO_HTTPS', status)
  if (object && BY_STATUS[status]) return new S3Error(BY_STATUS[status], `HTTP_${status}`, status) // HEAD 没有内容，只能看状态码
  return new S3Error('not-s3', `HTTP_${status}`, status)
}

/** 签名要求查询参数严格按 RFC 3986 转义。 */
const strict = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const unescapeKey = (s: string) => {
  try {
    return decodeURIComponent(s.replaceAll('+', ' '))
  } catch {
    return s // 不是合法的转义，就是存储给的原名
  }
}

export const bareTag = (etag: string | undefined) => (etag ?? '').replace(/^(W\/)?"|"$/g, '')

function readListing(xml: string, prefix: string, deep: boolean): Listing {
  const name = textOf(xml, 'EncodingType') === 'url' ? unescapeKey : (s: string) => s
  const files: FileEntry[] = []
  const etags: string[] = []
  for (const b of blocksOf(xml, 'Contents')) {
    const key = name(textOf(b, 'Key') ?? '')
    if (key === prefix && !deep) continue // 这一层自己的空对象
    files.push([key.slice(prefix.length), Number(textOf(b, 'Size') ?? 0), Date.parse(textOf(b, 'LastModified') ?? '') || 0])
    etags.push(bareTag(textOf(b, 'ETag')))
  }
  const folders = blocksOf(xml, 'CommonPrefixes').map((b) => name(textOf(b, 'Prefix') ?? '').slice(prefix.length, -1))
  return { folders, files, etags, next: textOf(xml, 'IsTruncated') === 'true' ? (textOf(xml, 'NextContinuationToken') ?? null) : null }
}

export function createS3(options: S3Options): S3 {
  const { bucket, accessKey, secretKey, log } = options
  const sender = createSender(options.router)
  const timeouts = options.timeouts ?? { connect: 8_000, response: 20_000 }
  const backoff = options.backoff ?? 400
  let endpoint = new URL(options.endpoint)
  let region = options.region || 'us-east-1'

  const once = async (op: string, req: S3Request, attempt: number): Promise<SendOutput> => {
    const { method = 'GET', key, query = {}, body } = req
    const path = `/${strict(bucket)}${key === undefined ? '' : `/${key.split('/').map(strict).join('/')}`}`
    const search = Object.keys(query).sort().map((k) => `${strict(k)}=${strict(query[k]!)}`).join('&')
    const target = path + (search ? `?${search}` : '')
    const url = new URL(endpoint.origin)
    const started = performance.now()
    const facts = { op, method, host: url.host, path, ...(query.prefix === undefined ? {} : { prefix: query.prefix }), ...(query.partNumber ? { part: Number(query.partNumber) } : {}), ...(body ? { sent: body.length } : {}), attempt }
    const ms = () => Math.round(performance.now() - started)
    let res: SendOutput
    let received = 0
    const { sink } = req
    try {
      const sized: Record<string, string> = body || method === 'PUT' || method === 'POST' ? { 'content-length': String(body?.length ?? 0) } : {}
      const payloadHash = body?.length ? createHash('sha256').update(body).digest('hex') : EMPTY_HASH
      // 长度不参加签名：有的代理会改写它。
      const headers = { ...signRequest({ method, url, target, headers: req.headers ?? {}, payloadHash, accessKey, secretKey, region, now: new Date() }), ...sized }
      res = await sender.send({
        url, target, method, headers, timeouts: req.patience ? { ...timeouts, response: req.patience } : timeouts,
        ...(body?.length ? { body } : {}), ...(req.onSent ? { onSent: req.onSent } : {}), ...(req.signal ? { signal: req.signal } : {}),
        ...(req.onHead ? { onHead: req.onHead } : {}), ...(sink ? { sink: (d: Buffer) => { received += d.length; return sink(d) } } : {})
      })
    } catch (e) {
      const code = errorCode(e) ?? 'UNKNOWN'
      if (req.signal?.aborted) {
        log.info('s3.aborted', { ...facts, ms: ms(), received })
        throw Object.assign(new Error('已取消', { cause: e }), { code: 'SS_ABORTED' })
      }
      // 写本机文件失败也会从这里出来，它不是网络的问题。
      if (isLocal(e) || e instanceof S3Error) throw e
      log.warn('s3.failed', { ...facts, ms: ms(), received, code, error: describeError(e) })
      throw new S3Error(networkKind(code), code, undefined, e)
    }
    const text = res.body.toString('utf8')
    const fine = res.status >= 200 && res.status < 300 && (req.good?.(text) ?? true)
    if (fine) {
      log.info('s3.ok', { ...facts, ms: ms(), status: res.status, bytes: sink ? received : res.body.length, via: res.via })
      return res
    }
    const error = refusal(res, text, key !== undefined)
    const id = res.headers['x-amz-request-id'] ?? textOf(text, 'RequestId') ?? res.headers['cf-ray']
    const message = /<Error[\s>]/.test(text) ? textOf(text, 'Message')?.replaceAll(secretKey, '[已隐藏]').replaceAll(accessKey, '[已隐藏]').slice(0, 300) : undefined
    error.said = { ...(message ? { message } : {}), ...(typeof id === 'string' ? { requestId: id } : {}) }
    const expected = req.quiet?.includes(res.status)
    log[expected ? 'info' : 'warn'](expected ? 's3.answer' : 's3.failed', { ...facts, ms: ms(), status: res.status, code: error.code, kind: error.kind, ...error.said, via: res.via })
    const hinted = /^(AuthorizationHeaderMalformed|PermanentRedirect|IllegalLocationConstraintException|TemporaryRedirect)$/.test(error.code)
      ? (textOf(text, 'Region') ?? res.headers['x-amz-bucket-region'])
      : error.code === 'InvalidRegionName' ? 'auto' : undefined // R2 不认别家的区域名，它自己的叫 auto
    if (typeof hinted === 'string' && hinted && hinted !== region) {
      log.info('s3.region', { from: region, to: hinted })
      region = hinted
      // Amazon 的通用地址只认美东；其他区域要换成那个区域自己的地址。
      if (/^s3(\.[a-z0-9-]+)?\.amazonaws\.com$/.test(endpoint.hostname)) endpoint = new URL(`${endpoint.protocol}//s3.${hinted}.amazonaws.com`)
      return once(op, req, attempt)
    }
    throw error
  }

  const call: S3['call'] = async (op, req) => {
    const started = performance.now()
    const tries = req.tries ?? ATTEMPTS
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await once(op, req, attempt)
        if (attempt > 1) log.warn('s3.recovered', { op, host: endpoint.host, key: req.key, attempts: attempt, ms: Math.round(performance.now() - started) })
        return res
      } catch (e) {
        if (!(e instanceof S3Error) || attempt >= tries || e.code === req.hopeless || !(req.quick ? RETRY_QUICK : RETRY).has(e.kind)) throw e
        if (e.kind !== 'server') options.router.reset()
        await new Promise((r) => setTimeout(r, backoff * 3 ** (attempt - 1)))
      }
    }
  }

  return {
    call,
    log,
    r2: /\.r2\.cloudflarestorage\.com$/.test(endpoint.hostname),
    sourceOf: (key) => `/${strict(bucket)}/${key.split('/').map(strict).join('/')}`,
    async listPage({ prefix, token, max, quick, deep, signal }) {
      const query = { 'list-type': '2', 'encoding-type': 'url', 'max-keys': String(max), prefix, ...(deep ? {} : { delimiter: '/' }), ...(token ? { 'continuation-token': token } : {}) }
      const res = await call('list', { query, good: isListing, ...(quick ? { quick } : {}), ...(signal ? { signal } : {}) })
      return readListing(res.body.toString('utf8'), prefix, deep ?? false)
    },
    close: () => sender.close()
  }
}
