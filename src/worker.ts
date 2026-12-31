// 后台进程的入口：只做接线，具体的事都在 src/worker/ 里。
import dns from 'node:dns'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ROOT, type ConnState, type ListAnswer, type ListPage, type ManageAnswer, type TransferState, type UiState } from './protocol.ts'
import { createCommands } from './worker/agent/commands.ts'
import { serveAgent } from './worker/agent/server.ts'
import { SKILL } from './worker/agent/skill-link.ts'
import { createSkill } from './worker/agent/skill.ts'
import { createConfig } from './worker/config.ts'
import { createConnection, toFail } from './worker/connection.ts'
import { createLanguage, systemLocale } from './worker/language.ts'
import { createLog, describeError, errorCode } from './worker/log.ts'
import { createManager, type Where } from './worker/manage/manager.ts'
import { createRouter, readSystemProxy, type ProxySettings } from './worker/net/route.ts'
import { createS3, type Listing } from './worker/s3/client.ts'
import { createStatusItem } from './worker/status-bar.ts'
import { findDownloads } from './worker/system/downloads.ts'
import { pick, sweepPicks } from './worker/system/picker.ts'
import { failed, run } from './worker/system/run.ts'
import { createEngine, type Current } from './worker/transfer/engine.ts'
import { createInbox } from './worker/transfer/inbox.ts'
import { readVersion } from './worker/version.ts'

const PAGE = 1000
/** 回给面板的一条消息最多 1 MiB，留点余量。 */
const ANSWER_LIMIT = 900_000
/** 推给面板的一条消息最多 256 KiB，留点余量。 */
const POST_LIMIT = 240_000
const STATUS_EVERY = 1_000
/** 断开前等分段清理多久；密钥要马上删，不能一直等。 */
const DROP_WAIT = 5_000
const REMEMBERED_FOLDERS = 20
const PROXY_TTL = 60_000
const ALIVE_EVERY = 5 * 60_000
/** 选择窗口开了这么久还没结果就记一条，之后隔一阵再记。 */
const PICK_SLOW = 60_000
const PICK_REMIND = 10 * 60_000

const freshUi = (): UiState => ({ path: '', sortBy: 'name', sortDir: 'asc', filter: '', draft: null, keyNoticeSeen: false })

