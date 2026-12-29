// 对单个文件的操作：查、传、取、分段传，以及走遍一个文件夹。
import { createHash } from 'node:crypto'
import type { FileEntry } from '../../protocol.ts'
import { describeError } from '../log.ts'
import { bareTag, kindOfCode, S3Error, type S3, type S3Kind, type S3Request } from './client.ts'
import { blocksOf, textOf } from './xml.ts'

/** 随机记号。请求发出去、回答丢了的时候，靠它认出存储里那份是不是自己传的。 */
const MARK = 'x-amz-meta-ss-upload'
const CONFLICT = 'ConditionalRequestConflict'
/** 收尾时存储说分段对不上。换一套标记，或整个重来，才有用。 */
const REJECTED = /^InvalidPart(Order)?$/
const LIST_PARTS = 1_000
/** 日志里一次最多写几段。 */
const PARTS_LOGGED = 300
const FINISH_PATIENCE = 5 * 60_000
/** 一次能复制的上限是 5 GB，更大的要分段。 */
const COPY_LIMIT = 5 * 1000 ** 3
const COPY_PART = 512 * 1024 ** 2
const MAX_PARTS = 9_000
const PARTS_AT_ONCE = 3
const REMOVE_BATCH = 1_000
const REMOVE_AT_ONCE = 6

/** 一个文件当时的样子。三样都没变，才算还是那一个。 */
export type Stamp = { size: number; mtime: number; etag: string }
export type Found = [...FileEntry, etag: string]

/**
 * 有空段、「.」、「..」的名字碰不得：有的存储会把它们当成另一个名字。
 * 实测 RustFS 1.0.6 删「/safe」时，删掉的是「safe」，还返回成功。
 */
export const isOdd = (key: string) => key.split('/').some((s, i, all) => s === '.' || s === '..' || (s === '' && (i === 0 || i < all.length - 1)))
/** 放进批量删除的 XML 里不会走样。首尾的空格有的存储会去掉，就成了别的文件。 */
const fitsXml = (key: string) => key === key.trim() && !/[\u0000-\u001f\u007f\ufffe\uffff]/.test(key)

type Sending = { onSent?: (bytes: number) => void; signal?: AbortSignal }
export type Objects = {
  /** 用列目录来查，因为只有列目录的权限是一定有的。 */
  stat(key: string, signal?: AbortSignal): Promise<Stamp | null>
  /** 这个开头的东西有没有，哪怕一个。 */
  any(prefix: string): Promise<boolean>
  mark(key: string): Promise<string | null>
  put(key: string, body: Buffer, o: Sending & { mark: string; type: string; onlyNew: boolean }): Promise<void>
  get(key: string, o: { from: number; etag: string | null; onStart: (info: { etag: string; size: number }) => void; sink: (chunk: Buffer) => void | Promise<void>; signal?: AbortSignal }): Promise<void>
  begin(key: string, o: { mark: string; type: string }): Promise<string>
  part(key: string, id: string, n: number, body: Buffer, o: Sending): Promise<string>
  complete(key: string, id: string, etags: string[], o: { onlyNew: boolean }): Promise<void>
  abort(key: string, id: string): Promise<void>
  /**
   * 收尾被拒以后，把记下的分段和存储里的逐个比，两边都记进日志。返回缺的和对不上的是第几段，从 1 数起。
   * 列不出来返回 null；连不上之类过会儿会好的，照样抛出。
   */
  inspect(key: string, id: string, recorded: { etag: string; size: number }[], why: S3Error, signal?: AbortSignal): Promise<number[] | null>
  /** flat：只看这一层的文件，不进里面的文件夹。 */
  walk(prefix: string, o?: { flat?: boolean; signal?: AbortSignal }): AsyncGenerator<Found[]>
  /** 两个是不是同一次上传来的：记号会跟着复制过去。 */
  sameUpload(a: string, b: string): Promise<boolean>
  /** 源没变、目标还没有，才复制。文件类型等信息照旧。返回新文件的 ETag。onDone：又复制好了多少字节；分段对不上要重来时，会先减回去。 */
  copy(from: string, to: string, o: { size: number; etag: string; mark: string; onDone?: (bytes: number) => void; /** 不再开始新的分段。 */ signal?: AbortSignal; limit?: number; partSize?: number }): Promise<string>
  /** 返回没删掉的，和各自的原因。本来就没有的算删掉了。 */
  remove(keys: string[]): Promise<Map<string, S3Error>>
}

