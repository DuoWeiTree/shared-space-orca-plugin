// 把插件自带的技能挂到 AI 工具共用的技能文件夹里，停的时候摘掉。只动自己挂的，别人的一律不碰。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SkillFail } from '../../protocol.ts'
import { describeError, errorCode, type Log } from '../log.ts'

export const SKILL = 'orca-shared-space'
/** 复制出来的那份里放一张清单，靠它认出是自己的，也靠它知道该删哪些文件。 */
const MARK = '.shared-space-copy.json'

type Found = { kind: 'none' } | { kind: 'link'; target: string } | { kind: 'copy'; id: string; files: string[] } | { kind: 'other' }

/** Windows 的目录联接读回来可能带前缀和末尾的斜杠，大小写也不可靠。 */
const same = (a: string, b: string) => {
  const tidy = (p: string) => { const full = path.resolve(p.replace(/^\\\\\?\\/, '')); return process.platform === 'win32' ? full.toLowerCase() : full }
  return tidy(a) === tidy(b)
}

function look(at: string): Found {
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(at)
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return { kind: 'none' }
    throw e
  }
  if (stat.isSymbolicLink()) return { kind: 'link', target: path.resolve(path.dirname(at), fs.readlinkSync(at)) }
  if (!stat.isDirectory()) return { kind: 'other' }
  try {
    const mark = JSON.parse(fs.readFileSync(path.join(at, MARK), 'utf8')) as { id: string; files: string[] }
    return { kind: 'copy', id: mark.id, files: mark.files }
  } catch {
    return { kind: 'other' } // 没有清单或读不懂，就不是我们的；调用方会记下来
  }
}

/** 删掉复制出来的文件，再删空了的文件夹。有别人放进来的东西就留着，返回 false。 */
function removeCopy(at: string, files: string[]): boolean {
  const inside = [...files, MARK].filter((f) => !path.isAbsolute(f) && !f.split(/[\\/]/).includes('..'))
  for (const f of inside) fs.rmSync(path.join(at, f), { force: true })
  const folders = new Set(['.'])
  for (const f of inside) for (let d = path.dirname(f); d !== '.'; d = path.dirname(d)) folders.add(d)
  let clean = true
  for (const d of [...folders].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(path.join(at, d))
    } catch (e) {
      if (!['ENOTEMPTY', 'EEXIST'].includes(errorCode(e) ?? '')) throw e
      clean = false
    }
  }
  return clean
}

export type Hung = {
  /** 没挂上的位置和原因。 */
  fails: Map<string, SkillFail>
  off: () => void
}

/** 记着自己在哪里挂过什么，异常退出后靠它认领。值是链接的目标、复制的编号，或 DIR：为了挂技能新建的文件夹。 */
function book(file: string, log: Log) {
  const read = (): Record<string, string> => {
    try {
      const got = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string> | null
      if (!got || typeof got !== 'object' || Array.isArray(got)) throw Object.assign(new Error('记录不是一张表'), { code: 'SS_BAD_RECORD' })
      return got
    } catch (e) {
      if (errorCode(e) !== 'ENOENT') log.warn('skill.record_unreadable', { file, error: describeError(e) })
      return {}
    }
  }
  const remember = (at: string, what: string | null) => {
    const all = read()
    if (what === null) delete all[at]
    else all[at] = what
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(`${file}.new`, JSON.stringify(all), { mode: 0o600 })
    fs.renameSync(`${file}.new`, file)
  }
  return { read, remember }
}
const DIR = 'dir'

/** 摘掉挂过的；每一处都先核对还是不是自己的。返回没摘掉的。 */
function takeDown(hung: Iterable<[string, string]>, { read, remember }: ReturnType<typeof book>, log: Log): Map<string, SkillFail> {
  const fails = new Map<string, SkillFail>()
  for (const [at, what] of hung) {
    try {
      const now = look(at)
      const mine = (now.kind === 'link' && same(now.target, what)) || (now.kind === 'copy' && now.id === what)
      if (now.kind === 'none') log.info('skill.gone', { at })
      else if (!mine) log.warn('skill.left', { at, code: 'SS_SKILL_TAKEN', found: now.kind })
      else if (now.kind === 'link') { fs.unlinkSync(at); log.info('skill.unhung', { at, how: 'link' }) }
      else if (now.kind === 'copy') {
        if (removeCopy(at, now.files)) log.info('skill.unhung', { at, how: 'copy' })
        else {
          log.warn('skill.left', { at, code: 'SS_SKILL_NOT_EMPTY' })
          fails.set(at, { kind: 'not-empty' })
        }
      }
      if (now.kind === 'none' || mine) remember(at, null)
    } catch (e) {
      log.error('skill.unhang_failed', { at, error: describeError(e) })
      fails.set(at, { kind: 'remove', code: errorCode(e) ?? '' })
    }
  }
  // 自己新建的文件夹空了就一起收走；里面有别人的东西就留着。
  const made = Object.entries(read()).filter(([, what]) => what === DIR).map(([at]) => at).sort((a, b) => b.length - a.length)
  for (const at of made) {
    try {
      fs.rmdirSync(at)
      remember(at, null)
      log.info('skill.folder_removed', { at })
    } catch (e) {
      const code = errorCode(e) ?? ''
      try { if (code === 'ENOENT') remember(at, null) } catch (x) { log.warn('skill.record_failed', { at, error: describeError(x) }) }
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code)) log.warn('skill.folder_left', { at, error: describeError(e) })
    }
  }
  return fails
}