let stop: (() => Promise<void>) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const dataDir = process.env.SHARED_SPACE_ORCA_HOME || path.join(os.homedir(), '.shared-space-orca')
  const log = createLog({ dir: path.join(dataDir, 'logs'), echo: (line) => orca.log(line) })
  const version = readVersion(log) // 启动时读一次：更新换了文件，也还是正在跑的这一版
  log.info('worker.start', { version, pid: process.pid, node: process.versions.node, bun: process.versions.bun, platform: `${os.platform()} ${os.release()}`, dataDir, granted: orca.grantedCapabilities })

  const language = createLanguage({
    dir: dataDir, log, system: () => systemLocale(process.env, process.platform),
    onChange: () => { orca.panels.post('language.changed', { language: language.get(), saved: language.saved() }); showStatus() }
  })

  // ---------- 代理 ----------
  let proxyCache: { at: number; settings: Promise<ProxySettings> } | null = null
  let lastProxy = ''
  const readProxy = async () => {
    const s = await readSystemProxy({
      platform: process.platform, env: process.env,
      run: async (cmd, args) => {
        const r = await run(cmd, args, { timeoutMs: 5_000, log })
        if (r.code !== 0) throw failed(cmd, r)
        return r.stdout
      }
    })
    const hostOf = (u?: string) => (u ? new URL(u).host : null) // 代理地址里可能有口令，只记主机
    const summary = { from: s.from, http: hostOf(s.http), https: hostOf(s.https), bypass: s.bypass.length, note: s.note }
    if (JSON.stringify(summary) !== lastProxy) {
      lastProxy = JSON.stringify(summary)
      log[s.note ? 'warn' : 'info']('proxy.settings', summary)
    }
    return s
  }
  const proxy = () => {
    if (!proxyCache || Date.now() - proxyCache.at > PROXY_TTL) proxyCache = { at: Date.now(), settings: readProxy() }
    return proxyCache.settings
  }
  const lookup = async (host: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_ok, no) => { timer = setTimeout(() => no(Object.assign(new Error(`解析 ${host} 太久`), { code: 'SS_DNS_TIMEOUT' })), 5_000) })
    try {
      return (await Promise.race([dns.promises.lookup(host, { all: true }), late])).map((a) => a.address)
    } finally {
      clearTimeout(timer)
    }
  }

  // ---------- 连接 ----------
  const { secrets } = orca
  const protection = async () => (await orca.host.call('secrets.protection')).status
  const remembered = new Map<string, ListPage>()
  let ui = freshUi()
  const system = { platform: process.platform, env: process.env, run, log }
  const pickDir = path.join(dataDir, 'picker')
  sweepPicks(pickDir, log)
  const inUse = (ref: string) => engine.pending(ref) || manager.pending(ref)
  const makeS3 = (conn: { endpoint: string; bucket: string; accessKey: string; region: string }, secretKey: string) =>
    createS3({ endpoint: conn.endpoint, bucket: conn.bucket, accessKey: conn.accessKey, region: conn.region, secretKey, router: createRouter({ lookup, proxy }), log })

  // ---------- 状态栏 ----------
  const statusItem = createStatusItem()
  let shown = ''
  let shownAt = 0
  let showing: ReturnType<typeof setTimeout> | undefined
  const showStatus = () => {
    showing ??= setTimeout(() => {
      showing = undefined
      const item = statusItem(connection.state(), engine.state(), manager.state())
      if (JSON.stringify(item) === shown) return
      shown = JSON.stringify(item)
      shownAt = Date.now()
      orca.host.call('statusBar.update', item).catch((e: unknown) => log.warn('status_bar.failed', { error: describeError(e) }))
    }, Math.max(0, shownAt + STATUS_EVERY - Date.now()))
  }

  const config = createConfig({
    dir: dataDir, log, inUse,
    secrets: {
      protection,
      get: async (k) => (await secrets.get(k)) ?? null,
      set: async (k, v) => { await secrets.set(k, v) },
      delete: async (k) => { await secrets.delete(k) }
    }
  })
  let phase: ConnState['phase'] | null = null
  let rev = -1
  const connection = createConnection({
    log, config, makeS3,
    onChange: (state) => {
      orca.panels.post('conn.changed', { ...state, version })
      showStatus()
      const fresh = state.phase === 'connected' && (phase !== 'connected' || rev !== state.rev)
      phase = state.phase
      rev = state.rev
      if (!fresh) return
      engine.nudge() // 刚连上：等着的任务马上接着传
      manager.moved()
    }
  })

  // ---------- 传输 ----------
  const currentOf = (): Current | null => {
    const a = connection.active()
    return a && { ref: a.ref, conn: a.conn }
  }
  const dropKey = (what: string, done: Promise<void>) => { done.catch((e: unknown) => log.error(what, { error: describeError(e) })) }
  const idleKey = (ref: string) => { if (!inUse(ref)) dropKey('secret.release_failed', config.release(ref)) }
  let picking: AbortController | null = null
  const transfers = (): TransferState => {
    const s: TransferState = { ...engine.state(), picking: picking !== null }
    // 名字特别长的失败清单可能超过一条消息的上限，先减细节，再减已完成的。
    if (Buffer.byteLength(JSON.stringify(s)) > POST_LIMIT) s.tasks = s.tasks.map((t) => ({ ...t, failed: t.failed.slice(0, 1) }))
    while (s.tasks.length > 1 && Buffer.byteLength(JSON.stringify(s)) > POST_LIMIT) s.tasks = s.tasks.slice(Math.ceil(s.tasks.length / 4))
    return s
  }
  const tellTransfers = () => { orca.panels.post('transfer.changed', transfers()); showStatus() }
  const downloads = async () => {
    const found = await findDownloads({ ...system, home: os.homedir() })
    log.info('downloads.found', found)
    return found.dir
  }
  const engine = createEngine({
    dir: path.join(dataDir, 'transfer'), log, downloads,
    secretOf: config.secretOf, connect: makeS3, current: currentOf,
    onIdleKey: idleKey,
    onLoaded: () => {
      manager.load()
      dropKey('secret.tidy_failed', config.tidy())
      inbox.sweep()
    },
    onChange: tellTransfers
  })
  const manager = createManager({
    dir: path.join(dataDir, 'manage'), log, secretOf: config.secretOf, connect: makeS3, current: currentOf, using: engine.using, onIdleKey: idleKey,
    onChange: (view) => { orca.panels.post('manage.changed', view); showStatus() },
    onNote: (note) => orca.panels.post('manage.note', note)
  })
  const inbox = createInbox({ dir: path.join(dataDir, 'inbox'), engine, log })
  // 要在任务读进来以后：它要问哪些旧密钥还有任务在用。
  connection.start().catch((e: unknown) => log.error('worker.start_failed', { error: describeError(e) }))

  // ---------- 面板的请求 ----------
  let lastPanel: number | null = null
  const handle: typeof orca.panels.handle = (name: string, run: (input: never, ctx: never) => unknown) =>
    orca.panels.handle(name as string & {}, async (input, ctx) => {
      lastPanel = Date.now()
      try {
        return await run(input as never, ctx as never)
      } catch (e) {
        log.error('panel.request_failed', { name, error: describeError(e) })
        throw e
      }
    })

  handle('conn.get', (input) => {
    language.report(input?.locale)
    return { language: language.get(), languageSaved: language.saved(), version, state: connection.state(), ui, transfers: transfers(), manage: manager.state(), skill: skill.state() }
  })
  handle('language.set', (input) => ({ saved: language.set(input.language, input.locale) }))
  handle('conn.save', (input) => connection.save(input))
  handle('conn.retry', () => {
    proxyCache = null
    return connection.retry()
  })
  handle('conn.disconnect', async () => {
    await Promise.all([engine.drop(DROP_WAIT), manager.drop(DROP_WAIT)]) // 趁密钥还在，先把做到一半的清掉
    const answer = await connection.disconnect()
    remembered.clear()
    ui = freshUi()
    return answer
  })
  handle('ui.save', (next) => {
    ui = next
    return null
  })
  handle('files.list', async ({ rev, path: folder, token }): Promise<ListAnswer> => {
    const active = connection.active()
    if (!active || active.rev !== rev) return { ok: false, rev: active?.rev ?? connection.state().rev, fail: { kind: 'unknown', code: 'STALE' } }
    const id = `${rev}:${folder}`
    const offline = connection.state().phase === 'reconnecting'
    const old = token ? undefined : remembered.get(id)
    // 正在重连时不让人干等：看过的马上给旧内容，连上后面板会自己再读一次。
    if (offline && old) return { ok: true, page: { ...old, stale: true } }
    const fetchPage = async (max: number): Promise<ListPage> => {
      const r: Listing = await active.s3.listPage({ prefix: active.base + folder, max, quick: offline, ...(token ? { token } : {}) })
      return { rev, path: folder, folders: r.folders, files: r.files, next: r.next, stale: false }
    }
    try {
      let page = await fetchPage(PAGE)
      if (Buffer.byteLength(JSON.stringify(page)) > ANSWER_LIMIT) page = await fetchPage(PAGE / 4)
      if (!token) {
        remembered.delete(id)
        remembered.set(id, page)
        if (remembered.size > REMEMBERED_FOLDERS) remembered.delete(remembered.keys().next().value!)
      }
      return { ok: true, page }
    } catch (e) {
      const fail = toFail(e)
      if (fail.kind === 'unknown') log.error('files.list_failed', { folder, error: describeError(e) })
      connection.report(e, rev)
      return old && connection.state().phase === 'reconnecting' ? { ok: true, page: { ...old, stale: true } } : { ok: false, rev, fail }
    }
  })

  /** 面板说的是哪条连接上的哪个文件夹；连接已经换过就不做。 */
  const placeOf = ({ rev, path: folder }: { rev: number; path: string }) => {
    const active = connection.active()
    if (!active || active.rev !== rev) throw Object.assign(new Error('连接已经换过了'), { code: 'SS_STALE' })
    return { current: { ref: active.ref, conn: active.conn }, base: active.base + folder, label: folder.split('/').at(-2) ?? ROOT }
  }
  /** 正在改名或删除的文件夹，不往里传，也不从里面下载。 */
  const inManage = (current: Current, keys: string[], around = false) => {
    if (!keys.some((k) => manager.busy(current.conn, k, around))) return false
    log.warn('transfer.refused', { why: 'in-manage', keys: keys.slice(0, 5) })
    orca.panels.post('transfer.note', { kind: 'in-manage', count: 0 })
    return true
  }
  handle('transfer.pick', (input) => {
    const { current, base, label } = placeOf(input)
    if (picking && !input.again) { log.info('pick.still_open', { folder: input.folder }); return null }
    if (inManage(current, [base])) return null
    picking?.abort()
    const mine = picking = new AbortController()
    tellTransfers()
    const started = Date.now()
    const about = () => ({ folder: input.folder, ms: Date.now() - started })
    log.info('pick.start', { folder: input.folder, again: input.again === true })
    // 一直没有结果也要留痕：看不出是人还没选，还是卡住了。
    let waiting = setTimeout(function still() {
      log.warn('pick.waiting', about())
      waiting = setTimeout(still, PICK_REMIND)
    }, PICK_SLOW)
    // 人可能很久才选完，所以不让请求等着。
    void (async () => {
      let note: { kind: 'no-picker' | 'pick-failed' | 'cant-write' | 'no-path' | 'not-started' | 'picked'; count: number } | null = null
      let chosen: number | null = null
      try {
        const paths = await pick(input.folder, { ...system, dir: pickDir, signal: mine.signal })
        if (!mine.signal.aborted) {
          log.info('pick.done', { ...about(), count: paths?.length ?? null })
          if (paths?.length) {
            chosen = paths.length
            const place = placeOf(input)
            const keys = [base, ...paths.flatMap((p) => [base + path.basename(p), `${base}${path.basename(p)}/`])]
            if (!inManage(place.current, keys)) note = { kind: 'picked', count: await engine.addUpload({ current: place.current, to: base, label, paths }) }
          }
        }
      } catch (e) {
        const code = errorCode(e)
        if (!mine.signal.aborted) {
          log.error(chosen === null ? 'pick.failed' : 'pick.not_started', { ...about(), count: chosen, error: describeError(e) })
          note = { kind: chosen !== null ? 'not-started' : code === 'SS_NO_PICKER' ? 'no-picker' : code === 'SS_PICKER_NO_PATH' ? 'no-path' : code === 'SS_PICKER_DIR' ? 'cant-write' : 'pick-failed', count: 0 }
        }
      }
      clearTimeout(waiting)
      if (picking !== mine) return log.info('pick.replaced', about())
      picking = null
      tellTransfers()
      if (note) orca.panels.post('transfer.note', note)
    })()
    return null
  })
  handle('transfer.download', (input) => {
    const place = placeOf(input)
    if (inManage(place.current, input.items.map((x) => place.base + x.name + (x.folder ? '/' : '')), true)) return null
    engine.addDownload({ ...place, items: input.items })
    return null
  })
  handle('transfer.cancel', ({ id }) => { engine.cancel(id); return null })
  handle('transfer.retry', ({ id }) => ({ ok: engine.retry(id) }))
  handle('transfer.clear', ({ id }) => { engine.clear(id); return null })
  handle('transfer.resolve', (input) => { engine.resolve(input); return null })
  handle('drop.begin', (input) => {
    const { current, base, label } = placeOf(input)
    if (inManage(current, input.kind === 'many' ? [base] : [base, base + input.name, `${base}${input.name}/`])) throw Object.assign(new Error('这个文件夹正在改名或删除'), { code: 'SS_IN_MANAGE' })
    return { id: inbox.begin({ current, to: base, label, name: input.name, kind: input.kind, count: input.count, bytes: input.bytes }) }
  })
  handle('drop.items', ({ id, items }) => { inbox.items(id, items); return null })
  handle('drop.chunk', ({ id, seq, data }) => { inbox.chunk(id, seq, data); return null })
  handle('drop.end', ({ id, crc }) => { inbox.end(id, crc); return null })
  handle('drop.abort', ({ id }) => { inbox.abort(id); return null })

  // ---------- 新建、改名、删除 ----------
  const whereOf = (input: { rev: number; path: string }): Where | null => {
    const active = connection.active()
    if (!active || active.rev !== input.rev || (input.path !== '' && !input.path.endsWith('/'))) return null
    return { current: { ref: active.ref, conn: active.conn }, base: active.base, path: input.path, rev: input.rev }
  }
  const stale: ManageAnswer = { ok: false, fail: { kind: 'not-ready', code: 'STALE' } }
  handle('manage.mkdir', (input) => { const at = whereOf(input); return at ? manager.mkdir(at, input.name) : stale })
  handle('manage.rename', (input) => { const at = whereOf(input); return at ? manager.rename(at, input.item, input.to) : stale })
  handle('manage.count', (input) => { const at = whereOf(input); return at ? manager.count(at, input.items) : stale })
  handle('manage.act', ({ id, act }) => manager.act(id, act))

  // ---------- 给 AI 用的命令和技能 ----------
  const stopAgent = serveAgent({ dir: path.join(dataDir, 'agent'), log, run: createCommands({ connection, engine, log, platform: process.platform, busy: manager.busy, downloads }) })
  // 数据换了地方（测试、预览）时，技能也挂到那里面，不碰这台电脑真的技能文件夹。
  const skillHome = process.env.SHARED_SPACE_ORCA_HOME || os.homedir()
  const skill = createSkill({ source: path.resolve(import.meta.dirname, '../skills', SKILL), home: skillHome, dir: dataDir, log })
  skill.start() // 没有明确装过，什么都不放
  handle('skill.set', ({ install }) => {
    const now = skill.set(install === true)
    orca.panels.post('skill.changed', now)
    return now
  })

  // 用来证明没有面板请求时后台仍在运行。
  const started = Date.now()
  const alive = setInterval(() => {
    log.info('worker.alive', { pid: process.pid, uptimeS: Math.round((Date.now() - started) / 1000), sincePanelS: lastPanel === null ? null : Math.round((Date.now() - lastPanel) / 1000), phase: connection.state().phase })
  }, ALIVE_EVERY)

  stop = async () => {
    skill.stop() // 放最前面：Orca 最多等 2 秒，后面的出错也不能耽误它
    const answered = stopAgent() // 等着的命令马上得到答复；下面照样先停，不等它
    clearInterval(alive)
    clearTimeout(showing)
    picking?.abort()
    connection.stop()
    inbox.stop()
    engine.stop()
    manager.stop()
    log.info('worker.stop', { pid: process.pid, uptimeS: Math.round((Date.now() - started) / 1000) })
    await answered
  }
}

export async function deactivate(): Promise<void> {
  const last = stop
  stop = null
  await last?.()
}