const xml = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
export const isRejected = (e: unknown): e is S3Error => e instanceof S3Error && REJECTED.test(e.code)
const isGone = (e: unknown) => e instanceof S3Error && e.kind === 'gone'

/** 有一个出错就不再派新的，等手上的都停下再抛：不留还在跑的请求。 */
export const each = async <T>(list: T[], atOnce: number, run: (x: T, i: number) => Promise<void>) => {
  let next = 0
  let broken: { e: unknown } | null = null
  await Promise.all(Array.from({ length: Math.min(atOnce, list.length) }, async () => {
    while (next < list.length && !broken) {
      const i = next++
      try { await run(list[i]!, i) } catch (e) { broken ??= { e } }
    }
  }))
  if (broken) throw (broken as { e: unknown }).e
}
/** 换哪个文件都一样，或过会儿会好：不当成某一个文件的问题。 */
const NOT_ABOUT_FILE: ReadonlySet<S3Kind> = new Set(['dns', 'refused', 'timeout', 'network', 'proxy', 'tls', 'scheme', 'not-s3', 'auth', 'clock', 'bucket', 'server'])

/** 和存储之间没通，或密钥、时间不对：这时候什么都问不出来，也别急着扔掉已经传好的。 */
export const NOT_REACHED: ReadonlySet<S3Kind> = new Set(['dns', 'refused', 'timeout', 'network', 'proxy', 'tls', 'scheme', 'auth', 'clock'])

