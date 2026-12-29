// 改名和删除的总管：一次只做一件，做到哪一步写在磁盘上。
// 后台被停后不自作主张接着做，停在原处，说清楚，等人选。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ManageAnswer, ManageFail, ManageNote, ManageResult, ManageView, Named } from '../../protocol.ts'
import { describeError, errorCode, type Log } from '../log.ts'
import { S3Error, type S3, type S3Kind } from '../s3/client.ts'
import { each, isOdd, objects, type Objects, type Stamp } from '../s3/objects.ts'
import type { Current } from '../transfer/engine.ts'
import { aborted, isAborted } from '../transfer/step.ts'
import type { TaskConn } from '../transfer/types.ts'
import { badNewName, MAX_KEY } from './names.ts'
import { isFile, same, survey, sweep, TOO_MANY, type Swept, type Target } from './sweep.ts'

const COPIES_AT_ONCE = 4
const NAMED = 5

/** to：复制出来的那份的 ETag；还没复制就没有。 */
type OpFile = Stamp & { key: string; to?: string | null }
type Step = ManageView['step']
type Op = {
  v: 1
  id: string
  at: number
  kind: 'delete' | 'rename'
  conn: TaskConn
  /** 起始文件夹，以 / 结尾；没有就是空。 */
  base: string
  rev: number
  path: string
  items: Named[]
  to: string | null
  step: Step
  files: OpFile[]
  /** 停下了，等人选。 */
  fail: ManageFail | null
  /** 做完了，但有话要说。 */
  result: ManageResult | null
}
type Entry = { set: Partial<Op> } | { copied: number; etag: string | null } | { removed: number }
type Job = { op: Op; stop: AbortController; running: boolean; counted: { files: number; bytes: number }; removed: number; /** 正在复制的大文件，各自好了多少。 */ partial: Map<number, number>; idle: (() => void)[] }

export type Where = { current: Current; base: string; path: string; rev: number }
export type Manager = {
  /** 读进上次留下的。要在拿到锁以后。 */
  load(): void
  mkdir(at: Where, name: string): Promise<ManageAnswer>
  rename(at: Where, item: Named, to: string): Promise<ManageAnswer>
  count(at: Where, items: Named[]): Promise<ManageAnswer>
  act(id: string, act: 'confirm' | 'cancel' | 'resume' | 'undo' | 'dismiss'): Promise<ManageAnswer>
  /** 这个位置在不在正改名或删除的东西里面。around：反过来，它把那些东西包在里面也算。 */
  busy(at: { endpoint: string; bucket: string }, key: string, around?: boolean): boolean
  pending(ref: string): boolean
  /** 换了连接：还没确认的作废。 */
  moved(): void
  /** 断开连接前：停下，改名改到一半的撤回，最多等这么久。 */
  drop(waitMs: number): Promise<void>
  state(): ManageView | null
  stop(): void
}

const keyOf = (o: { base: string; path: string }, x: Named) => o.base + o.path + x.name + (x.folder ? '/' : '')
const oddItem = (at: { base: string; path: string }, x: Named) => x.name === '' || x.name.includes('/') || isOdd(keyOf(at, x))
const targetsOf = (op: Op): Target[] => op.items.map((x) => ({ key: keyOf(op, x), folder: x.folder }))
const newRoot = (op: Op) => keyOf(op, { name: op.to!, folder: op.items[0]!.folder })
const newKeyOf = (op: Op, key: string) => newRoot(op) + key.slice(keyOf(op, op.items[0]!).length)
const stampsOf = (files: OpFile[]) => new Map(files.map((f): [string, Stamp] => [f.key, f]))

/** 会自己好起来的：什么都可能已经发生过，要停下来等人选。 */
const UNSURE: ReadonlySet<S3Kind> = new Set(['dns', 'refused', 'timeout', 'network', 'proxy', 'server'])
class Stop extends Error {
  readonly fail: ManageFail
  constructor(fail: ManageFail, cause?: unknown) { super(fail.kind, { cause }); this.fail = fail }
}
function failOf(e: unknown): ManageFail {
  if (e instanceof Stop) return e.fail
  if (e instanceof S3Error) return { kind: e.kind, code: e.code }
  const code = errorCode(e)
  if (code === 'SS_TOO_MANY') return { kind: 'too-many', count: TOO_MANY }
  return { kind: 'unknown', ...(code ? { code } : {}) }
}

