// 传输任务的总管：排队、最多同时传 3 个、等网络、取消、重试，并把清单推给面板。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT, type Conflict, type TransferFail, type TransferFailKind, type TransferKind, type TransferState, type TransferStatus, type TransferView } from '../../protocol.ts'
import { describeError, errorCode, type Log } from '../log.ts'
import type { S3 } from '../s3/client.ts'
import { objects, type Objects } from '../s3/objects.ts'
import { hidePaths } from '../system/run.ts'
import { downloadFile, halfOf } from './download.ts'
import { openJournal } from './journal.ts'
import { holdLock } from './lock.ts'
import { findConflicts, findTaken, placeFor, planDownload, planUpload, tidyName } from './plan.ts'
import { Ask, failOf, isAborted, writing, type Step } from './step.ts'
import type { Task, TaskConn, TaskFile } from './types.ts'
import { dropParts, uploadFile } from './upload.ts'

const SLOTS = 3
const LOOSE_LIMIT = 30
const SERVER_ROUNDS = 6
const KEEP_DONE = 50
const KEEP_MS = 7 * 24 * 3600_000
const SHOWN = 200
const KEEP_ENDS = 200
const DELAYS = [2_000, 4_000, 8_000, 16_000, 30_000, 60_000]

/** 会自己好起来，等一等再接着传。 */
const TRANSIENT: ReadonlySet<TransferFailKind> = new Set(['dns', 'refused', 'timeout', 'network', 'proxy', 'server'])
/** 换哪个文件都一样会失败，整个任务停下。 */
const WHOLE: ReadonlySet<TransferFailKind> = new Set(['auth', 'bucket', 'clock', 'tls', 'scheme', 'not-s3', 'no-space', 'no-write'])

type Link = { ref: string; s3: S3; o: Objects; tries: number; serverRounds: number; downUntil: number }
type Job = {
  task: Task
  stop: AbortController
  /** 正在传的文件，和各自传了多少。 */
  running: Map<number, number>
  /** 正在清点或清理。 */
  busy: boolean
  /** 从哪个序号开始找下一个要传的。 */
  cursor: number
  needKey: boolean
  /** 在做的事都停下以后要叫醒谁。 */
  idle: (() => void)[]
}
export type Source = { path: string; rel: string }
export type Current = { ref: string; conn: Omit<TaskConn, 'ref'> }

/** 已经不在清单里的任务是怎么结束的。taken：因为有同名的，没有开始。 */
export type End = { how: 'done' | 'cancelled' } | { how: 'taken'; names: string[] }
export type Detail = { view: TransferView; /** 下载：存到了哪里，或准备存到哪里。 */ local: string | null; /** 停下来等人选的重名文件，最多 5 个。 */ asking: string[]; endpoint: string; bucket: string }

export type Engine = {
  /** 全是新东西才传：目标有同名的就整个不开始，不问人。合成一个任务，返回编号。 */
  addNewUpload(o: { current: Current; to: string; label: string; sources: { path: string; folder: boolean }[] }): string
  /** 存到指定的文件夹；那里有同名的就不开始。 */
  addNewDownload(o: { current: Current; remote: string; name: string; folder: boolean; into: string }): string
  detail(id: string): Detail | null
  ended(id: string): End | null
  /** 正在传的里面，哪个会写到这些位置。 */
  writing(o: { current: Current; keys: string[] } | { into: string; name: string }): string | null
  addUpload(o: { current: Current; to: string; label: string; paths: string[] }): Promise<number>
  addDownload(o: { current: Current; base: string; items: { name: string; folder: boolean }[] }): void
  /** 面板要交内容过来：先占个位置，交完了叫 received，没交完叫 unread。 */
  addReading(o: { current: Current; to: string; label: string; name: string; kind: TransferKind; inbox: string; total: number }): string
  reading(id: string, bytes: number): void
  received(id: string, sources: Source[]): void
  unread(id: string): void
  isReading(id: string): boolean
  /** 任务还要用的暂存文件夹。 */
  inboxes(): Set<string>
  cancel(id: string | null): void
  /** 断开连接前：全部取消并清干净，最多等这么久。 */
  drop(waitMs: number): Promise<void>
  retry(id: string): boolean
  clear(id: string | null): void
  resolve(o: { task: string; file: number; action: 'replace' | 'both' | 'skip'; all: boolean }): void
  /** 连接换过了，或刚恢复：等着的任务马上再试。 */
  nudge(): void
  pending(ref: string): boolean
  /** 没传完的里面，有几个要用到这个文件或文件夹。 */
  using(at: { endpoint: string; bucket: string }, target: { key: string; folder: boolean }): number
  state(): Omit<TransferState, 'picking'>
  stop(): void
}

