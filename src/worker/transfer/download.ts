// 取一个文件下来。先写成半成品，核对完再改名，不盖掉任何已有的文件。
import fs from 'node:fs'
import path from 'node:path'
import { describeError, errorCode } from '../log.ts'
import { S3Error } from '../s3/client.ts'
import { withNumber } from './local-name.ts'
import { checkRoom } from './plan.ts'
import { TransferError, writing, type Step } from './step.ts'
import type { Task } from './types.ts'

/** 每写这么多就落盘并记账一次；中断后最多重取这么多。 */
const SAVE_EVERY = 32 * 1024 * 1024
const ROUNDS = 3

export const halfOf = (task: Task, i: number) => path.join(path.dirname(task.files[i]!.local), `.ss-${task.id}-${i}.part`)

/** 改名，保证不盖掉已有的：同名就加编号。 */
async function land(s: Step, half: string): Promise<string> {
  const { dir, base } = path.parse(s.file.local)
  for (let n = 1; ; n++) {
    const target = n === 1 ? s.file.local : path.join(dir, withNumber(base, n))
    s.save({ landing: target })
    try {
      await fs.promises.link(half, target)
      await fs.promises.rm(half, { force: true })
      return target
    } catch (e) {
      const code = errorCode(e)
      if (code === 'EEXIST') continue
      if (code === 'ENOENT' || code === 'ENOSPC' || code === 'ENAMETOOLONG') throw e
      s.log.info('download.no_hard_link', { dir, error: describeError(e) }) // U 盘常见的格式不支持硬链接
    }
    try {
      await (await fs.promises.open(target, 'wx')).close()
    } catch (e) {
      if (errorCode(e) === 'EEXIST') continue
      throw e
    }
    try {
      await fs.promises.rename(half, target)
      return target
    } catch (e) {
      await fs.promises.rm(target, { force: true })
      throw e
    }
  }
}

/** 上次改名改到一半被停掉：已经有成品就不再下一遍。 */
async function landed(s: Step, half: string): Promise<string | null> {
  const { landing, size } = s.file
  if (!landing) return null
  const look = (p: string) => fs.promises.stat(p).catch((e: unknown) => { if (errorCode(e) === 'ENOENT') return null; throw e })
  const [there, left] = await Promise.all([look(landing), look(half)])
  if (!there || there.size !== size) return null
  if (left && (left.ino !== there.ino || left.dev !== there.dev)) return null
  await fs.promises.rm(half, { force: true })
  return landing
}

/** 返回最后存成的位置。 */
export async function downloadFile(s: Step): Promise<string> {
  const { file, o } = s
  if (file.rel.endsWith('/')) {
    await writing(() => fs.promises.mkdir(file.local, { recursive: true }))
    return file.local
  }
  const half = halfOf(s.task, s.i)
  await writing(() => fs.promises.mkdir(path.dirname(half), { recursive: true }))
  const already = await writing(() => landed(s, half))
  if (already) return already

  for (let round = 1; ; round++) {
    let at = file.etag ? (file.got ?? 0) : 0
    if (at > 0) {
      const there = await fs.promises.stat(half).catch((e: unknown) => { s.log.warn('download.half_missing', { file: file.rel, error: describeError(e) }); return null })
      if (!there || there.size < at) at = 0
    }
    if (at > 0) s.log.info('download.resumed', { task: s.task.id, file: file.rel, at, size: file.size })
    s.progress(at)
    await checkRoom(path.dirname(half), file.size - at, s.log)
    const handle = await writing(async () => {
      if (at === 0) await fs.promises.rm(half, { force: true })
      const h = await fs.promises.open(half, at === 0 ? 'wx' : 'r+')
      if (at > 0) await h.truncate(at)
      return h
    })
    let saved = at
    const settle = () => writing(async () => {
      if (at === saved) return
      await handle.datasync()
      saved = at
      s.save({ got: at })
    })
    const from = at
    try {
      if (from === 0 || from < file.size) {
        await o.get(file.key, {
          from, etag: from > 0 ? file.etag! : null, signal: s.signal,
          onStart: ({ etag, size }) => { if (from === 0) s.save({ etag: etag || null, got: 0, ...(Number.isNaN(size) ? {} : { size }) }) },
          sink: (chunk) => writing(async () => {
            for (let done = 0; done < chunk.length;) done += (await handle.write(chunk, done, chunk.length - done, at + done)).bytesWritten
            at += chunk.length
            s.progress(at)
            if (at - saved >= SAVE_EVERY) await settle()
          })
        })
      }
      if (at !== file.size) throw new S3Error('network', 'SHORT_BODY')
      await settle()
    } catch (e) {
      if (e instanceof S3Error && e.kind === 'gone') throw new TransferError({ kind: 'gone', code: e.code }, e)
      // 存储里的内容换过了：手里这半截作废，从头取新的。
      if (from > 0 && e instanceof S3Error && (e.kind === 'exists' || e.status === 416 || e.code === 'RANGE_IGNORED')) {
        s.log.warn('download.restart', { task: s.task.id, file: file.rel, from, round, code: e.code })
        s.save({ got: 0, etag: null })
        if (round < ROUNDS) continue
      }
      if (!(e instanceof TransferError)) await settle() // 断线前收到的先记下，回头接着下
      throw e
    } finally {
      await handle.close()
    }
    return writing(() => land(s, half))
  }
}
