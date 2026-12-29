// 连接设置存在 ~/.shared-space-orca/config.json；私有密钥只进 Orca 的加密存储，文件里只记它的编号。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ConnInput, Fail, SavedConn } from '../protocol.ts'
import { describeError, type Log } from './log.ts'

export type Secrets = {
  protection(): Promise<string>
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}
/** ref 是密钥的编号，传输任务靠它记住自己用的是哪一把。只在内存里的以 mem- 开头。 */
export type Loaded = { conn: SavedConn | null; secret: string | null; ref: string | null; memoryOnly: boolean }
export type Config = {
  load(): Promise<Loaded>
  /** 写不进去就抛错，并保证原来的设置和密钥都还在。 */
  replace(conn: SavedConn, secret: string): Promise<{ ref: string; memoryOnly: boolean }>
  secretOf(ref: string): Promise<string | null>
  /** 用旧密钥的任务都结束了。不是旧密钥就什么也不做。 */
  release(ref: string): Promise<void>
  /** 删掉已经没有任务在用的旧密钥。 */
  tidy(): Promise<void>
  clear(): Promise<{ secretLeft: boolean }>
}

type Stored = {
  version: 1
  conn: SavedConn | null
  secretRef: string | null
  /** 该删的密钥编号。先记下再动手，中途断电也能在下次启动时补删。 */
  cleanup: string[]
  /** 已经换掉、但还有任务没传完的密钥。 */
  held: string[]
}
const NOTHING: Stored = { version: 1, conn: null, secretRef: null, cleanup: [], held: [] }
const FIELDS = ['endpoint', 'bucket', 'accessKey', 'region', 'name', 'startFolder'] as const

function parse(text: string): Stored {
  const raw = JSON.parse(text) as Partial<Stored> | null
  if (raw?.version !== 1) throw new Error('版本不认识')
  const conn = raw.conn ?? null
  if (conn && !FIELDS.every((f) => typeof conn[f] === 'string')) throw new Error('连接信息不完整')
  const refs = (x: unknown) => (Array.isArray(x) ? x.filter((r) => typeof r === 'string') : [])
  return {
    version: 1,
    conn: conn && (Object.fromEntries(FIELDS.map((f) => [f, conn[f]])) as SavedConn),
    secretRef: typeof raw.secretRef === 'string' ? raw.secretRef : null,
    cleanup: refs(raw.cleanup),
    held: refs(raw.held)
  }
}