export function createEngine(deps: {
  dir: string
  log: Log
  platform?: string
  downloads: () => Promise<string>
  secretOf: (ref: string) => Promise<string | null>
  connect: (conn: TaskConn, secret: string) => S3
  current: () => Current | null
  /** 这把密钥没有任务在用了。 */
  onIdleKey: (ref: string) => void
  /** 上次留下的任务读进来了。 */
  onLoaded?: () => void
  onChange: (state: Omit<TransferState, 'picking'>) => void
  delays?: number[]
  every?: number
}): Engine {
  const { dir, log } = deps
  const platform = deps.platform ?? process.platform
  const delays = deps.delays ?? DELAYS
  const journal = openJournal(path.join(dir, 'tasks'), log)
  const jobs = new Map<string, Job>()
  const links = new Map<string, Promise<Link | null>>()
  const opened = new Map<string, Link>()
  const ends = new Map<string, End>()
  let loaded = false
  let stopped = false
  let wake: ReturnType<typeof setTimeout> | undefined

  // ---------- 推给面板 ----------
  const every = deps.every ?? 400
  let told = 0
  let telling: ReturnType<typeof setTimeout> | undefined
  const changed = () => {
    if (telling || stopped) return
    telling = setTimeout(() => {
      telling = undefined
      told = Date.now()
      deps.onChange(state())
    }, Math.max(0, told + every - Date.now()))
  }

  // ---------- 小工具 ----------
  const makeJob = (task: Task): Job => ({ task, stop: new AbortController(), running: new Map(), busy: false, cursor: 0, needKey: false, idle: [] })
  // 停下以后账本归下一任后台，这里不能再写。
  const write = (task: Task, entry: Parameters<typeof journal.write>[1], sync = false) => { if (!stopped) journal.write(task, entry, sync) }
  const setTask = (job: Job, set: Partial<Task>, sync = false) => write(job.task, { e: 'set', set }, sync)
  const setFile = (job: Job, i: number, set: Partial<TaskFile>, sync = false) => {
    write(job.task, { e: 'file', i, set }, sync)
    if (set.state === 'todo') job.cursor = Math.min(job.cursor, i)
  }
  const unfinished = (t: Task) => t.phase === 'reading' || t.phase === 'plan' || t.phase === 'ready' || t.phase === 'cleanup'
  // 任务还没读进来时说不准，一律当成在用，免得把密钥删早了。
  const pending = (ref: string) => !loaded || [...jobs.values()].some((j) => j.task.conn.ref === ref && unfinished(j.task))
  const letGo = (ref: string) => {
    if (pending(ref)) return
    opened.get(ref)?.s3.close()
    opened.delete(ref)
    links.delete(ref)
    deps.onIdleKey(ref)
  }
  const removeInbox = (task: Task) => {
    if (!task.inbox) return
    fs.promises.rm(task.inbox, { recursive: true, force: true }).catch((e: unknown) => log.warn('inbox.left', { dir: task.inbox, error: describeError(e) }))
  }
  const forget = (job: Job, end: End = { how: job.task.phase === 'done' ? 'done' : 'cancelled' }) => {
    jobs.delete(job.task.id)
    ends.set(job.task.id, end)
    if (ends.size > KEEP_ENDS) ends.delete(ends.keys().next().value!)
    try { journal.remove(job.task) } catch (e) { log.warn('journal.left', { task: job.task.id, error: describeError(e) }) }
    removeInbox(job.task)
    letGo(job.task.conn.ref)
    changed()
  }
  /** 同一个地址和桶，就能用现在这条连接接着传。 */
  const rebind = (job: Job): boolean => {
    const now = deps.current()
    const { conn } = job.task
    if (!now || now.conn.endpoint !== conn.endpoint || now.conn.bucket !== conn.bucket) return false
    if (now.ref !== conn.ref) {
      log.info('transfer.rebound', { task: job.task.id, from: conn.ref, to: now.ref })
      setTask(job, { conn: { ref: now.ref, endpoint: now.conn.endpoint, bucket: now.conn.bucket, accessKey: now.conn.accessKey, region: now.conn.region } }, true)
      letGo(conn.ref)
    }
    job.needKey = false
    return true
  }
  const linkOf = (conn: TaskConn): Promise<Link | null> => {
    let link = links.get(conn.ref)
    if (!link) {
      link = deps.secretOf(conn.ref).then((secret) => {
        if (secret === null) { links.delete(conn.ref); return null }
        log.hide(secret)
        const s3 = deps.connect(conn, secret)
        const made: Link = { ref: conn.ref, s3, o: objects(s3), tries: 0, serverRounds: 0, downUntil: 0 }
        opened.set(conn.ref, made)
        return made
      })
      links.set(conn.ref, link)
    }
    return link
  }
  const isDown = (job: Job) => (opened.get(job.task.conn.ref)?.downUntil ?? 0) > Date.now()
  const good = (link: Link) => {
    if (link.tries > 0) log.warn('transfer.recovered', { ref: link.ref, after: link.tries })
    link.serverRounds = 0
    if (link.tries === 0) return
    link.tries = 0
    setTimeout(pump, 0)
  }
  /** 连不上了：过一会儿再试。返回 false 表示是存储一直在出错，不值得再等。 */
  const lost = (link: Link, fail: TransferFail): boolean => {
    if (link.downUntil > Date.now()) return true // 几个文件一起断的，只算一次
    link.tries++
    link.serverRounds = fail.kind === 'server' ? link.serverRounds + 1 : 0
    if (link.serverRounds >= SERVER_ROUNDS) { link.serverRounds = 0; return false }
    const wait = delays[Math.min(link.tries, delays.length) - 1]!
    link.downUntil = Date.now() + wait
    log.warn('transfer.waiting', { ref: link.ref, tries: link.tries, waitMs: wait, fail: fail.kind, code: fail.code })
    return true
  }

  const stepOf = (job: Job, i: number, link: Link): Step => {
    const { task } = job
    return {
      task, i, file: task.files[i]!, o: link.o, signal: job.stop.signal, log, platform,
      save: (set, sync) => setFile(job, i, set, sync),
      savePart: (n, etag) => { write(task, { e: 'part', i, n, etag }); good(link) },
      progress: (bytes) => {
        if (!job.running.has(i)) return
        if (task.dir === 'down' && bytes > (task.files[i]!.got ?? 0)) good(link) // 收到东西了，说明通了
        job.running.set(i, bytes)
        changed()
      }
    }
  }
  const settled = (job: Job) => {
    if (!job.busy && job.running.size === 0) for (const wakeUp of job.idle.splice(0)) wakeUp()
  }
  const stopWork = async (job: Job) => {
    job.stop.abort()
    if (job.busy || job.running.size > 0) await new Promise<void>((ok) => { job.idle.push(ok) })
    job.stop = new AbortController()
  }
  const dropHalf = async (job: Job, i: number) => {
    const f = job.task.files[i]!
    if (job.task.dir === 'down' && !f.rel.endsWith('/')) await fs.promises.rm(halfOf(job.task, i), { force: true })
  }

  const finish = (job: Job) => {
    const { task } = job
    const { files } = task
    const failed = files.filter((f) => f.state === 'failed').length
    const done = files.filter((f) => f.state === 'done').length
    if (failed === 0 && done === 0 && files.length > 0) return forget(job) // 全跳过了，没什么好说的
    setTask(job, { phase: failed > 0 ? 'failed' : 'done' })
    log.info('transfer.finished', { task: task.id, dir: task.dir, files: done, failed, links: task.links, bytes: files.reduce((n, f) => n + (f.state === 'done' ? f.size : 0), 0), ms: Date.now() - task.at })
    if (failed === 0) removeInbox(task)
    letGo(task.conn.ref)
    trim()
  }
  const failTask = async (job: Job, fail: TransferFail) => {
    if (job.task.phase === 'failed' || job.task.phase === 'cleanup') return
    log.error('transfer.failed', { task: job.task.id, dir: job.task.dir, fail })
    setTask(job, { phase: 'failed', fail }, true)
    changed()
    await stopWork(job)
    if (fail.kind === 'no-space' || fail.kind === 'no-write') {
      for (const [i, f] of job.task.files.entries()) {
        if (f.state !== 'todo' || !f.etag) continue
        await dropHalf(job, i).catch((e: unknown) => log.warn('download.half_left', { task: job.task.id, error: describeError(e) }))
        setFile(job, i, { got: 0, etag: null })
      }
      changed()
    }
    letGo(job.task.conn.ref)
  }

  /** 清点、传一个文件、清理都走这里：拿连接、分辨失败、记账。 */
  const work = async (job: Job, what: string, run: (link: Link) => Promise<void>, failed: (fail: TransferFail, e: unknown) => Promise<void> | void) => {
    let link: Link | null = null
    try {
      link = await linkOf(job.task.conn)
      if (!link) {
        if (rebind(job)) return
        if (!job.needKey) log.warn('transfer.need_key', { task: job.task.id, ref: job.task.conn.ref })
        job.needKey = true
        return
      }
      await run(link)
      good(link)
    } catch (e) {
      if (isAborted(e) || stopped) return
      const fail = failOf(e)
      if (link && TRANSIENT.has(fail.kind) && lost(link, fail)) return
      log[e instanceof Ask ? 'info' : 'error'](e instanceof Ask ? 'transfer.ask' : 'transfer.step_failed', { task: job.task.id, what, fail, error: describeError(e) })
      try { await failed(fail, e) } catch (x) { log.error('transfer.unexpected', { task: job.task.id, what, error: describeError(x) }) }
    }
  }

  const localTaken = async (task: Task): Promise<string[]> => {
    if (!task.into) return []
    const at = placeFor(task.into, task.name, platform)
    return writing(() => fs.promises.lstat(at).then(() => [at], (e: unknown) => { if (errorCode(e) === 'ENOENT') return []; throw e }))
  }
  const refuse = (job: Job, names: string[]) => {
    log.warn('transfer.name_taken', { task: job.task.id, dir: job.task.dir, code: 'SS_NAME_TAKEN', count: names.length, names: names.slice(0, 20) })
    forget(job, { how: 'taken', names })
  }
  const plan = async (job: Job) => {
    const { task } = job
    const { signal } = job.stop
    await work(job, 'plan', async (link) => {
      if (task.strict) {
        const taken = task.dir === 'up' ? await findTaken(task, link.o) : await localTaken(task)
        if (signal.aborted) return
        if (taken.length > 0) return refuse(job, taken)
      }
      if (task.dir === 'down') {
        const planned = await planDownload(task, { o: link.o, downloads: task.into ?? await deps.downloads(), signal, platform, log })
        setTask(job, { ...planned, ...(signal.aborted ? {} : { phase: 'ready' }) }, true) // 取消了也要记下建好的文件夹，好删掉
      } else {
        const { files, links: skipped } = await planUpload(task, { signal, platform, log })
        const twins = task.strict ? files.filter((f) => f.mode === 'both').map((f) => f.rel) : []
        if (twins.length > 0 && !signal.aborted) return refuse(job, twins)
        for (const [i, old] of await findConflicts(files, task.remote, link.s3, link.o)) Object.assign(files[i]!, { state: 'ask', old })
        if (signal.aborted) return
        setTask(job, { files, links: skipped, phase: 'ready' }, true)
      }
      log.info('transfer.planned', { task: task.id, dir: task.dir, files: task.files.length, bytes: task.files.reduce((n, f) => n + f.size, 0), ask: task.files.filter((f) => f.state === 'ask').length, links: task.links })
    }, (fail) => { void failTask(job, fail) })
  }

  const transfer = async (job: Job, i: number) => {
    const { task } = job
    const file = task.files[i]!
    await work(job, file.rel, async (link) => {
      const step = stepOf(job, i, link)
      if (file.mode === 'skip') {
        await dropParts(step)
        return setFile(job, i, { state: 'skipped' })
      }
      if (task.dir === 'up') {
        await uploadFile(step)
        setFile(job, i, { state: 'done', upload: null })
      } else {
        setFile(job, i, { local: await downloadFile(step), state: 'done' })
      }
    }, async (fail, e) => {
      if (e instanceof Ask) return setFile(job, i, { state: 'ask', old: e.old })
      // 没权限时，一个都没传成就是整个任务没权限。
      if (WHOLE.has(fail.kind) || (fail.kind === 'denied' && !task.files.some((f) => f.state === 'done'))) return void failTask(job, fail)
      const link = opened.get(task.conn.ref)
      if (link) await dropParts(stepOf(job, i, link)).catch((x: unknown) => log.warn('upload.parts_left', { task: task.id, key: file.key, error: describeError(x) }))
      await dropHalf(job, i).catch((x: unknown) => log.warn('download.half_left', { task: task.id, error: describeError(x) }))
      setFile(job, i, { state: 'failed', fail, got: 0, etag: null })
    })
  }

  const cleanup = async (job: Job) => {
    const { task } = job
    if (task.dir === 'down') {
      const dirs = new Set<string>()
      for (const [i, f] of task.files.entries()) {
        await dropHalf(job, i).catch((e: unknown) => log.warn('download.half_left', { task: task.id, error: describeError(e) }))
        if (task.root) for (let d = path.dirname(f.local); d.startsWith(task.root); d = path.dirname(d)) dirs.add(d)
      }
      if (task.root) dirs.add(task.root)
      // 只会删掉空的文件夹；已经下完的都留着。
      for (const d of [...dirs].sort((a, b) => b.length - a.length)) await fs.promises.rmdir(d).catch(() => undefined)
      return forget(job)
    }
    await work(job, 'cleanup', async (link) => {
      for (const [i, f] of task.files.entries()) if (f.upload) await dropParts(stepOf(job, i, link))
      log.info('transfer.cancelled', { task: task.id })
      forget(job)
    }, () => {
      log.error('upload.parts_left', { task: task.id, keys: task.files.filter((f) => f.upload).map((f) => f.key).slice(0, 20) })
      forget(job)
    })
  }

  // ---------- 排队 ----------
  const next = (job: Job): number => {
    const { files } = job.task
    for (; job.cursor < files.length; job.cursor++) {
      let i = job.cursor
      if (files[i]!.state !== 'todo') continue
      while (i < files.length && (files[i]!.state !== 'todo' || job.running.has(i))) i++
      return i < files.length ? i : -1
    }
    return -1
  }
  const pump = () => {
    if (!loaded || stopped) return
    clearTimeout(wake)
    let slots = SLOTS
    for (const j of jobs.values()) slots -= j.running.size
    let soonest = Infinity
    for (const job of [...jobs.values()]) {
      const { task } = job
      if (!unfinished(task) || task.phase === 'reading' || job.needKey) continue
      if (isDown(job) && !(task.phase === 'cleanup' && task.dir === 'down')) {
        soonest = Math.min(soonest, opened.get(task.conn.ref)!.downUntil)
        continue
      }
      if (task.phase !== 'ready') {
        if (job.busy || job.running.size > 0) continue
        job.busy = true
        void (task.phase === 'plan' ? plan(job) : cleanup(job)).finally(() => { job.busy = false; settled(job); pump(); changed() })
        continue
      }
      // 刚断过线：先只派一个去探路，通了再全开。
      const probing = (opened.get(task.conn.ref)?.tries ?? 0) > 0
      while (slots > 0 && !(probing && [...jobs.values()].some((j) => j.task.conn.ref === task.conn.ref && j.running.size > 0))) {
        const i = next(job)
        if (i < 0) break
        slots--
        job.running.set(i, task.files[i]!.got ?? 0)
        void transfer(job, i).finally(() => { job.running.delete(i); settled(job); pump(); changed() })
      }
      if (job.running.size === 0 && next(job) < 0 && !task.files.some((f) => f.state === 'ask')) { finish(job); changed() }
    }
    if (soonest < Infinity) wake = setTimeout(() => { pump(); changed() }, Math.max(0, soonest - Date.now()) + 1)
  }
  const add = (task: Task): Job => {
    if (!loaded) throw Object.assign(new Error('另一个后台还在收尾，过几秒再试'), { code: 'SS_LOCKED' })
    journal.create(task)
    const job = makeJob(task)
    jobs.set(task.id, job)
    log.info('transfer.added', { task: task.id, dir: task.dir, kind: task.kind, phase: task.phase, remote: task.remote, sources: task.sources.length })
    changed()
    return job
  }
  const blank = (o: { current: Current; dir: 'up' | 'down'; kind: TransferKind; name: string; remote: string; label: string }): Task => {
    const { endpoint, bucket, accessKey, region } = o.current.conn
    return {
      id: `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`, at: Date.now(), dir: o.dir, kind: o.kind, name: o.name, remote: o.remote, label: o.label,
      conn: { ref: o.current.ref, endpoint, bucket, accessKey, region }, sources: [], root: null, inbox: null, phase: 'plan', files: [], links: 0, fail: null
    }
  }
  const trim = () => {
    const done = [...jobs.values()].filter((j) => j.task.phase === 'done').sort((a, b) => b.task.at - a.task.at)
    for (const [n, j] of done.entries()) if (n >= KEEP_DONE || Date.now() - j.task.at > KEEP_MS) forget(j)
  }

  const cancelJob = async (job: Job) => {
    const { task } = job
    if (task.phase === 'cleanup') return
    log.info('transfer.cancel', { task: task.id, phase: task.phase })
    setTask(job, { phase: 'cleanup' }, true)
    changed()
    await stopWork(job)
    // 存储里没留下东西的，不用等连上。
    if (task.dir === 'up' && !task.files.some((f) => f.upload)) return forget(job)
    if (task.dir === 'down') job.needKey = false
    pump()
  }

  // ---------- 给面板看的样子 ----------
  /** 0.2.x 的记录里，最外层写的是中文的「全部文件」。真有个文件夹叫这名字的不算。 */
  const labelOf = ({ label, remote }: Task) => (label === '全部文件' && !remote.endsWith('全部文件/') ? ROOT : label)
  const statusOf = (job: Job): TransferStatus => {
    const { task } = job
    if (task.phase === 'reading' || task.phase === 'done' || task.phase === 'failed') return task.phase
    if (job.needKey) return 'need-key'
    if (isDown(job)) return 'offline'
    if (task.phase === 'plan') return 'checking'
    if (job.running.size > 0) return 'running'
    return next(job) < 0 ? 'ask' : 'waiting'
  }
  const received = new Map<string, { bytes: number; total: number }>()
  const viewOf = (job: Job): TransferView => {
    const { task } = job
    let [bytes, total, files, filesDone, filesFailed] = [0, 0, 0, 0, 0]
    const failed: TransferView['failed'] = []
    for (const [i, f] of task.files.entries()) {
      if (f.state === 'skipped') continue
      files++
      total += f.size
      if (f.state === 'done') { filesDone++; bytes += f.size }
      else if (job.running.has(i)) bytes += Math.min(f.size, job.running.get(i)!)
      else if (f.upload) for (const [n, e] of f.upload.etags.entries()) { if (e !== null) bytes += Math.min(f.upload.partSize, f.size - n * f.upload.partSize) }
      else bytes += f.got ?? 0
      if (f.state === 'failed') { filesFailed++; if (failed.length < 5) failed.push({ name: f.rel, fail: f.fail ?? { kind: 'unknown' } }) }
    }
    const inbox = task.phase === 'reading' ? received.get(task.id) : undefined
    return {
      id: task.id, dir: task.dir, kind: task.kind, name: task.name, remote: task.remote, status: statusOf(job),
      target: task.dir === 'up' ? labelOf(task) : path.basename(task.root ?? (task.files[0]?.state === 'done' ? task.files[0].local : task.name)),
      bytes: inbox?.bytes ?? bytes, total: inbox?.total ?? total, files, filesDone, filesFailed, links: task.links, fail: task.fail, failed
    }
  }
  const state = (): Omit<TransferState, 'picking'> => {
    const visible = [...jobs.values()].filter((j) => j.task.phase !== 'cleanup')
    let conflicts = 0
    let conflict: Conflict | null = null
    for (const { task } of visible) {
      if (task.phase !== 'ready') continue
      for (const [i, f] of task.files.entries()) {
        if (f.state !== 'ask') continue
        conflicts++
        conflict ??= { task: task.id, file: i, name: f.rel, target: labelOf(task), old: f.old ?? { size: 0, mtime: 0 }, new: { size: f.size, mtime: f.mtime } }
      }
    }
    // 太多时先保证没做完的都在。
    const rank = (j: Job) => (unfinished(j.task) ? 0 : j.task.phase === 'failed' ? 1 : 2)
    const kept = visible.length <= SHOWN ? visible : [...visible].sort((a, b) => rank(a) - rank(b)).slice(0, SHOWN)
    return { tasks: kept.sort((a, b) => a.task.at - b.task.at).map(viewOf), conflicts, conflict }
  }

  // ---------- 开始 ----------
  const release = holdLock(dir, {
    log,
    onHeld: () => {
      for (const task of journal.load()) {
        const job = makeJob(task)
        jobs.set(task.id, job)
        if (task.phase === 'reading') {
          setTask(job, { phase: 'failed', fail: { kind: 'unread' } })
          removeInbox(task)
        }
      }
      loaded = true
      const left = [...jobs.values()].filter((j) => unfinished(j.task)).length
      log.info('transfer.loaded', { tasks: jobs.size, unfinished: left })
      trim()
      changed()
      setTimeout(() => { deps.onLoaded?.(); pump() }, 0)
    }
  })

  /** 大小写不分的系统上，按不分来比，宁可多拦。 */
  const samePlace = (p: string) => (platform === 'win32' || platform === 'darwin' ? p.normalize('NFC').toLowerCase() : p)
  return {
    addNewUpload({ current, to, label, sources }) {
      const named = sources.map((s) => ({ path: s.path, rel: tidyName(path.basename(s.path), platform) }))
      const kind: TransferKind = sources.length > 1 ? 'many' : sources[0]!.folder ? 'folder' : 'file'
      const { task } = add({ ...blank({ current, dir: 'up', kind, name: named[0]!.rel, remote: to, label }), sources: named, strict: true })
      pump()
      return task.id
    },
    addNewDownload({ current, remote, name, folder, into }) {
      const { task } = add({ ...blank({ current, dir: 'down', kind: folder ? 'folder' : 'file', name, remote, label: '' }), into, strict: true })
      pump()
      return task.id
    },
    detail(id) {
      const job = jobs.get(id)
      if (!job || job.task.phase === 'cleanup') return null
      const { task } = job
      const local = task.dir === 'up' ? null : task.root ?? task.files[0]?.local ?? null
      return { view: viewOf(job), local, asking: task.files.filter((f) => f.state === 'ask').slice(0, 5).map((f) => f.rel), endpoint: task.conn.endpoint, bucket: task.conn.bucket }
    },
    ended: (id) => ends.get(id) ?? (jobs.get(id)?.task.phase === 'cleanup' ? { how: 'cancelled' } : null),
    writing(o) {
      for (const { task } of jobs.values()) {
        if (!unfinished(task) || task.phase === 'cleanup') continue
        if ('into' in o) {
          if (task.dir === 'down' && task.into && samePlace(placeFor(task.into, task.name, platform)) === samePlace(placeFor(o.into, o.name, platform))) return task.id
        } else if (task.dir === 'up' && task.conn.endpoint === o.current.conn.endpoint && task.conn.bucket === o.current.conn.bucket) {
          const mine = task.sources.length > 0 ? task.sources.map((s) => s.rel) : [task.name]
          if (mine.some((rel) => o.keys.includes(task.remote + rel))) return task.id
        }
      }
      return null
    },
    async addUpload({ current, to, label, paths }) {
      const dirs: Source[] = []
      const loose: Source[] = []
      for (const p of paths) {
        const st = await fs.promises.stat(p).catch((e: unknown) => { const why = describeError(e); log.warn('transfer.source_unreadable', { error: { ...why, message: hidePaths(why.message) } }); return null })
        ;(st?.isDirectory() ? dirs : loose).push({ path: p, rel: tidyName(path.basename(p), platform) || 'root' })
      }
      const make = (kind: TransferKind, sources: Source[]) => add({ ...blank({ current, dir: 'up', kind, name: sources[0]!.rel, remote: to, label }), sources })
      if (loose.length > LOOSE_LIMIT) make('many', loose)
      else for (const s of loose) make('file', [s])
      for (const s of dirs) make('folder', [s])
      pump()
      return paths.length
    },
    addDownload({ current, base, items }) {
      for (const { name, folder } of items) add(blank({ current, dir: 'down', kind: folder ? 'folder' : 'file', name, remote: base + name + (folder ? '/' : ''), label: '' }))
      pump()
    },
    addReading({ current, to, label, name, kind, inbox, total }) {
      const { task } = add({ ...blank({ current, dir: 'up', kind, name, remote: to, label }), phase: 'reading', inbox })
      received.set(task.id, { bytes: 0, total })
      return task.id
    },
    reading(id, bytes) {
      const r = received.get(id)
      if (r) r.bytes = bytes
      changed()
    },
    received(id, sources) {
      const job = jobs.get(id)
      received.delete(id)
      if (job?.task.phase !== 'reading') return
      setTask(job, { sources, phase: 'plan' }, true)
      pump()
      changed()
    },
    unread(id) {
      const job = jobs.get(id)
      received.delete(id)
      if (job?.task.phase !== 'reading') return
      setTask(job, { phase: 'failed', fail: { kind: 'unread' } })
      removeInbox(job.task)
      letGo(job.task.conn.ref)
      changed()
    },
    isReading: (id) => jobs.get(id)?.task.phase === 'reading',
    inboxes: () => new Set([...jobs.values()].flatMap((j) => (j.task.inbox ? [j.task.inbox] : []))),
    cancel(id) {
      for (const job of [...jobs.values()]) {
        if ((id === null || job.task.id === id) && unfinished(job.task)) void cancelJob(job)
      }
    },
    async drop(waitMs) {
      for (const link of opened.values()) link.downUntil = 0
      for (const job of [...jobs.values()]) {
        if (unfinished(job.task)) void cancelJob(job)
        else if (job.task.files.some((f) => f.upload)) void cancelJob(job)
        else forget(job)
      }
      const until = Date.now() + waitMs
      while (jobs.size > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 25))
      for (const job of [...jobs.values()]) {
        // 密钥马上要删，等不到连上再清理了。留下的分段只占地方，别人看不见。
        log.error('upload.parts_left', { task: job.task.id, keys: job.task.files.filter((f) => f.upload).map((f) => f.key).slice(0, 20) })
        forget(job)
      }
    },
    retry(id) {
      const job = jobs.get(id)
      if (!job || job.task.phase !== 'failed' || job.task.fail?.kind === 'unread' || !rebind(job)) return false
      for (const [i, f] of job.task.files.entries()) if (f.state === 'failed') setFile(job, i, { state: 'todo', fail: null })
      setTask(job, { phase: job.task.files.length > 0 ? 'ready' : 'plan', fail: null }, true)
      job.cursor = 0
      log.info('transfer.retry', { task: id })
      const link = opened.get(job.task.conn.ref)
      if (link) link.downUntil = 0
      pump()
      changed()
      return true
    },
    clear(id) {
      for (const job of [...jobs.values()]) {
        const { task } = job
        if (id === null ? task.phase !== 'done' : task.id !== id || unfinished(task)) continue
        const halves = task.files.some((f) => f.upload || f.etag)
        // 失败的任务可能还留着传到一半的东西，拿掉之前先清理。
        if (task.phase === 'failed' && halves && (task.dir === 'down' || rebind(job))) void cancelJob(job)
        else forget(job)
      }
    },
    resolve({ task, file, action, all }) {
      const answer = (job: Job, i: number) => {
        if (job.task.phase !== 'ready' || job.task.files[i]?.state !== 'ask') return
        log.info('transfer.resolved', { task: job.task.id, file: job.task.files[i]!.rel, action })
        setFile(job, i, { state: 'todo', mode: action })
      }
      if (all) for (const job of jobs.values()) job.task.files.forEach((_, i) => answer(job, i))
      else if (jobs.has(task)) answer(jobs.get(task)!, file)
      pump()
      changed()
    },
    nudge() {
      const now = deps.current()
      if (!now || !loaded) return
      for (const job of jobs.values()) if (job.needKey) rebind(job)
      for (const link of opened.values()) if (link.ref === now.ref) link.downUntil = 0
      pump()
      changed()
    },
    pending,
    using(at, target) {
      const inside = (k: string) => (target.folder ? k.startsWith(target.key) : k === target.key)
      const around = (dir: string) => inside(dir) || target.key.startsWith(dir)
      let n = 0
      for (const { task } of jobs.values()) {
        if (!unfinished(task) || task.phase === 'cleanup' || task.conn.endpoint !== at.endpoint || task.conn.bucket !== at.bucket) continue
        if (task.dir === 'down') {
          if (task.remote.endsWith('/') ? around(task.remote) : inside(task.remote)) n += Math.max(1, task.files.filter((f) => f.state === 'todo').length)
        } else if (task.files.length > 0) n += task.files.filter((f) => (f.state === 'todo' || f.state === 'ask') && inside(f.key)).length
        else {
          // 还没清点，只知道选了什么；连这个都不知道时，按会用到整个目标文件夹算。
          const tops = task.sources.length > 0 ? task.sources.map((s) => s.rel) : task.kind === 'many' ? [''] : [task.name]
          n += tops.filter((rel) => (rel === '' ? around(task.remote) : inside(task.remote + rel) || around(`${task.remote}${rel}/`))).length
        }
      }
      return n
    },
    state,
    stop() {
      stopped = true
      clearTimeout(wake)
      clearTimeout(telling)
      for (const job of jobs.values()) job.stop.abort()
      for (const link of opened.values()) link.s3.close()
      journal.close()
      release()
    }
  }
}
