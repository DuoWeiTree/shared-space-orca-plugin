// AI 发起的上传和下载：交给现有的传输引擎，这里只管核对、等一小会儿、把进度说清楚。
import fs from 'node:fs'
import path from 'node:path'
import { T } from '../../i18n/index.ts'
import { failText, transferFailText } from '../../panel/copy.ts'
import { count, formatSize } from '../../panel/format.ts'
import { ROOT, type TransferStatus } from '../../protocol.ts'
import { toFail, type Active, type Connection } from '../connection.ts'
import { describeError, errorCode, type Log } from '../log.ts'
import { objects } from '../s3/objects.ts'
import type { Current, Engine } from '../transfer/engine.ts'
import { tidyName } from '../transfer/plan.ts'
import { insidePath, localPath, storePath } from './paths.ts'
import type { Answer } from './server.ts'

/** AI 工具的单条命令有时限，等这么久还没传完就先把编号交出去。 */
const WAIT = 20_000
const LOOK_EVERY = 100
/** 同时替这么多条命令等着；再多的不等，直接给编号。 */
const WAITERS = 8
const LISTED = 20
const NAMES = 10

export type Deps = {
  connection: Connection
  engine: Engine
  log: Log
  platform: string
  /** 正在改名或删除的地方，不往里传，也不从里面下载。 */
  busy: (at: { endpoint: string; bucket: string }, key: string, around?: boolean) => boolean
  downloads: () => Promise<string>
  wait?: number
}

const no = (text: string): Answer => ({ is: 'failed', text })
const some = (names: string[]) => names.slice(0, NAMES).map((n) => `  ${n}`).join('\n') + (names.length > NAMES ? `\n  ${T.agent.moreNames(names.length)}` : '')

export function notReady(connection: Connection): Answer {
  const { phase, fail, conn } = connection.state()
  if (fail) return no(T.agent.offline(failText(fail, conn?.bucket ?? '').short))
  return no(phase === 'connecting' ? T.agent.connecting : T.agent.setup)
}

/** 收 --to 和其余的；认不出的选项返回 null。 */
function parse(args: string[]): { to: string | null; rest: string[] } | null {
  let to: string | null = null
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--to' || a.startsWith('--to=')) {
      const value = a === '--to' ? args[++i] : a.slice(5)
      if (to !== null || value === undefined) return null
      to = value
    } else if (a.startsWith('--')) return null
    else rest.push(a)
  }
  return { to, rest }
}