/** 把以前挂过、还记着的都摘掉。 */
export function sweepSkill(o: { record: string; log: Log }): Map<string, SkillFail> {
  const records = book(o.record, o.log)
  const all = Object.entries(records.read()).filter(([, what]) => what !== DIR)
  const fails = takeDown(all, records, o.log)
  // 已经被别人换掉的不再记着，免得每次启动都查一遍。
  for (const [at] of all) if (!fails.has(at) && records.read()[at] !== undefined) records.remember(at, null)
  return fails
}

/** 挂上技能。哪一处失败都只记下来，不影响别处，也不影响插件别的功能。 */
export function hangSkill(o: { source: string; roots: string[]; record: string; log: Log; symlink?: typeof fs.symlinkSync }): Hung {
  const { source, log } = o
  const symlink = o.symlink ?? fs.symlinkSync
  const records = book(o.record, log)
  const { read: readRecord, remember } = records
  const fails = new Map<string, SkillFail>()

  if (!fs.existsSync(path.join(source, 'SKILL.md'))) {
    log.error('skill.source_missing', { source, code: 'SS_SKILL_MISSING' })
    return { fails: new Map(o.roots.map((r) => [path.join(r, SKILL), { kind: 'source' }])), off: () => {} }
  }

  /** 位置 → 自己挂的是什么：链接记目标，复制记编号。 */
  const hung = new Map<string, string>()
  const place = (at: string): 'link' | 'copy' => {
    remember(at, source) // 先记再建：建完没来得及记就退出的话，下次会认不出来
    try {
      symlink(source, at, 'junction') // Windows 上是目录联接，不需要管理员；其他系统忽略这个参数
      hung.set(at, source)
      return 'link'
    } catch (e) {
      if (errorCode(e) === 'EEXIST') throw e
      log.warn('skill.link_refused', { at, error: describeError(e) })
    }
    const id = `copy:${randomBytes(8).toString('hex')}`
    const files = fs.readdirSync(source, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => path.relative(source, path.join(f.parentPath, f.name)))
    remember(at, id)
    fs.mkdirSync(at)
    fs.writeFileSync(path.join(at, MARK), JSON.stringify({ id, files }))
    hung.set(at, id)
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(at, f)), { recursive: true })
      fs.copyFileSync(path.join(source, f), path.join(at, f))
    }
    return 'copy'
  }

  const known = readRecord()
  for (const root of o.roots) {
    const at = path.join(root, SKILL)
    try {
      const top = fs.mkdirSync(root, { recursive: true }) // 新建了的话，是最外面那一层
      if (top !== undefined) for (let d = root; d.length >= top.length; d = path.dirname(d)) remember(d, DIR)
      const found = look(at)
      if (found.kind === 'link' && same(found.target, source)) {
        remember(at, source)
        hung.set(at, source)
        log.info('skill.already', { at })
        continue
      }
      const stale = (found.kind === 'link' && known[at] !== undefined && same(found.target, known[at])) || (found.kind === 'copy' && found.id === known[at])
      if (found.kind !== 'none' && !stale) {
        log.warn('skill.skipped', { at, code: 'SS_SKILL_TAKEN', found: found.kind, ...(found.kind === 'link' ? { target: found.target } : {}) })
        fails.set(at, { kind: 'taken' })
        continue
      }
      if (found.kind === 'link') fs.unlinkSync(at)
      if (found.kind === 'copy' && !removeCopy(at, found.files)) {
        log.warn('skill.left', { at, code: 'SS_SKILL_NOT_EMPTY' })
        fails.set(at, { kind: 'not-empty' })
        continue
      }
      const how = place(at)
      log.info(stale ? 'skill.replaced' : 'skill.hung', { at, how, source, ...(found.kind === 'link' ? { was: found.target } : {}) })
    } catch (e) {
      log.error('skill.hang_failed', { at, error: describeError(e) })
      fails.set(at, { kind: 'write', code: errorCode(e) ?? '' })
    }
  }

  return { fails, off: () => { takeDown(hung, records, log); hung.clear() } }
}