/** base：起始文件夹，以 / 结尾。写、删、复制到它外面的，在发请求前就拦下。 */
export function objects(s3: S3, base = ''): Objects {
  /** 存储认不认批量删除。 */
  let bulk = true
  const barred = (key: string) => (isOdd(key) || key.length <= base.length || !key.startsWith(base) ? new S3Error('odd-name', isOdd(key) ? 'ODD_NAME' : 'OUTSIDE') : null)
  const guard = (...keys: string[]) => { for (const k of keys) { const bad = barred(k); if (bad) throw bad } }

  /** 存储不认「不存在才写入」的那几种操作，退回先查再写。各种操作分开记：有的存储只是复制不认。 */
  const unconditional = new Set<string>()
  /** R2 复制时不认标准的写法，要用它自己的，不然会盖掉已有的。 */
  const onlyNewHeader = (op: string) => (s3.r2 && op === 'copy' ? 'cf-copy-destination-if-none-match' : 'if-none-match')

  const stat: Objects['stat'] = async (key, signal) => {
    const page = await s3.listPage({ prefix: key, max: 2, deep: true, ...(signal ? { signal } : {}) })
    const at = page.files.findIndex(([rest]) => rest === '')
    return at < 0 ? null : { size: page.files[at]![1], mtime: page.files[at]![2], etag: page.etags[at]! }
  }
  const write = async (op: string, key: string, onlyNew: boolean, request: S3Request) => {
    // 有的存储不认这个请求头，也不报错，直接盖掉。所以一律先查一次。
    if (onlyNew && (await stat(key))) throw new S3Error('exists', 'FOUND_BY_LIST')
    if (onlyNew && !unconditional.has(op)) {
      try {
        return await s3.call(op, { ...request, headers: { ...request.headers, [onlyNewHeader(op)]: '*' }, quiet: [412] })
      } catch (e) {
        if (!(e instanceof S3Error) || !/^(NotImplemented|InvalidArgument|InvalidRequest|HTTP_501)$/.test(e.code)) throw e
        unconditional.add(op)
      }
    }
    return s3.call(op, request)
  }
  const mark: Objects['mark'] = async (key) => {
    try {
      const got = (await s3.call('head', { method: 'HEAD', key, quiet: [404] })).headers[MARK]
      return typeof got === 'string' ? got : null
    } catch (e) {
      if (isGone(e)) return null
      throw e
    }
  }
  const sameUpload: Objects['sameUpload'] = async (a, b) => {
    const [x, y] = [await mark(a), await mark(b)]
    return x !== null && x !== 'dir' && x === y
  }
  const complete: Objects['complete'] = async (key, id, etags, { onlyNew }) => {
    const body = `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${xml(e)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`
    await write('mpu.complete', key, onlyNew, {
      method: 'POST', key, query: { uploadId: id }, body: Buffer.from(body), headers: { 'content-type': 'application/xml' }, patience: FINISH_PATIENCE,
      good: (text) => !/<Error[\s>]/.test(text), // 拼到一半出错时，状态码已经是 200 了
      hopeless: CONFLICT
    }).catch((e: unknown) => {
      // S3 的说明：收尾时撞上别的操作，这次分段上传就作废了，要从头再来。
      throw e instanceof S3Error && e.code === CONFLICT ? new S3Error('gone', CONFLICT, e.status, e) : e
    })
  }
  const abort: Objects['abort'] = async (key, id) => {
    await s3.call('mpu.abort', { method: 'DELETE', key, query: { uploadId: id }, quiet: [404] }).catch((e: unknown) => { if (!isGone(e)) throw e })
  }
  type StoredPart = { etag: string; size: number }
  const storedParts = async (key: string, id: string, signal?: AbortSignal) => {
    const found = new Map<number, StoredPart>()
    for (let marker = 0; ;) {
      const text = (await s3.call('mpu.parts', {
        key, query: { uploadId: id, 'max-parts': String(LIST_PARTS), ...(marker ? { 'part-number-marker': String(marker) } : {}) },
        good: (t) => /<ListPartsResult[\s>]/.test(t), ...(signal ? { signal } : {})
      })).body.toString('utf8')
      for (const b of blocksOf(text, 'Part')) found.set(Number(textOf(b, 'PartNumber')), { etag: bareTag(textOf(b, 'ETag')), size: Number(textOf(b, 'Size')) })
      if (textOf(text, 'IsTruncated') !== 'true') return found
      const next = Number(textOf(text, 'NextPartNumberMarker'))
      if (!(next > marker)) throw new S3Error('unknown', 'PARTS_PAGE_STUCK') // 不往前走就会没完没了
      marker = next
    }
  }
  const inspect: Objects['inspect'] = async (key, id, recorded, why, signal) => {
    let stored: Map<number, StoredPart> | null = null
    let unlisted: unknown
    try { stored = await storedParts(key, id, signal) } catch (e) { unlisted = e }
    const wrong = recorded.flatMap((r, i) => {
      const s = stored?.get(i + 1)
      return s && s.size === r.size && s.etag === bareTag(r.etag) ? [] : [i + 1]
    })
    // 段太多时只写对不上的，日志才不会被撑爆。
    const many = Math.max(recorded.length, stored?.size ?? 0) > PARTS_LOGGED
    const pick = new Set(wrong)
    const show = (all: [number, StoredPart][]) => (many && wrong.length ? all.filter(([n]) => pick.has(n)) : all).slice(0, PARTS_LOGGED).map(([n, p]) => `${n}:${p.size}:${bareTag(p.etag).slice(0, 8)}`)
    s3.log.warn('mpu.parts_rejected', {
      key, uploadId: id.slice(0, 12), status: why.status, code: why.code, ...why.said,
      recordedCount: recorded.length, storedCount: stored?.size ?? null, wrong: stored ? wrong.slice(0, PARTS_LOGGED) : null,
      recorded: show(recorded.map((r, i) => [i + 1, r])), stored: stored && show([...stored].sort(([a], [b]) => a - b)),
      ...(unlisted === undefined ? {} : { unlisted: describeError(unlisted) })
    })
    if (stored) return wrong
    if (!(unlisted instanceof S3Error) || NOT_REACHED.has(unlisted.kind) || isGone(unlisted)) throw unlisted
    return null
  }
  const start = async (key: string, headers: Record<string, string>) => {
    const res = await s3.call('mpu.begin', { method: 'POST', key, query: { uploads: '' }, headers })
    const id = textOf(res.body.toString('utf8'), 'UploadId')
    if (!id) throw new S3Error('unknown', 'NO_UPLOAD_ID', res.status)
    return id
  }

  // ---------- 复制 ----------
  const copied = (text: string) => /<ETag>/.test(text) && !/<Error[\s>]/.test(text)
  const copyParts = async (from: string, to: string, o: Parameters<Objects['copy']>[2], source: Record<string, string>, again = false): Promise<void> => {
    let done = 0
    const { headers } = await s3.call('head', { method: 'HEAD', key: from })
    const kept: Record<string, string> = { [MARK]: o.mark }
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v !== 'string' || k === MARK || !/^(content-type|content-encoding|content-disposition|content-language|cache-control|expires|x-amz-meta-.+)$/.test(k)) continue
      if (/[^\x20-\x7e]/.test(v)) throw new S3Error('unknown', 'ODD_METADATA') // 照抄会走样，宁可不复制
      kept[k] = v
    }
    // R2 分段复制时不认「源没变才复制」，发了可能整个被拒。都靠拼起来之前再查一次。
    const origin = s3.r2 ? { 'x-amz-copy-source': source['x-amz-copy-source']! } : source
    const id = await start(to, kept)
    try {
      const partSize = Math.max(o.partSize ?? COPY_PART, Math.ceil(o.size / MAX_PARTS))
      const parts = Array.from({ length: Math.ceil(o.size / partSize) }, (_, n) => n)
      const etags: string[] = []
      const sizeOf = (n: number) => Math.min(partSize, o.size - n * partSize)
      await each(parts, PARTS_AT_ONCE, async (n) => {
        if (o.signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'SS_ABORTED' })
        const res = await s3.call('mpu.copy', {
          method: 'PUT', key: to, query: { partNumber: String(n + 1), uploadId: id }, patience: FINISH_PATIENCE, good: copied, quiet: [412],
          headers: { ...origin, 'x-amz-copy-source-range': `bytes=${n * partSize}-${n * partSize + sizeOf(n) - 1}` }
        })
        etags[n] = textOf(res.body.toString('utf8'), 'ETag')!
        done += sizeOf(n)
        o.onDone?.(sizeOf(n))
      })
      const now = await stat(from)
      if (!now) throw new S3Error('gone', 'SOURCE_GONE')
      if (now.size !== o.size || now.etag !== o.etag) throw new S3Error('changed', 'SOURCE_CHANGED')
      await complete(to, id, etags, { onlyNew: true }).catch(async (e: unknown) => {
        // 只为留下记录：查不出来也不能盖住真正的原因。
        if (isRejected(e)) await inspect(to, id, etags.map((etag, n) => ({ etag, size: sizeOf(n) })), e).catch((x: unknown) => s3.log.warn('mpu.inspect_failed', { key: to, error: describeError(x) }))
        throw e
      })
    } catch (e) {
      await abort(to, id).catch((x: unknown) => { throw new S3Error(x instanceof S3Error ? x.kind : 'unknown', 'PARTS_LEFT', undefined, e) })
      if (isRejected(e) && !again) {
        s3.log.warn('copy.again', { key: to, code: e.code, bytes: o.size })
        o.onDone?.(-done) // 刚才那些不算数了
        return copyParts(from, to, o, source, true)
      }
      throw e
    }
  }

  // ---------- 删除 ----------
  const removeOne = async (key: string): Promise<S3Error | null> => {
    try {
      await s3.call('delete', { method: 'DELETE', key, quiet: [404] })
      return null
    } catch (e) {
      if (isGone(e)) return null
      if (!(e instanceof S3Error) || NOT_ABOUT_FILE.has(e.kind)) throw e
      return e
    }
  }
  /** 返回回答里没说清楚、要一个个再处理的。 */
  const removeMany = async (keys: string[], failed: Map<string, S3Error>): Promise<{ again: string[]; unsaid: string[] }> => {
    const body = Buffer.from(`<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${keys.map((k) => `<Object><Key>${xml(k)}</Key></Object>`).join('')}</Delete>`)
    let text: string
    try {
      text = (await s3.call('delete.many', {
        method: 'POST', query: { delete: '' }, body, patience: FINISH_PATIENCE, good: (t) => /<DeleteResult[\s>/]/.test(t),
        headers: { 'content-type': 'application/xml', 'content-md5': createHash('md5').update(body).digest('base64') }
      })).body.toString('utf8')
    } catch (e) {
      if (!(e instanceof S3Error) || (NOT_ABOUT_FILE.has(e.kind) && e.kind !== 'not-s3')) throw e
      if (e.kind === 'denied') {
        for (const k of keys) failed.set(k, e)
        return { again: [], unsaid: [] }
      }
      bulk = false // 这个存储不认批量删除，以后都一个个删
      return { again: keys, unsaid: [] }
    }
    const said = new Map<string, string | null>()
    for (const b of blocksOf(text, 'Deleted')) said.set(textOf(b, 'Key') ?? '', null)
    for (const b of blocksOf(text, 'Error')) said.set(textOf(b, 'Key') ?? '', textOf(b, 'Code') || 'NO_CODE')
    const [again, unsaid]: [string[], string[]] = [[], []]
    for (const k of keys) {
      const code = said.get(k)
      if (code === undefined) unsaid.push(k)
      else if (code !== null && kindOfCode(code) === 'server') again.push(k)
      else if (code !== null && kindOfCode(code) !== 'gone') failed.set(k, new S3Error(kindOfCode(code), code))
    }
    return { again, unsaid }
  }

  return {
    stat,
    any: async (prefix) => (await s3.listPage({ prefix, max: 1, deep: true })).files.length > 0,
    mark,
    sameUpload,
    async put(key, body, { mark, type, onlyNew, ...sending }) {
      if (base) guard(key)
      await write('put', key, onlyNew, { method: 'PUT', key, body, headers: { 'content-type': type, [MARK]: mark }, ...sending })
    },
    async get(key, { from, etag, onStart, sink, signal }) {
      let head: { etag: string; size: number } | null = null
      await s3.call('get', {
        key, tries: 1, headers: { ...(from > 0 ? { range: `bytes=${from}-` } : {}), ...(etag ? { 'if-match': etag } : {}) },
        ...(signal ? { signal } : {}), sink, quiet: [412],
        onHead: ({ status, headers }) => {
          const total = status === 206 ? /\/(\d+)$/.exec(headers['content-range'] ?? '')?.[1] : headers['content-length']
          // 要的是后半截却给了整份，接着写就会错位。
          if (from > 0 && status !== 206) throw new S3Error('unknown', 'RANGE_IGNORED', status)
          head = { etag: headers.etag ?? '', size: Number(total ?? NaN) }
          onStart(head)
        }
      })
    },
    begin: (key, { mark, type }) => start(key, { 'content-type': type, [MARK]: mark }),
    async part(key, id, n, body, sending) {
      const res = await s3.call('mpu.part', { method: 'PUT', key, query: { partNumber: String(n), uploadId: id }, body, ...sending })
      if (!res.headers.etag) throw new S3Error('unknown', 'NO_ETAG', res.status)
      return res.headers.etag
    },
    complete,
    abort,
    inspect,
    async *walk(prefix, { flat, signal } = {}) {
      let token: string | undefined
      do {
        const page = await s3.listPage({ prefix, max: 1000, deep: !flat, ...(token ? { token } : {}), ...(signal ? { signal } : {}) })
        yield page.files.map(([name, size, mtime], i): Found => [name, size, mtime, page.etags[i]!])
        token = page.next ?? undefined
      } while (token)
    },
    async copy(from, to, o) {
      guard(from, to)
      const source = { 'x-amz-copy-source': s3.sourceOf(from), ...(o.etag ? { 'x-amz-copy-source-if-match': `"${o.etag}"` } : {}) }
      const whole = o.size <= (o.limit ?? COPY_LIMIT)
      try {
        if (!whole) {
          await copyParts(from, to, o, source)
          return (await stat(to))?.etag ?? ''
        }
        const res = await write('copy', to, true, { method: 'PUT', key: to, headers: source, patience: FINISH_PATIENCE, good: copied })
        o.onDone?.(o.size)
        return bareTag(textOf(res.body.toString('utf8'), 'ETag'))
      } catch (e) {
        if (e instanceof S3Error && e.code === CONFLICT) throw new S3Error('changed', CONFLICT, e.status, e)
        if (!(e instanceof S3Error) || e.kind !== 'exists') throw e
        // 「源变了」和「目标已经有了」回的是同一个状态码，要分清。
        const now = await stat(from)
        if (!now) throw new S3Error('gone', 'SOURCE_GONE', undefined, e)
        if (now.size !== o.size || now.etag !== o.etag) throw new S3Error('changed', 'SOURCE_CHANGED', undefined, e)
        // 也可能是上一次其实复制成了，只是回答丢了。
        const there = await stat(to)
        if (!there) throw new S3Error('changed', 'SOURCE_CHANGED', undefined, e)
        const mine = there.size === o.size && (whole ? there.etag === o.etag || (await sameUpload(from, to)) : (await mark(to)) === o.mark) // S3 复制分段传的文件，会给新的 ETag
        if (!mine) throw e
        o.onDone?.(o.size)
        return there.etag
      }
    },
    async remove(keys) {
      const failed = new Map<string, S3Error>()
      const single: string[] = []
      const many: string[] = []
      for (const k of keys) {
        const bad = barred(k)
        if (bad) failed.set(k, bad)
        else (bulk && fitsXml(k) ? many : single).push(k)
      }
      const unsaid: string[] = []
      for (let i = 0; i < many.length; i += REMOVE_BATCH) {
        const batch = many.slice(i, i + REMOVE_BATCH)
        const left = bulk ? await removeMany(batch, failed) : { again: batch, unsaid: [] }
        single.push(...left.again)
        unsaid.push(...left.unsaid)
      }
      await each(single, REMOVE_AT_ONCE, async (k) => { const e = await removeOne(k); if (e) failed.set(k, e) })
      await each(unsaid, REMOVE_AT_ONCE, async (k) => { if (await stat(k)) failed.set(k, new S3Error('unknown', 'STILL_THERE')) })
      return failed
    }
  }
}