export function createTransfers(d: Deps) {
  const { connection, engine, log } = d
  let waiters = 0
  const currentOf = (a: Active): Current => ({ ref: a.ref, conn: a.conn })
  const shown = (key: string) => {
    const base = connection.active()?.base ?? ''
    return (key.startsWith(base) ? key.slice(base.length) : key).replace(/\/$/, '')
  }

  /** 这个传输现在怎么样。 */
  const report = (id: string): Answer => {
    const t = T.agent
    const x = engine.detail(id)
    if (!x) {
      const end = engine.ended(id)
      if (end?.how === 'taken') return no(t.taken(some(end.names)))
      if (end?.how === 'done') return { is: 'done', text: t.cleared }
      return no(end ? t.cancelled : t.unknownId)
    }
    const { view: v, local } = x
    const up = v.dir === 'up'
    const skipped = v.links > 0 ? `\n${t.skipped(count(v.links))}` : ''
    const where = up ? t.inSpace(shown(v.remote) || t.top) : local ?? ''
    if (v.status === 'done') return { is: 'done', text: `${(up ? t.uploaded : t.downloaded)(count(v.filesDone), formatSize(v.total))}\n${t.at(where)}${skipped}` }
    const dirOf = v.dir
    if (v.status === 'failed') {
      const each = v.failed.map((f) => `  ${f.name}${T.colon}${transferFailText(f.fail, x.bucket, dirOf)}`).join('\n')
      const why = v.fail ? transferFailText(v.fail, x.bucket, dirOf) : t.someFailed[dirOf](count(v.filesFailed), count(v.filesDone))
      return no(`${t.notDone[dirOf](why)}${each ? `\n${each}` : ''}\n${t.canRetry(id)}`)
    }
    if (v.status === 'ask') return no(`${t.asking(some(x.asking))}\n${t.id(id)}`)
    if (v.status === 'need-key') return no(`${t.needKey}\n${t.id(id)}`)
    const now: Partial<Record<TransferStatus, string>> = { offline: t.now.offline, checking: t.now.checking, waiting: t.now.waiting, reading: t.now.reading }
    const percent = v.total > 0 ? t.percent(Math.min(99, Math.floor((v.bytes / v.total) * 100))) : ''
    return { is: 'running', text: `${t.going[dirOf](now[v.status] ?? t.now[dirOf])}${t.progress(percent, formatSize(v.bytes), formatSize(v.total), count(v.filesDone), count(v.files))}\n${t.look(id)}` }
  }
  const waitFor = async (id: string, signal: AbortSignal): Promise<Answer> => {
    let now = report(id)
    if (waiters >= WAITERS) {
      log.info('agent.wait_skipped', { task: id, waiters })
      return now
    }
    waiters++
    try {
      for (const until = Date.now() + (d.wait ?? WAIT); now.is === 'running' && Date.now() < until && !signal.aborted; now = report(id)) await new Promise((r) => setTimeout(r, LOOK_EVERY))
      return now
    } finally {
      waiters--
    }
  }
  /** 面板复制来的路径也收；读存储出错时说清原因。 */
  const inside = async (cmd: string, raw: string, tidy: string, active: Active) => {
    try {
      return await insidePath(raw, tidy, active)
    } catch (e) {
      log.error('agent.command_failed', { cmd, path: tidy, code: errorCode(e), error: describeError(e) })
      connection.report(e, active.rev)
      return { ok: false as const, why: failText(toFail(e), active.conn.bucket).short }
    }
  }
  const start = async (make: () => string, about: Record<string, unknown>, signal: AbortSignal): Promise<Answer> => {
    let id: string
    try {
      id = make()
    } catch (e) {
      log.error('agent.start_failed', { ...about, error: describeError(e) })
      return no(errorCode(e) === 'SS_LOCKED' ? T.agent.justStarted : T.agent.cantStart)
    }
    log.info('agent.started', { ...about, task: id })
    return waitFor(id, signal)
  }

  return {
    async upload(args: string[], signal: AbortSignal): Promise<Answer | null> {
      const p = parse(args)
      if (!p || p.to === null || p.rest.length === 0) return null
      const tidy = storePath(p.to)
      if (tidy === null) return no(T.agent.badPath(p.to))
      const sources: { path: string; folder: boolean }[] = []
      const problems: string[] = []
      for (const raw of p.rest) {
        const at = localPath(raw, d.platform)
        if (!at.ok) { problems.push(at.why); continue }
        try {
          const st = await fs.promises.stat(at.path)
          if (path.basename(at.path) === '') problems.push(T.agent.wholeDisk(raw))
          else if (!st.isDirectory() && !st.isFile()) problems.push(T.agent.oddFile(raw))
          else sources.push({ path: at.path, folder: st.isDirectory() })
        } catch (e) {
          log.warn('agent.source_unreadable', { path: at.path, error: describeError(e) })
          problems.push(errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR' ? T.agent.noFile(raw) : T.agent.unreadable(errorCode(e) ?? '?', raw))
        }
      }
      const names = sources.map((s) => tidyName(path.basename(s.path), d.platform))
      const twice = names.filter((n, i) => names.indexOf(n) !== i)
      if (twice.length > 0) problems.push(T.agent.twice([...new Set(twice)].join(T.comma)))
      if (problems.length > 0) return no(T.agent.notStarted(`\n${some(problems)}`))

      const active = connection.active()
      if (!active) return notReady(connection)
      const target = await inside('upload', p.to, tidy, active)
      if (!target.ok) return no(T.agent.notStarted(target.why))
      const folder = target.path
      const current = currentOf(active)
      const to = active.base + (folder && `${folder}/`)
      const keys = names.map((n) => to + n)
      if ([to, ...keys, ...keys.map((k) => `${k}/`)].some((k) => d.busy(active.conn, k))) return no(T.agent.notStarted(T.agent.busyHere))
      const other = engine.writing({ current, keys })
      if (other) return no(T.agent.notStarted(T.agent.sameUp(other)))
      return start(() => engine.addNewUpload({ current, to, label: folder.split('/').at(-1) || ROOT, sources }), { cmd: 'upload', to, sources: sources.length }, signal)
    },

    async download(args: string[], signal: AbortSignal): Promise<Answer | null> {
      const p = parse(args)
      if (!p || p.rest.length !== 1) return null
      const whole = T.agent.whole
      const tidy = storePath(p.rest[0]!)
      if (tidy === null) return no(T.agent.badPath(p.rest[0]!))
      if (tidy === '') return no(whole)
      let into: string
      try {
        if (p.to === null) {
          into = await d.downloads()
          await fs.promises.mkdir(into, { recursive: true })
        } else {
          const at = localPath(p.to, d.platform)
          if (!at.ok) return no(T.agent.notStarted(at.why))
          into = at.path
        }
        if (!(await fs.promises.stat(into)).isDirectory()) return no(T.agent.notStarted(T.agent.notFolder(into)))
      } catch (e) {
        log.warn('agent.folder_unusable', { to: p.to, error: describeError(e) })
        return no(T.agent.notStarted(errorCode(e) === 'ENOENT' ? T.agent.noFolder(p.to ?? '') : T.agent.badFolder(errorCode(e) ?? '?')))
      }

      const active = connection.active()
      if (!active) return notReady(connection)
      const source = await inside('download', p.rest[0]!, tidy, active)
      if (!source.ok) return no(T.agent.notStarted(source.why))
      const from = source.path
      if (from === '') return no(whole)
      const o = objects(active.s3)
      const key = active.base + from
      const wantsFolder = p.rest[0]!.endsWith('/')
      let folder: boolean
      try {
        if (!wantsFolder && (await o.stat(key, signal))) folder = false
        else if (await o.any(`${key}/`)) folder = true
        else return no(T.agent.notFound(from))
      } catch (e) {
        log.error('agent.command_failed', { cmd: 'download', key, code: errorCode(e), error: describeError(e) })
        connection.report(e, active.rev)
        return no(T.agent.notStarted(failText(toFail(e), active.conn.bucket).short))
      }
      if (d.busy(active.conn, folder ? `${key}/` : key, true)) return no(T.agent.notStarted(T.agent.busyIt))
      const name = from.split('/').at(-1)!
      const other = engine.writing({ into, name })
      if (other) return no(T.agent.notStarted(T.agent.sameDown(other)))
      return start(() => engine.addNewDownload({ current: currentOf(active), remote: folder ? `${key}/` : key, name, folder, into }), { cmd: 'download', key, into, folder }, signal)
    },

    async status(args: string[], signal: AbortSignal): Promise<Answer | null> {
      if (args.length > 1 || args[0]?.startsWith('-')) return null
      if (args.length === 1) return waitFor(args[0]!, signal)
      const { tasks } = engine.state()
      const lines = tasks.slice(-LISTED).reverse().map((t) => {
        const r = report(t.id)
        return `${t.id}\t${T.agent[t.dir]}\t${t.name.replace(/[\u0000-\u001f\u007f]/g, ' ')}\t${T.agent.is[r.is]}\t${formatSize(t.bytes)} / ${formatSize(t.total)}`
      })
      if (tasks.length > LISTED) lines.push(T.agent.listCut(LISTED, tasks.length))
      return { is: 'done', text: lines.join('\n') || T.agent.none }
    }
  }
}
