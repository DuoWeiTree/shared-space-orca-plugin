// 传一个文件上去。小的一次传完，大的分段；中断后接着传，原文件变了就从头来。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { S3Error } from '../s3/client.ts'
import { isRejected, NOT_REACHED, type Objects } from '../s3/objects.ts'
import { describeError } from '../log.ts'
import { withNumber } from './local-name.ts'
import { Ask, reading, stopIfAborted, TransferError, type Step } from './step.ts'

export const PART = 8 * 1024 * 1024
const MAX_PARTS = 9_000 // 上限是 10,000，留点余量
const AT_ONCE = 3
const ROUNDS = 3

const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
  pdf: 'application/pdf', zip: 'application/zip', json: 'application/json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}
const typeOf = (name: string) => TYPES[path.posix.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream'

export const partSizeFor = (size: number) => PART * Math.max(1, Math.ceil(size / PART / MAX_PARTS))

/** 要从头再来一遍。changed：原文件变了；lost：存储里的分段没了。 */
class Again extends Error {
  readonly why: 'changed' | 'lost'
  constructor(why: 'changed' | 'lost') { super(why); this.why = why }
}

const kindOf = (e: unknown) => (e instanceof S3Error ? e.kind : null)

async function freeKey(o: Objects, key: string): Promise<string> {
  const cut = key.lastIndexOf('/') + 1
  for (let n = 2; ; n++) {
    const next = key.slice(0, cut) + withNumber(key.slice(cut), n)
    if (!(await o.stat(next))) return next
  }
}

/** 删掉存储里传到一半的分段。 */
export async function dropParts(s: Step): Promise<void> {
  if (!s.file.upload) return
  await s.o.abort(s.file.key, s.file.upload.id)
  s.save({ upload: null })
}

/**
 * 从头再传之前，撤掉旧的那次。存储不让撤也要放手，不然会一直卡在这套分段上；留下的只占地方，记一笔。
 * 连不上时照样抛出：等通了再说。
 */
async function startOver(s: Step): Promise<void> {
  try {
    await dropParts(s)
  } catch (e) {
    if (!(e instanceof S3Error) || NOT_REACHED.has(e.kind) || e.kind === 'server') throw e
    s.log.error('upload.parts_left', { task: s.task.id, keys: [s.file.key], uploadId: s.file.upload?.id.slice(0, 12), error: describeError(e) })
    s.save({ upload: null })
  }
}

export async function uploadFile(s: Step): Promise<void> {
  const { file, o } = s
  if (file.rel.endsWith('/')) {
    await o.put(file.key, Buffer.alloc(0), { mark: 'dir', type: 'application/x-directory', onlyNew: true, signal: s.signal })
      .catch((e: unknown) => { if (kindOf(e) !== 'exists') throw e })
    return
  }
  for (let round = 1; ; round++) {
    stopIfAborted(s.signal)
    const now = await reading(() => fs.promises.stat(file.local))
    if (now.size !== file.size || now.mtimeMs !== file.mtime) {
      s.log.warn('upload.source_changed', { task: s.task.id, file: file.rel, size: [file.size, now.size], round })
      await dropParts(s)
      s.save({ size: now.size, mtime: now.mtimeMs, mark: '' })
      s.progress(0)
    }
    if (file.mode === 'both' && !file.named) {
      await dropParts(s)
      s.save({ key: await freeKey(o, s.task.remote + file.rel), named: true, mark: '' }, true)
    }
    if (!file.mark) s.save({ mark: randomBytes(12).toString('hex') }, true)
    try {
      await (file.size <= PART ? whole(s) : parts(s))
      return
    } catch (e) {
      const kind = kindOf(e)
      // 名字被占了，或分段已经不在了：先看看是不是自己上次其实已经传成功。
      if (kind === 'exists' || kind === 'gone' || isRejected(e)) {
        if ((await markOf(s)) === file.mark) {
          s.log.info('upload.already_there', { task: s.task.id, file: file.rel, after: kind })
          return
        }
        if (kind === 'exists') {
          if (file.mode === 'both') { s.save({ named: false }); continue }
          throw new Ask((await o.stat(file.key)) ?? { size: 0, mtime: 0 })
        }
        await startOver(s) // 多半已经没了；撞上别的操作而作废的，可能还留着
        s.progress(0)
        s.log.warn('upload.parts_lost', { task: s.task.id, file: file.rel, round, error: describeError(e) })
        if (round >= ROUNDS) throw new TransferError({ kind: 'unknown', code: (e as S3Error).code }, e)
        continue
      }
      if (!(e instanceof Again)) throw e
      if (round >= ROUNDS) throw new TransferError({ kind: 'changing' })
    }
  }
}

/** 没有读内容的权限时认不出来，就当不是自己的，去问人。 */
const markOf = (s: Step) => s.o.mark(s.file.key).catch((e: unknown) => {
  if (kindOf(e) !== 'denied') throw e
  s.log.warn('upload.mark_unreadable', { file: s.file.rel, error: describeError(e) })
  return null
})

async function withSource<T>(s: Step, run: (read: (at: number, length: number) => Promise<Buffer>, same: () => Promise<void>) => Promise<T>): Promise<T> {
  const { file } = s
  const handle = await reading(() => fs.promises.open(file.local, 'r'))
  try {
    return await run(
      (at, length) => reading(async () => {
        const body = Buffer.allocUnsafe(length)
        for (let got = 0; got < length;) {
          const { bytesRead } = await handle.read(body, got, length - got, at + got)
          if (bytesRead === 0) return null
          got += bytesRead
        }
        return body
      }).then((body) => { if (!body) throw new Again('changed'); return body }),
      async () => {
        // 两边都看：别的程序可能直接改写，也可能另存一份再换名。
        const [open, there] = await reading(() => Promise.all([handle.stat(), fs.promises.stat(file.local)]))
        for (const x of [open, there]) if (x.size !== file.size || x.mtimeMs !== file.mtime) throw new Again('changed')
      }
    )
  } finally {
    await handle.close()
  }
}

const whole = (s: Step) => withSource(s, async (read, same) => {
  const { file, o } = s
  const body = await read(0, file.size)
  await same()
  await o.put(file.key, body, { mark: file.mark!, type: typeOf(file.rel), onlyNew: file.mode !== 'replace', signal: s.signal, onSent: s.progress })
})

const parts = (s: Step) => withSource(s, async (read, same) => {
  await sendParts(s, read, same)
  try {
    await finish(s)
  } catch (e) {
    if (!isRejected(e)) throw e
    if (!(await dropWrong(s, e))) throw e // 列不出来，只能从头再传
    await sendParts(s, read, same)
    await finish(s).catch(async (x: unknown) => {
      if (isRejected(x)) await dropWrong(s, x) // 这次只为记下两边各有什么
      throw x
    })
    s.log.warn('upload.parts_repaired', { task: s.task.id, file: s.file.rel, code: e.code })
  }
})

const finish = (s: Step) => s.o.complete(s.file.key, s.file.upload!.id, s.file.upload!.etags as string[], { onlyNew: s.file.mode !== 'replace' })

/** 存储说分段对不上：缺的和对不上的，当成没传过。列不出来返回 false。 */
async function dropWrong(s: Step, e: S3Error): Promise<boolean> {
  const { file, o } = s
  const { id, partSize, etags } = file.upload!
  const wrong = await o.inspect(file.key, id, etags.map((etag, n) => ({ etag: etag!, size: Math.min(partSize, file.size - n * partSize) })), e, s.signal)
  if (!wrong) return false
  if (wrong.length) {
    const bad = new Set(wrong)
    s.save({ upload: { id, partSize, etags: etags.map((etag, n) => (bad.has(n + 1) ? null : etag)) } }, true)
  }
  return true
}

/** 把还没传的段传完。 */
const sendParts = async (s: Step, read: (at: number, length: number) => Promise<Buffer>, same: () => Promise<void>): Promise<void> => {
  const { file, o } = s
  if (!file.upload) {
    // 开头和收尾不随取消中断：中断了就不知道存储里有没有留下东西。
    const partSize = partSizeFor(file.size)
    const id = await o.begin(file.key, { mark: file.mark!, type: typeOf(file.rel) })
    s.save({ upload: { id, partSize, etags: Array<string | null>(Math.ceil(file.size / partSize)).fill(null) } }, true)
  }
  const { id, partSize, etags } = file.upload!
  const sizeOf = (n: number) => Math.min(partSize, file.size - n * partSize)
  const todo = etags.flatMap((e, n) => (e === null ? [n] : []))
  let done = etags.reduce((sum, e, n) => sum + (e === null ? 0 : sizeOf(n)), 0)
  if (done > 0) s.log.info('upload.resumed', { task: s.task.id, file: file.rel, done, size: file.size })
  const moving = new Map<number, number>()
  const report = () => { let sum = done; for (const b of moving.values()) sum += b; s.progress(sum) }
  report()

  // 一段失败，其他几段也停下，回头一起接着传。
  const halt = new AbortController()
  const signal = AbortSignal.any([s.signal, halt.signal])
  let first: unknown
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    try {
      for (let n = todo.shift(); n !== undefined; n = todo.shift()) {
        stopIfAborted(signal)
        const at = n
        const body = await read(at * partSize, sizeOf(at))
        const etag = await o.part(file.key, id, at + 1, body, { signal, onSent: (b) => { moving.set(at, b); report() } })
        s.savePart(at, etag)
        moving.delete(at)
        done += body.length
        report()
      }
    } catch (e) {
      first ??= e
      halt.abort()
    }
  }))
  if (first !== undefined) throw first
  await same()
  stopIfAborted(s.signal)
}