export function createManager(deps: {
  dir: string
  log: Log
  secretOf: (ref: string) => Promise<string | null>
  connect: (conn: TaskConn, secret: string) => S3
  current: () => Current | null
  /** 没传完的里面有几个要用到它。 */
  using: (at: { endpoint: string; bucket: string }, target: Target) => number
  onIdleKey: (ref: string) => void
  onChange: (view: ManageView | null) => void
  onNote: (note: ManageNote) => void
  every?: number
  /** 测试用：多大就要分段复制。 */
  copy?: { limit: number; partSize: number }
}): Manager {
  const { log } = deps
  const file = path.join(deps.dir, 'op.jsonl')
  let job: Job | null = null
  let loaded = false
  let stopped = false
  /** 正在做开始前的检查。 */
  let starting = false
  let link: { ref: string; s3: S3 } | null = null

  // ---------- 推给面板 ----------
  const every = deps.every ?? 300
  let told = 0
  let telling: ReturnType<typeof setTimeout> | undefined
  const changed = () => {
    if (telling || stopped) return
    telling = setTimeout(() => { telling = undefined; told = Date.now(); deps.onChange(state()) }, Math.max(0, told + every - Date.now()))
  }

  // ---------- 记账 ----------
  const save = (op: Op) => {
    if (stopped || job?.op !== op) return
    fs.mkdirSync(deps.dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(op) + '\n', { mode: 0o600, flush: true })
    fs.renameSync(`${file}.tmp`, file)
  }
  const apply = (j: Job, x: Entry) => {
    if ('set' in x) Object.assign(j.op, x.set)
    else if ('copied' in x) j.op.files[x.copied]!.to = x.etag
    else j.removed += x.removed
  }
  const note = (j: Job, x: Entry) => {
    apply(j, x)
    if (!stopped && job === j) fs.appendFileSync(file, JSON.stringify(x) + '\n', { flush: 'set' in x })
  }
  const makeJob = (op: Op): Job => ({ op, stop: new AbortController(), running: false, counted: { files: 0, bytes: 0 }, removed: 0, partial: new Map(), idle: [] })
  const recount = (j: Job) => { j.counted = { files: j.op.files.filter((f) => isFile(f.key)).length, bytes: j.op.files.reduce((n, f) => n + f.size, 0) } }

  const letGo = (ref: string) => {
    if (link?.ref === ref) { link.s3.close(); link = null }
    deps.onIdleKey(ref)
  }
  const forget = (j: Job) => {
    if (job !== j) return
    job = null
    fs.rmSync(file, { force: true })
    letGo(j.op.conn.ref)
    changed()
  }
  const say = (j: Job, kind: ManageNote['kind'], fail: ManageFail | null = null) => {
    const { op } = j
    deps.onNote({ kind, op: op.kind, rev: op.rev, path: op.path, items: op.items.slice(0, 3), count: op.items.length, to: op.to, files: j.counted.files, fail })
  }
  /** 有话要说就留着给人看，没有就提示一句了事。 */
  const finish = (j: Job, result: ManageResult, kind: ManageNote['kind']) => {
    log[result.left + result.moved > 0 ? 'warn' : 'info']('manage.finished', { op: j.op.id, kind: j.op.kind, step: j.op.step, ms: Date.now() - j.op.at, ...result })
    if (result.left + result.moved === 0 && !result.cancelled) { say(j, kind); return forget(j) }
    note(j, { set: { result, fail: null, files: [] } })
    letGo(j.op.conn.ref)
    changed()
  }

  const open = async (op: Op): Promise<Objects> => {
    if (link?.ref !== op.conn.ref) {
      let secret = await deps.secretOf(op.conn.ref)
      if (secret === null) {
        // 原来的密钥没了，但现在连的是同一个地方，就用现在这把。
        const now = deps.current()
        if (now && now.conn.endpoint === op.conn.endpoint && now.conn.bucket === op.conn.bucket) {
          note(job!, { set: { conn: connOf(now) } })
          secret = await deps.secretOf(now.ref)
        }
      }
      if (secret === null) throw new Stop({ kind: 'no-secret' })
      log.hide(secret)
      link?.s3.close()
      link = { ref: op.conn.ref, s3: deps.connect(op.conn, secret) }
    }
    return objects(link!.s3, op.base)
  }
  const connOf = ({ ref, conn }: Current): TaskConn => ({ ref, endpoint: conn.endpoint, bucket: conn.bucket, accessKey: conn.accessKey, region: conn.region })

  /** 做一段事。停下、出错都在这里归类。 */
  const run = async (j: Job, work: (o: Objects) => Promise<void>, onAbort: () => Promise<void>) => {
    j.stop = new AbortController()
    j.running = true
    changed()
    try {
      await work(await open(j.op))
    } catch (e) {
      if (stopped || job !== j) return
      if (isAborted(e)) return await onAbort()
      const fail = failOf(e)
      log.error('manage.stopped', { op: j.op.id, kind: j.op.kind, step: j.op.step, copied: j.op.files.filter((f) => f.to).length, removed: j.removed, files: j.op.files.length, fail, error: describeError(e) })
      // 什么都还没动，就当没发生过。
      const nothing = j.op.step === 'count' || (j.op.step === 'copy' && !UNSURE.has(fail.kind as S3Kind) && !j.op.files.some((f) => f.to))
      if (nothing) { say(j, 'failed', fail); return forget(j) }
      note(j, { set: { fail } })
    } finally {
      j.running = false
      j.partial.clear()
      for (const wake of j.idle.splice(0)) wake()
      changed()
    }
  }
  const background = (what: string, p: Promise<unknown>) => { p.catch((e: unknown) => log.error('manage.unexpected', { what, error: describeError(e) })) }

  const summary = (op: Op, s: Swept, done: number): ManageResult => ({
    done, left: s.left.size, moved: s.changed.length + s.fresh.length, cancelled: false, undone: false,
    leftNames: [...s.left].slice(0, NAMED).map(([k, e]) => ({ name: k.slice(op.base.length + op.path.length), fail: { kind: e.kind, code: e.code } }))
  })

  // ---------- 删除 ----------
  const removeAll = (j: Job) => run(j, async (o) => {
    const { op } = j
    const s = await sweep(o, targetsOf(op), stampsOf(op.files), { signal: j.stop.signal, onDone: (n) => { note(j, { removed: n }); changed() } })
    const left = [...s.left.keys()].filter(isFile).length
    finish(j, summary(op, s, Math.max(0, j.counted.files - left - s.changed.filter(isFile).length)), 'deleted')
  }, async () => {
    // 手上那一批已经删完才会到这里。重新数一遍，说准确的数。
    const { op } = j
    let left = j.counted.files - j.removed
    try {
      const now = await survey(await open(op), targetsOf(op))
      left = op.files.filter((f) => isFile(f.key) && now.has(f.key) && same(now.get(f.key)!, f)).length
    } catch (e) {
      log.warn('manage.recount_failed', { op: op.id, error: describeError(e) })
    }
    finish(j, { done: j.counted.files - left, left, leftNames: [], moved: 0, cancelled: left > 0, undone: false }, 'deleted')
  })

  // ---------- 改名 ----------
  const renameAll = (j: Job, again = false) => run(j, async (o) => {
    const { op } = j
    const { signal } = j.stop
    if (op.step === 'count') {
      const found = await survey(o, targetsOf(op), { signal, onCount: (files, bytes) => { j.counted = { files, bytes }; changed() } })
      if (signal.aborted) throw aborted()
      if (found.size === 0) throw new Stop({ kind: 'gone' })
      for (const key of found.keys()) {
        if (isOdd(key)) throw new Stop({ kind: 'odd-name', name: key.slice(op.base.length + op.path.length) })
        if (Buffer.byteLength(newKeyOf(op, key)) > MAX_KEY) throw new Stop({ kind: 'bad-name', code: 'long', name: key.slice(op.base.length + op.path.length) })
      }
      Object.assign(op, { step: 'copy', files: [...found].map(([key, s]): OpFile => ({ key, ...s })) })
      recount(j)
      save(op)
    } else if (op.step === 'copy' && again) {
      // 停了多久不知道，没复制的那些按现在的样子来。
      const now = await survey(o, targetsOf(op), { signal })
      const good = await checkCopies(j, o, false)
      if (signal.aborted) throw aborted()
      const kept = op.files.filter((f) => f.to && good.has(f.key))
      const had = new Set(kept.map((f) => f.key))
      op.files = [...kept, ...[...now].filter(([key]) => !had.has(key)).map(([key, s]): OpFile => ({ key, ...s }))]
      recount(j)
      save(op)
    }
    if (op.step === 'copy') {
      const todo = op.files.flatMap((f, i) => (f.to ? [] : [i]))
      await each(todo, COPIES_AT_ONCE, async (i) => {
        // 复制一旦发出去就等它做完，不半路掐断：掐断了存储可能还在做，撤回时就漏了。
        if (signal.aborted) throw aborted()
        const f = op.files[i]!
        try {
          const etag = await o.copy(f.key, newKeyOf(op, f.key), { ...f, mark: op.id, signal, ...deps.copy, onDone: (n) => { j.partial.set(i, (j.partial.get(i) ?? 0) + n); changed() } })
          note(j, { copied: i, etag })
          j.partial.delete(i)
          changed()
        } catch (e) {
          if (isAborted(e)) throw e
          throw new Stop({ ...failOf(e), name: f.key.slice(op.base.length + op.path.length) }, e)
        }
      })
      if (signal.aborted) throw aborted()
      await checkCopies(j, o, true)
      if (signal.aborted) throw aborted()
      log.info('manage.copied', { op: op.id, files: op.files.length, ms: Date.now() - op.at })
      note(j, { set: { step: 'sweep' } })
      j.removed = 0
      changed()
    }
    const good = await checkCopies(j, o, false)
    // 新的那份对不上的，旧的留着；记成别的样子，就不会被删，会算进「没有动」。
    const counted = new Map(op.files.map((f): [string, Stamp] => [f.key, good.has(f.key) ? f : { ...f, etag: ' ' }]))
    const s = await sweep(o, targetsOf(op), counted, { onDone: (n) => { note(j, { removed: n }); changed() } })
    finish(j, summary(op, s, j.counted.files), 'renamed')
  }, () => undoAll(j))

  /** 新的整个列一遍，核对每个都在、大小都对。strict：有一个不对就停下。 */
  const checkCopies = async (j: Job, o: Objects, strict: boolean): Promise<Set<string>> => {
    const { op } = j
    const there = await survey(o, [{ key: newRoot(op), folder: op.items[0]!.folder }])
    const good = new Set<string>()
    let bad: OpFile | null = null
    for (const [i, f] of op.files.entries()) {
      const now = there.get(newKeyOf(op, f.key))
      if (now && now.size === f.size) { good.add(f.key); continue }
      bad ??= f
      if (strict && !now) note(j, { copied: i, etag: null }) // 接着改的时候要重新复制
    }
    if (strict && bad) throw new Stop({ kind: 'mismatch', name: bad.key.slice(op.base.length + op.path.length) })
    return good
  }

  /** 只删自己复制出来的，而且旧的那份还好好在。 */
  const undoAll = (j: Job) => run(j, async (o) => {
    const { op } = j
    note(j, { set: { step: 'undo' } })
    changed()
    const [there, old] = [await survey(o, [{ key: newRoot(op), folder: op.items[0]!.folder }]), await survey(o, targetsOf(op))]
    const mine: string[] = []
    let kept = 0
    for (const f of op.files) {
      const key = newKeyOf(op, f.key)
      const now = there.get(key)
      if (!now) continue
      const ours = f.to ? now.etag === f.to : now.size === f.size && (now.etag === f.etag || (await o.mark(key)) === op.id || (await o.sameUpload(f.key, key)))
      const safe = old.has(f.key) && same(old.get(f.key)!, f)
      if (ours && safe) mine.push(key)
      else {
        // 没复制过的位置上有东西，那是别人的，本来就不归我们管。
        if (!f.to && !ours) {
          if (now.size === f.size) log.warn('manage.copy_unclear', { op: op.id, key, size: now.size }) // 大小一样但认不出来，宁可留着
          continue
        }
        kept++
        log.warn('manage.copy_kept', { op: op.id, key, ours, sourceIntact: safe })
      }
    }
    const failed = await o.remove(mine.sort((a, b) => Number(isFile(b)) - Number(isFile(a))))
    finish(j, {
      done: mine.length - failed.size, left: failed.size, moved: kept, cancelled: false, undone: true,
      leftNames: [...failed].slice(0, NAMED).map(([k, e]) => ({ name: k.slice(op.base.length + op.path.length), fail: { kind: e.kind, code: e.code } }))
    }, 'undone')
  }, async () => undefined)

  // ---------- 开始之前 ----------
  const no = (kind: ManageFail['kind'], more: Partial<ManageFail> = {}): ManageAnswer => ({ ok: false, fail: { kind, ...more } })
  const phaseOf = (j: Job): ManageView['phase'] => (j.op.result ? 'ended' : j.op.fail ? 'stopped' : j.op.step === 'count' ? (j.running ? 'counting' : 'confirm') : 'running')
  /** 有事正在做就说忙；只是等确认、等人看结果的，让位给新的。 */
  const makeRoom = (): ManageAnswer | null => {
    if (!loaded) return no('not-ready')
    if (starting) return no('in-manage')
    if (!job) return null
    const phase = phaseOf(job)
    if (phase === 'running' || phase === 'stopped' || (phase === 'counting' && job.op.kind === 'rename')) return no('in-manage')
    job.stop.abort()
    forget(job)
    return null
  }
  const begin = (at: Where, kind: Op['kind'], items: Named[], to: string | null): Job => {
    const op: Op = { v: 1, id: `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`, at: Date.now(), kind, conn: connOf(at.current), base: at.base, rev: at.rev, path: at.path, items, to, step: 'count', files: [], fail: null, result: null }
    job = makeJob(op)
    log.info('manage.started', { op: op.id, kind, path: at.path, items: items.length, first: items[0]!.name, to })
    changed()
    return job
  }
  const transfers = (at: Where, targets: Target[]) => targets.reduce((n, t) => n + deps.using(at.current.conn, t), 0)
  /** 开始前要查一查的，查的时候不让别的插进来。 */
  const guarded = async (run: () => Promise<ManageAnswer>): Promise<ManageAnswer> => {
    const full = makeRoom()
    if (full) return full
    starting = true
    try {
      return await run()
    } catch (e) {
      log.error('manage.not_started', { error: describeError(e) })
      return { ok: false, fail: failOf(e) }
    } finally {
      starting = false
    }
  }
  const taken = async (o: Objects, key: string) => {
    const [a, b] = await Promise.all([o.stat(key), o.any(`${key}/`)])
    return a !== null || b
  }
  const quick = async (at: Where): Promise<{ o: Objects; close: () => void }> => {
    const secret = await deps.secretOf(at.current.ref)
    if (secret === null) throw new Stop({ kind: 'no-secret' })
    const s3 = deps.connect(connOf(at.current), secret)
    return { o: objects(s3, at.base), close: () => s3.close() }
  }

  const state = (): ManageView | null => {
    if (!job) return null
    const { op, counted, removed, partial } = job
    let bytes = 0
    let done = 0
    if (op.step === 'copy') for (const f of op.files) if (f.to) { bytes += f.size; if (isFile(f.key)) done++ }
    if (op.step === 'delete' || op.step === 'sweep') done = removed
    for (const n of partial.values()) bytes += n
    const part = op.step === 'copy' && counted.bytes > 0 ? bytes / counted.bytes : counted.files > 0 ? done / counted.files : 0
    return {
      id: op.id, kind: op.kind, phase: phaseOf(job), step: op.step, rev: op.rev, path: op.path, items: op.items.slice(0, 3), count: op.items.length, to: op.to,
      files: counted.files, bytes: counted.bytes, done, percent: Math.min(99, Math.floor(part * 100)), fail: op.fail, result: op.result
    }
  }

  return {
    load() {
      loaded = true
      let text: string
      try {
        text = fs.readFileSync(file, 'utf8')
      } catch (e) {
        if (errorCode(e) !== 'ENOENT') log.error('manage.unreadable', { file, error: describeError(e) })
        return
      }
      try {
        const [first, ...rest] = text.split('\n')
        const op = JSON.parse(first!) as Op
        if (op.v !== 1 || !Array.isArray(op.files)) throw new Error('开头不认识')
        const j = makeJob(op)
        for (const [n, line] of rest.entries()) {
          if (line === '') continue
          try { apply(j, JSON.parse(line) as Entry) } catch (e) { log.warn('manage.line_dropped', { line: n + 2, error: describeError(e) }); break }
        }
        recount(j)
        if (!op.result && !op.fail) op.fail = { kind: 'interrupted' }
        job = j
        save(op)
        if (j.removed > 0) fs.appendFileSync(file, JSON.stringify({ removed: j.removed }) + '\n')
        log.warn('manage.loaded', { op: op.id, kind: op.kind, step: op.step, files: op.files.length, copied: op.files.filter((f) => f.to).length, removed: j.removed, fail: op.fail })
        changed()
      } catch (e) {
        log.error('manage.broken', { kept: `${file}.broken`, error: describeError(e) })
        try { fs.renameSync(file, `${file}.broken`) } catch (x) { log.warn('manage.keep_failed', { error: describeError(x) }) }
      }
    },

    async mkdir(at, name) {
      if (!loaded) return no('not-ready')
      const bad = badNewName(name)
      if (bad) return no('bad-name', { code: bad })
      const key = at.base + at.path + name
      if (isOdd(`${key}/`)) return no('odd-name')
      if (Buffer.byteLength(key) + 1 > MAX_KEY) return no('bad-name', { code: 'long' })
      if (busy(at.current.conn, `${key}/`)) return no('in-manage')
      try {
        const { o, close } = await quick(at)
        try {
          if (await taken(o, key)) return no('exists')
          await o.put(`${key}/`, Buffer.alloc(0), { mark: 'dir', type: 'application/x-directory', onlyNew: true })
        } finally { close() }
        log.info('manage.mkdir', { path: at.path, name })
        return { ok: true }
      } catch (e) {
        log.error('manage.mkdir_failed', { path: at.path, name, error: describeError(e) })
        return { ok: false, fail: failOf(e) }
      }
    },

    rename: (at, item, to) => guarded(async () => {
      const bad = badNewName(to)
      if (bad) return no('bad-name', { code: bad })
      const from: Target = { key: keyOf(at, item), folder: item.folder }
      const target: Target = { key: keyOf(at, { name: to, folder: item.folder }), folder: item.folder }
      if (oddItem(at, item)) return no('odd-name')
      if (to === item.name) return { ok: true }
      const n = transfers(at, [from, target])
      if (n > 0) return no('in-transfer', { count: n })
      const { o, close } = await quick(at)
      try {
        if (await taken(o, at.base + at.path + to)) return no('exists')
      } finally { close() }
      background('rename', renameAll(begin(at, 'rename', [item], to)))
      return { ok: true }
    }),

    count: (at, items) => guarded(async () => {
      if (items.length === 0) return no('gone')
      if (items.some((x) => oddItem(at, x))) return no('odd-name')
      const j = begin(at, 'delete', items, null)
      const n = transfers(at, targetsOf(j.op))
      if (n > 0) { forget(j); return no('in-transfer', { count: n }) }
      background('count', run(j, async (o) => {
        const found = await survey(o, targetsOf(j.op), { signal: j.stop.signal, onCount: (files, bytes) => { j.counted = { files, bytes }; changed() } })
        if (found.size === 0) throw new Stop({ kind: 'gone' })
        j.op.files = [...found].map(([key, s]): OpFile => ({ key, ...s }))
        recount(j)
        log.info('manage.counted', { op: j.op.id, ...j.counted, ms: Date.now() - j.op.at })
      }, async () => undefined))
      return { ok: true }
    }),

    async act(id, act) {
      const j = job
      if (!j || j.op.id !== id) return no('gone')
      const { op } = j
      const phase = phaseOf(j)
      log.info('manage.act', { op: id, act, phase, step: op.step })
      if (act === 'confirm' && phase === 'confirm') {
        const n = targetsOf(op).reduce((sum, t) => sum + deps.using(op.conn, t), 0)
        if (n > 0) { forget(j); return no('in-transfer', { count: n }) }
        op.step = 'delete'
        save(op)
        background('delete', removeAll(j))
      } else if (act === 'cancel') {
        if (op.step === 'count') { j.stop.abort(); forget(j) }
        else if (phase === 'running' && (op.step === 'delete' || op.step === 'copy')) j.stop.abort()
      } else if (act === 'resume' && phase === 'stopped' && !j.running) {
        note(j, { set: { fail: null } })
        background('resume', op.step === 'delete' ? removeAll(j) : op.step === 'undo' ? undoAll(j) : renameAll(j, true))
      } else if (act === 'undo' && phase === 'stopped' && op.step === 'copy' && !j.running) {
        note(j, { set: { fail: null } })
        background('undo', undoAll(j))
      } else if (act === 'dismiss' && (phase === 'ended' || phase === 'stopped') && !j.running) {
        if (phase === 'stopped') log.warn('manage.dropped', { op: id, step: op.step, files: op.files.length, copied: op.files.filter((f) => f.to).length, removed: j.removed })
        forget(j)
      } else return no('not-ready')
      changed()
      return { ok: true }
    },

    busy,
    pending: (ref) => !loaded || (job !== null && !job.op.result && job.op.conn.ref === ref),
    moved() { if (job && job.op.step === 'count' && job.op.kind === 'delete' && job.op.conn.ref !== deps.current()?.ref) { job.stop.abort(); forget(job) } },
    async drop(waitMs) {
      const j = job
      if (!j) return
      const until = Date.now() + waitMs
      const settled = () => new Promise<void>((ok) => {
        if (!j.running) return ok()
        const t = setTimeout(ok, Math.max(0, until - Date.now()))
        j.idle.push(() => { clearTimeout(t); ok() })
      })
      if (j.op.step === 'copy' && j.op.fail) { note(j, { set: { fail: null } }); background('undo', undoAll(j)) }
      else if (j.op.step !== 'sweep') j.stop.abort()
      await settled()
      if (job !== j) return
      if (!j.op.result) log.error('manage.left', { op: j.op.id, kind: j.op.kind, step: j.op.step, to: j.op.to, copied: j.op.files.filter((f) => f.to).length, removed: j.removed })
      forget(j)
    },
    state,
    stop() {
      stopped = true
      clearTimeout(telling)
      job?.stop.abort()
      link?.s3.close()
    }
  }

  function busy(at: { endpoint: string; bucket: string }, key: string, around = false): boolean {
    if (!job || job.op.result || (job.op.step === 'count' && job.op.kind === 'delete')) return false
    const { op } = job
    if (op.conn.endpoint !== at.endpoint || op.conn.bucket !== at.bucket) return false
    const roots = [...targetsOf(op).map((t) => t.key), ...(op.to === null ? [] : [newRoot(op)])]
    return roots.some((r) => key === r || (r.endsWith('/') && key.startsWith(r)) || (around && r.startsWith(key)))
  }
}
