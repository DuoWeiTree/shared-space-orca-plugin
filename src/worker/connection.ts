// 连接的状态：检查、切换、断网重连、断开。新设置检查通过、也存好了，才会换掉原来的。
import type { ConnInput, ConnState, Fail, FailKind, SaveAnswer, SavedConn } from '../protocol.ts'
import { normalizeInput, type Config } from './config.ts'
import { describeError, type Log } from './log.ts'
import { S3Error, type S3 } from './s3/client.ts'

/** 会自己好起来的失败，值得自动重连；其他的要人处理。 */
const TRANSIENT: ReadonlySet<FailKind> = new Set(['dns', 'refused', 'timeout', 'network', 'proxy', 'server'])
/** 列某个文件夹时遇到这些，说明整个连接都不能用了。 */
const FATAL: ReadonlySet<FailKind> = new Set(['auth', 'bucket', 'clock', 'tls', 'scheme', 'not-s3'])

export type Active = { /** 密钥的编号 */ ref: string; conn: SavedConn; s3: S3; rev: number; /** 起始文件夹，以 / 结尾；没有就是空。 */ base: string }
export type Connection = {
  start(): Promise<void>
  save(input: ConnInput): Promise<SaveAnswer>
  retry(): Promise<ConnState>
  disconnect(): Promise<{ state: ConnState; secretLeft: boolean }>
  active(): Active | null
  /** 平时使用中遇到的失败交过来，由这里决定要不要转成重连。 */
  report(error: unknown, rev: number): void
  state(): ConnState
  stop(): void
}

export const baseOf = (conn: SavedConn) => (conn.startFolder ? conn.startFolder + '/' : '')
export const toFail = (e: unknown): Fail => (e instanceof S3Error ? { kind: e.kind === 'exists' || e.kind === 'gone' || e.kind === 'changed' || e.kind === 'odd-name' ? 'unknown' : e.kind, code: e.code } : { kind: 'unknown' })

