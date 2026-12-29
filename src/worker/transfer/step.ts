// 传一个文件时两个方向共用的东西：手里有什么、失败怎么归类。
import type { TransferFail, TransferFailKind } from '../../protocol.ts'
import { errorCode, type Log } from '../log.ts'
import { S3Error } from '../s3/client.ts'
import type { Objects } from '../s3/objects.ts'
import type { Task, TaskFile } from './types.ts'

export type Step = {
  task: Task
  i: number
  file: TaskFile
  o: Objects
  signal: AbortSignal
  log: Log
  platform: string
  /** 改内存里的记录并记账。sync：断电也不能丢。 */
  save(set: Partial<TaskFile>, sync?: boolean): void
  savePart(n: number, etag: string): void
  /** 这个文件一共传了多少字节。 */
  progress(bytes: number): void
}

/** 目标位置已经有同名的，要问人。 */
export class Ask extends Error {
  readonly old: { size: number; mtime: number }
  constructor(old: { size: number; mtime: number }) {
    super('有同名文件')
    this.old = old
  }
}

/** 已经知道该怎么跟人说的失败。 */
export class TransferError extends Error {
  readonly fail: TransferFail
  constructor(fail: TransferFail, cause?: unknown) {
    super(fail.kind, { cause })
    this.fail = fail
  }
}

export const isAborted = (e: unknown) => (e as { code?: string } | null)?.code === 'SS_ABORTED'
export const aborted = () => Object.assign(new Error('已取消'), { code: 'SS_ABORTED' })
export const stopIfAborted = (signal: AbortSignal) => { if (signal.aborted) throw aborted() }

const READING: Record<string, TransferFailKind> = { ENOENT: 'source-gone', ENOTDIR: 'source-gone', EBUSY: 'source-busy', EACCES: 'source-locked', EPERM: 'source-locked' }
const WRITING: Record<string, TransferFailKind> = { ENOSPC: 'no-space', EDQUOT: 'no-space', EFBIG: 'no-space', ENAMETOOLONG: 'too-long', SS_OUTSIDE: 'no-write' }

/** 读本机原文件。出错时说清是原文件的问题，不和网络混在一起。 */
export async function reading<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    const code = errorCode(e) ?? 'UNKNOWN'
    throw new TransferError({ kind: READING[code] ?? 'source-locked', code }, e)
  }
}
/** 写本机文件。 */
export async function writing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    const code = errorCode(e) ?? 'UNKNOWN'
    throw new TransferError({ kind: WRITING[code] ?? 'no-write', code }, e)
  }
}

export function failOf(e: unknown): TransferFail {
  if (e instanceof TransferError) return e.fail
  if (e instanceof S3Error) return { kind: e.code === 'KeyTooLongError' ? 'too-long' : e.kind === 'exists' || e.kind === 'changed' || e.kind === 'odd-name' ? 'unknown' : e.kind, code: e.code }
  return { kind: 'unknown', code: errorCode(e) }
}
