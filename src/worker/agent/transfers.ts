// AI 发起的上传和下载：交给现有的传输引擎，这里只管核对、等一小会儿、把进度说清楚。
import fs from 'node:fs'
import path from 'node:path'
import { failText, transferFailText } from '../../panel/copy.ts'
import { count, formatSize } from '../../panel/format.ts'
import type { TransferStatus } from '../../protocol.ts'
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
const some = (names: string[]) => names.slice(0, NAMES).map((n) => `  ${n}`).join('\n') + (names.length > NAMES ? `\n  …… 一共 ${names.length} 个` : '')

export function notReady(connection: Connection): Answer {
  const { phase, fail, conn } = connection.state()
  if (fail) return no(`共享空间连不上：${failText(fail, conn?.bucket ?? '').short}`)
  return no(phase === 'connecting' ? '共享空间正在连接，过几秒再试' : '共享空间还没有连接。请用户在 Orca 的「共享空间」面板里填好连接')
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
    const x = engine.detail(id)
    if (!x) {
      const end = engine.ended(id)
      if (end?.how === 'taken') return no(`没有开始，因为已经有同名的：\n${some(end.names)}\n不会覆盖。换个名字或位置，或请用户在面板里处理`)
      if (end?.how === 'done') return { is: 'done', text: '已经传完，记录已从面板里清掉' }
      return no(end ? '这个传输已经取消了。可能是用户在面板里点了取消' : '没有这个编号的传输。可能已经取消或清掉了')
    }
    const { view: v, local } = x
    const up = v.dir === 'up'
    const verb = up ? '上传' : '下载'
    const skipped = v.links > 0 ? `\n有 ${count(v.links)} 个链接或特殊文件没有传` : ''
    const where = up ? `共享空间的「${shown(v.remote) || '最外层'}」` : local ?? ''
    if (v.status === 'done') return { is: 'done', text: `已${verb} ${count(v.filesDone)} 项，共 ${formatSize(v.total)}\n位置：${where}${skipped}` }
    const dirOf = v.dir
    if (v.status === 'failed') {
      const each = v.failed.map((f) => `  ${f.name}：${transferFailText(f.fail, x.bucket, dirOf)}`).join('\n')
      const why = v.fail ? transferFailText(v.fail, x.bucket, dirOf) : `${count(v.filesFailed)} 个文件没有${verb}成，${count(v.filesDone)} 个成了`
      return no(`没有${verb}完：${why}${each ? `\n${each}` : ''}\n编号 ${id}。用户可以在面板里点重试`)
    }
    if (v.status === 'ask') return no(`停住了：开始以后，别人放了同名的文件。没有覆盖，请用户在面板里选怎么处理：\n${some(x.asking)}\n编号 ${id}`)
    if (v.status === 'need-key') return no(`停住了：要用户在面板里重新填写私有密钥，填好会自动接着传\n编号 ${id}`)
    const now: Partial<Record<TransferStatus, string>> = { offline: '连不上存储，恢复后自动接着传', checking: '正在清点', waiting: '在排队', reading: '面板正在读取' }
    const percent = v.total > 0 ? `${Math.min(99, Math.floor((v.bytes / v.total) * 100))}%，` : ''
    return { is: 'running', text: `还没${verb}完：${now[v.status] ?? `正在${verb}`}。${percent}${formatSize(v.bytes)} / ${formatSize(v.total)}，文件 ${count(v.filesDone)} / ${count(v.files)}\n编号 ${id}，用 status ${id} 接着看` }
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
      return no(errorCode(e) === 'SS_LOCKED' ? '插件刚启动，还没准备好，过几秒再试。这次没有开始' : '没能开始，详情在日志里')
    }
    log.info('agent.started', { ...about, task: id })
    return waitFor(id, signal)
  }

  return {
    async upload(args: string[], signal: AbortSignal): Promise<Answer | null> {
      const p = parse(args)
      if (!p || p.to === null || p.rest.length === 0) return null
      const tidy = storePath(p.to)
      if (tidy === null) return no(`共享空间里不能用这个路径：${p.to}`)
      const sources: { path: string; folder: boolean }[] = []
      const problems: string[] = []
      for (const raw of p.rest) {
        const at = localPath(raw, d.platform)
        if (!at.ok) { problems.push(at.why); continue }
        try {
          const st = await fs.promises.stat(at.path)
          if (path.basename(at.path) === '') problems.push(`不能上传整个磁盘：${raw}`)
          else if (!st.isDirectory() && !st.isFile()) problems.push(`不是普通的文件或文件夹：${raw}`)
          else sources.push({ path: at.path, folder: st.isDirectory() })
        } catch (e) {
          log.warn('agent.source_unreadable', { path: at.path, error: describeError(e) })
          problems.push(`${errorCode(e) === 'ENOENT' || errorCode(e) === 'ENOTDIR' ? '电脑上没有这个文件' : `读不了（${errorCode(e)}）`}：${raw}`)
        }
      }
      const names = sources.map((s) => tidyName(path.basename(s.path), d.platform))
      const twice = names.filter((n, i) => names.indexOf(n) !== i)
      if (twice.length > 0) problems.push(`要传的东西里有重名的，分到不同的文件夹再传：${[...new Set(twice)].join('、')}`)
      if (problems.length > 0) return no(`没有开始：\n${some(problems)}`)

      const active = connection.active()
      if (!active) return notReady(connection)
      const target = await inside('upload', p.to, tidy, active)
      if (!target.ok) return no(`没有开始：${target.why}`)
      const folder = target.path
      const current = currentOf(active)
      const to = active.base + (folder && `${folder}/`)
      const keys = names.map((n) => to + n)
      if ([to, ...keys, ...keys.map((k) => `${k}/`)].some((k) => d.busy(active.conn, k))) return no('没有开始：这里正在改名或删除，等它做完再试')
      const other = engine.writing({ current, keys })
      if (other) return no(`没有开始：同名的正在上传，编号 ${other}。用 status ${other} 看进度`)
      return start(() => engine.addNewUpload({ current, to, label: folder.split('/').at(-1) || '全部文件', sources }), { cmd: 'upload', to, sources: sources.length }, signal)
    },

    async download(args: string[], signal: AbortSignal): Promise<Answer | null> {
      const p = parse(args)
      if (!p || p.rest.length !== 1) return null
      const whole = '不能一次下载整个共享空间，请指明文件或文件夹'
      const tidy = storePath(p.rest[0]!)
      if (tidy === null) return no(`共享空间里不能用这个路径：${p.rest[0]}`)
      if (tidy === '') return no(whole)
      let into: string
      try {
        if (p.to === null) {
          into = await d.downloads()
          await fs.promises.mkdir(into, { recursive: true })
        } else {
          const at = localPath(p.to, d.platform)
          if (!at.ok) return no(`没有开始：${at.why}`)
          into = at.path
        }
        if (!(await fs.promises.stat(into)).isDirectory()) return no(`没有开始：这不是文件夹：${into}`)
      } catch (e) {
        log.warn('agent.folder_unusable', { to: p.to, error: describeError(e) })
        return no(errorCode(e) === 'ENOENT' ? `没有开始：电脑上没有这个文件夹：${p.to}` : `没有开始：存放的文件夹用不了（${errorCode(e)}）`)
      }

      const active = connection.active()
      if (!active) return notReady(connection)
      const source = await inside('download', p.rest[0]!, tidy, active)
      if (!source.ok) return no(`没有开始：${source.why}`)
      const from = source.path
      if (from === '') return no(whole)
      const o = objects(active.s3)
      const key = active.base + from
      const wantsFolder = p.rest[0]!.endsWith('/')
      let folder: boolean
      try {
        if (!wantsFolder && (await o.stat(key, signal))) folder = false
        else if (await o.any(`${key}/`)) folder = true
        else return no(`共享空间里没有这个文件或文件夹：${from}`)
      } catch (e) {
        log.error('agent.command_failed', { cmd: 'download', key, code: errorCode(e), error: describeError(e) })
        connection.report(e, active.rev)
        return no(`没有开始：${failText(toFail(e), active.conn.bucket).short}`)
      }
      if (d.busy(active.conn, folder ? `${key}/` : key, true)) return no('没有开始：它正在改名或删除，等做完再试')
      const name = from.split('/').at(-1)!
      const other = engine.writing({ into, name })
      if (other) return no(`没有开始：同名的正在往这里下载，编号 ${other}。用 status ${other} 看进度`)
      return start(() => engine.addNewDownload({ current: currentOf(active), remote: folder ? `${key}/` : key, name, folder, into }), { cmd: 'download', key, into, folder }, signal)
    },

    async status(args: string[], signal: AbortSignal): Promise<Answer | null> {
      if (args.length > 1 || args[0]?.startsWith('-')) return null
      if (args.length === 1) return waitFor(args[0]!, signal)
      const { tasks } = engine.state()
      const lines = tasks.slice(-LISTED).reverse().map((t) => {
        const r = report(t.id)
        return `${t.id}\t${t.dir === 'up' ? '上传' : '下载'}\t${t.name.replace(/[\u0000-\u001f\u007f]/g, ' ')}\t${{ done: '完成', running: '还在传', failed: '没完成' }[r.is]}\t${formatSize(t.bytes)} / ${formatSize(t.total)}`
      })
      if (tasks.length > LISTED) lines.push(`（只列了最近 ${LISTED} 个，一共 ${tasks.length} 个）`)
      return { is: 'done', text: lines.join('\n') || '现在没有传输' }
    }
  }
}