export function createConfig({ dir, secrets, log, inUse = () => false }: { dir: string; secrets: Secrets; log: Log; /** 还有没传完的任务在用这把密钥吗。 */ inUse?: (ref: string) => boolean }): Config {
  const file = path.join(dir, 'config.json')

  const memory = new Map<string, string>()
  let current: string | null = null
  /** 读出来、改、写回去要连着做完，不能两件事交错。 */
  let queue: Promise<unknown> = Promise.resolve()
  const alone = <T>(run: () => Promise<T>): Promise<T> => {
    const result = queue.then(run)
    queue = result.catch(() => undefined)
    return result
  }

  const read = async (): Promise<Stored> => {
    let text: string
    try {
      text = await fs.promises.readFile(file, 'utf8')
    } catch (e) {
      if ((e as { code?: string }).code !== 'ENOENT') log.error('config.unreadable', { file, error: describeError(e) })
      return NOTHING
    }
    try {
      return parse(text)
    } catch (e) {
      const kept = path.join(dir, `config.broken-${Date.now()}.json`)
      log.error('config.broken', { file, kept, error: describeError(e) })
      await fs.promises.rename(file, kept).catch((x: unknown) => log.warn('config.keep_failed', { error: describeError(x) }))
      return NOTHING
    }
  }
  const write = async (value: Stored) => {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    await fs.promises.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600, flush: true })
    await fs.promises.rename(temp, file)
  }
  /** 删掉名单里的密钥，返回没删掉的。 */
  const sweep = async (value: Stored): Promise<string[]> => {
    if (value.cleanup.length === 0) return []
    const left: string[] = []
    for (const ref of value.cleanup) {
      try {
        await secrets.delete(ref)
        log.info('secret.deleted', { ref })
      } catch (e) {
        left.push(ref)
        log.error('secret.delete_failed', { ref, error: describeError(e) })
      }
    }
    await write({ ...value, cleanup: left }).catch((e: unknown) => log.warn('config.cleanup_not_saved', { error: describeError(e) }))
    return left
  }

  const letGo = (stored: Stored): Stored => {
    const idle = stored.held.filter((r) => !inUse(r))
    return idle.length === 0 ? stored : { ...stored, held: stored.held.filter((r) => !idle.includes(r)), cleanup: [...stored.cleanup, ...idle] }
  }
  /** 换下来的密钥：还有任务在用就先留着，没有就进该删的名单。 */
  const retire = (old: Stored) => {
    const ref = old.secretRef
    if (ref && inUse(ref)) {
      log.info('secret.held', { ref })
      return { held: [...old.held, ref], cleanup: old.cleanup }
    }
    return { held: old.held, cleanup: ref ? [...old.cleanup, ref] : old.cleanup }
  }

  return {
    tidy: () => alone(async () => { await sweep(letGo(await read())) }),

    load: () => alone(async () => {
      const stored = letGo(await read())
      await sweep(stored)
      if (!stored.conn) return { conn: null, secret: null, ref: null, memoryOnly: false }
      let secret: string | null = null
      if (stored.secretRef) {
        try {
          secret = await secrets.get(stored.secretRef)
          if (secret === null) log.warn('secret.missing', { ref: stored.secretRef })
        } catch (e) {
          log.error('secret.read_failed', { ref: stored.secretRef, error: describeError(e) })
        }
      }
      current = secret === null ? null : stored.secretRef
      return { conn: stored.conn, secret, ref: current, memoryOnly: stored.secretRef === null }
    }),

    replace: (conn, secret) => alone(async () => {
      const old = await read()
      let ref: string | null = null
      const protection = await secrets.protection().catch((e: unknown) => {
        log.warn('secret.protection_unknown', { error: describeError(e) })
        return 'unavailable'
      })
      if (protection === 'unavailable') log.warn('secret.memory_only', { why: '这台电脑没有加密存储' })
      else {
        ref = `sk-${randomBytes(8).toString('hex')}`
        await write({ ...old, cleanup: [...old.cleanup, ref] })
        try {
          await secrets.set(ref, secret)
        } catch (e) {
          log.warn('secret.memory_only', { why: '加密存储写不进去', error: describeError(e) })
          ref = null
        }
      }
      const next: Stored = { version: 1, conn, secretRef: ref, ...retire(old) }
      try {
        await write(next)
      } catch (e) {
        log.error('config.write_failed', { file, error: describeError(e) })
        if (ref) await sweep({ ...old, cleanup: [...old.cleanup, ref] })
        throw e
      }
      await sweep(next)
      if (current && !inUse(current)) memory.delete(current)
      current = ref ?? `mem-${randomBytes(8).toString('hex')}`
      if (ref === null) memory.set(current, secret)
      return { ref: current, memoryOnly: ref === null }
    }),

    async secretOf(ref) {
      if (ref.startsWith('mem-')) return memory.get(ref) ?? null
      try {
        return (await secrets.get(ref)) ?? null
      } catch (e) {
        log.error('secret.read_failed', { ref, error: describeError(e) })
        return null
      }
    },

    release: (ref) => alone(async () => {
      if (ref === current) return
      memory.delete(ref)
      const old = await read()
      if (!old.held.includes(ref)) return
      await sweep({ ...old, held: old.held.filter((r) => r !== ref), cleanup: [...old.cleanup, ref] })
    }),

    clear: () => alone(async () => {
      memory.clear()
      current = null
      const old = await read()
      const next: Stored = { ...NOTHING, cleanup: [...old.cleanup, ...old.held, ...(old.secretRef ? [old.secretRef] : [])] }
      try {
        await write(next)
      } catch (e) {
        // 文件写不了也要把密钥删掉：用户要的就是立即删除。
        log.error('config.write_failed', { file, error: describeError(e) })
      }
      return { secretLeft: (await sweep(next)).length > 0 }
    })
  }
}

/** 粘贴时常带进来的空白和看不见的字符。 */
const tidy = (s: string) => s.replace(/[\u200b-\u200f\u2060\ufeff]/g, '').trim()

export function normalizeInput(raw: ConnInput): { ok: true; conn: SavedConn; secretKey: string } | { ok: false; fail: Fail } {
  const bucket = tidy(raw.bucket).replace(/^\/+|\/+$/g, '')
  const text = tidy(raw.endpoint)
  const url = /^https?:\/\/[^/]/i.test(text) && URL.canParse(text) ? new URL(text) : null
  const extra = url?.pathname.replace(/^\/+|\/+$/g, '')
  if (!url || url.username || url.password || url.search || (extra && extra !== bucket)) return { ok: false, fail: { kind: 'address' } }
  return {
    ok: true,
    conn: {
      endpoint: url.origin, bucket, accessKey: tidy(raw.accessKey), region: tidy(raw.region),
      name: tidy(raw.name) || bucket, startFolder: tidy(raw.startFolder).replace(/^\/+|\/+$/g, '')
    },
    secretKey: tidy(raw.secretKey)
  }
}