export function createConnection(deps: {
  config: Config
  makeS3: (conn: SavedConn, secret: string) => S3
  log: Log
  onChange: (state: ConnState) => void
  retryDelays?: number[]
  heartbeat?: number
}): Connection {
  const { config, makeS3, log } = deps
  const delays = deps.retryDelays ?? [2_000, 4_000, 8_000, 16_000, 30_000, 60_000]
  const heartbeat = deps.heartbeat ?? 60_000

  let state: ConnState = { rev: 0, phase: 'connecting', conn: null, fail: null, attempt: 0, secretInMemoryOnly: false }
  let active: (Active & { secret: string }) | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  /** 每次探测一个编号；编号对不上的结果作废。 */
  let probeId = 0
  /** 每次点「检查」一个编号；只认最后一次。 */
  let saveId = 0
  let commit: Promise<unknown> = Promise.resolve()

  const update = (next: Partial<ConnState>) => {
    const before = state
    state = { ...state, ...next }
    if (before.phase !== state.phase || before.rev !== state.rev) {
      log.info('conn.state', { from: before.phase, to: state.phase, rev: state.rev, fail: state.fail?.kind, code: state.fail?.code })
    }
    deps.onChange(state)
  }
  const later = (ms: number, run: () => void) => {
    clearTimeout(timer)
    timer = setTimeout(run, ms)
  }
  const check = (s3: S3, conn: SavedConn, quick: boolean) => s3.listPage({ prefix: baseOf(conn), max: 1, quick })

  const settle = (error: unknown | null) => {
    if (error === null) {
      update({ phase: 'connected', fail: null, attempt: 0 })
      later(heartbeat, () => void probe(false))
      return
    }
    const fail = toFail(error)
    if (!TRANSIENT.has(fail.kind)) {
      clearTimeout(timer)
      update({ phase: 'failed', fail, attempt: 0 })
      return
    }
    const attempt = state.phase === 'reconnecting' ? state.attempt + 1 : 1
    const wait = delays[Math.min(attempt, delays.length) - 1]!
    log.warn('conn.retry_scheduled', { attempt, waitMs: wait, fail: fail.kind, code: fail.code })
    update({ phase: 'reconnecting', fail, attempt })
    later(wait, () => void probe(true))
  }
  const probe = async (quick: boolean) => {
    if (!active) return
    clearTimeout(timer)
    const id = ++probeId
    const { s3, conn } = active
    const error = await check(s3, conn, quick).then(() => null, (e: unknown) => e ?? new Error('unknown'))
    if (id === probeId) settle(error)
  }
  const activate = (conn: SavedConn, secret: string, ref: string, s3: S3) => {
    probeId++
    active?.s3.close()
    active = { ref, conn, secret, s3, base: baseOf(conn), rev: state.rev + 1 }
  }
  /** 存设置和断开一个一个来，不能交错。 */
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const result = commit.then(run)
    commit = result.catch(() => undefined)
    return result
  }

  return {
    async start() {
      const { conn, secret, ref, memoryOnly } = await config.load()
      if (!conn) return update({ phase: 'setup' })
      if (secret === null || ref === null) return update({ phase: 'failed', conn, fail: { kind: 'no-secret' }, secretInMemoryOnly: memoryOnly })
      log.hide(secret)
      activate(conn, secret, ref, makeS3(conn, secret))
      update({ rev: active!.rev, phase: 'connecting', conn })
      await probe(true)
    },

    async save(input) {
      const id = ++saveId
      const no = (fail: Fail): SaveAnswer => ({ ok: false, state, fail, superseded: id !== saveId })
      const clean = normalizeInput(input)
      if (!clean.ok) return no(clean.fail)
      const secret = clean.secretKey || active?.secret
      if (!secret) return no({ kind: 'no-secret' })
      log.hide(secret)
      const { conn } = clean
      const s3 = makeS3(conn, secret)
      let empty: boolean
      try {
        const first = await check(s3, conn, true)
        empty = conn.startFolder !== '' && first.folders.length + first.files.length === 0
      } catch (e) {
        s3.close()
        log.warn('conn.check_failed', { endpoint: conn.endpoint, bucket: conn.bucket, fail: toFail(e) })
        return no(toFail(e))
      }
      return exclusive(async () => {
        if (id !== saveId) {
          s3.close()
          return no({ kind: 'unknown' })
        }
        let saved: { ref: string; memoryOnly: boolean }
        try {
          saved = await config.replace(conn, secret)
        } catch (e) {
          s3.close()
          log.error('conn.not_saved', { error: describeError(e) })
          return no({ kind: 'local', code: describeError(e).code })
        }
        activate(conn, secret, saved.ref, s3)
        update({ rev: active!.rev, conn, phase: 'connected', fail: null, attempt: 0, secretInMemoryOnly: saved.memoryOnly })
        later(heartbeat, () => void probe(false))
        return { ok: true, state, startFolderEmpty: empty }
      })
    },

    async retry() {
      if (active) await probe(true)
      return state
    },

    disconnect() {
      saveId++
      return exclusive(async () => {
        probeId++
        clearTimeout(timer)
        active?.s3.close()
        active = null
        const { secretLeft } = await config.clear()
        update({ rev: state.rev + 1, phase: 'setup', conn: null, fail: null, attempt: 0, secretInMemoryOnly: false })
        return { state, secretLeft }
      })
    },

    active: () => active,

    report(error, rev) {
      if (!active || rev !== active.rev) return
      const { kind } = toFail(error)
      if (!TRANSIENT.has(kind) && !FATAL.has(kind)) return
      if (state.phase === 'reconnecting') return // 已经在重连，按原来的节奏走
      probeId++
      settle(error)
    },

    state: () => state,
    stop() {
      probeId++
      saveId++
      clearTimeout(timer)
      active?.s3.close()
      active = null
    }
  }
}
