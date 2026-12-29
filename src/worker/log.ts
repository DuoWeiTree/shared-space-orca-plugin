// 日志：一行一条 JSON，同时写进 ~/.shared-space-orca/logs 和 Orca 自己的插件日志。
import fs from 'node:fs'
import path from 'node:path'

const KEEP_DAYS = 14

export type ErrorInfo = {
  name: string
  message: string
  code?: string
  address?: string
  cause?: ErrorInfo
  errors?: ErrorInfo[]
}

type Loose = { name?: unknown; message?: unknown; code?: unknown; address?: unknown; port?: unknown; cause?: unknown; errors?: unknown }

/** 把错误连同它的 cause 一起摊开。只看 message 会丢掉真正的原因。 */
export function describeError(e: unknown, depth = 0): ErrorInfo {
  if (typeof e !== 'object' || e === null) return { name: typeof e, message: String(e) }
  const x = e as Loose
  const info: ErrorInfo = { name: String(x.name ?? 'Error'), message: String(x.message ?? '').slice(0, 500) }
  if (x.code !== undefined) info.code = String(x.code)
  if (x.address !== undefined) info.address = x.port === undefined ? String(x.address) : `${x.address}:${x.port}`
  if (depth < 4) {
    if (x.cause !== undefined && x.cause !== null) info.cause = describeError(x.cause, depth + 1)
    if (Array.isArray(x.errors)) info.errors = x.errors.slice(0, 5).map((i) => describeError(i, depth + 1))
  }
  return info
}

/** 最靠外的一个错误码；外层没有就往 cause 和 errors 里找。 */
export function errorCode(e: unknown): string | undefined {
  const find = (i: ErrorInfo): string | undefined =>
    i.code ?? (i.cause && find(i.cause)) ?? i.errors?.map(find).find((c) => c !== undefined)
  return find(describeError(e))
}

export type Log = {
  info(ev: string, data?: Record<string, unknown>): void
  warn(ev: string, data?: Record<string, unknown>): void
  error(ev: string, data?: Record<string, unknown>): void
  /** 登记一个机密；之后任何一条日志里出现它都会被抹掉。 */
  hide(value: string): void
}

const two = (n: number) => String(n).padStart(2, '0')
const dayName = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`

export function createLog(options: { dir: string; echo: (line: string) => void; now?: () => Date }): Log {
  const { dir, echo } = options
  const now = options.now ?? (() => new Date())
  const hidden = new Set<string>()
  let day = ''
  let broken = false

  const dropOld = (today: Date) => {
    const limit = dayName(new Date(today.getFullYear(), today.getMonth(), today.getDate() - KEEP_DAYS))
    for (const f of fs.readdirSync(dir)) {
      if (/^\d{4}-\d\d-\d\d\.log$/.test(f) && f.slice(0, 10) < limit) fs.rmSync(path.join(dir, f), { force: true })
    }
  }
  const clean = (line: string) => {
    let out = line
    for (const v of hidden) {
      for (const form of new Set([JSON.stringify(v).slice(1, -1), encodeURIComponent(v), v])) out = out.replaceAll(form, '[已隐藏]')
    }
    return out
  }
  const write = (level: string, ev: string, data: Record<string, unknown> = {}) => {
    const at = now()
    const line = clean(JSON.stringify({ t: at.toISOString(), level, ev, ...data }))
    echo(line)
    try {
      const today = dayName(at)
      if (today !== day) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
        dropOld(at)
        day = today
      }
      fs.appendFileSync(path.join(dir, `${today}.log`), line + '\n', { mode: 0o600 })
      broken = false
    } catch (e) {
      day = ''
      if (!broken) echo(JSON.stringify({ t: at.toISOString(), level: 'warn', ev: 'log.file_unwritable', dir, error: describeError(e) }))
      broken = true
    }
  }
  return {
    info: (ev, data) => write('info', ev, data),
    warn: (ev, data) => write('warn', ev, data),
    error: (ev, data) => write('error', ev, data),
    hide: (value) => { if (value.length >= 4) hidden.add(value) }
  }
}
