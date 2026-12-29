// 把插件自带的技能挂到 AI 工具共用的技能文件夹里，停的时候摘掉。只动自己挂的，别人的一律不碰。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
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

/** 挂上技能，返回摘掉它的函数。哪一处失败都只记日志，不影响插件别的功能。 */
export function hangSkill(o: { source: string; roots: string[]; /** 记着自己在哪里挂过什么，异常退出后靠它认领。 */ record: string; log: Log; symlink?: typeof fs.symlinkSync }): () => void {
  const { source, log } = o
  const symlink = o.symlink ?? fs.symlinkSync
  const readRecord = (): Record<string, string> => {
    try {
      return JSON.parse(fs.readFileSync(o.record, 'utf8')) as Record<string, string>
    } catch (e) {
      if (errorCode(e) !== 'ENOENT') log.warn('skill.record_unreadable', { file: o.record, error: describeError(e) })
      return {}
    }
  }
  const remember = (at: string, what: string | null) => {
    const all = readRecord()
    if (what === null) delete all[at]
    else all[at] = what
    fs.mkdirSync(path.dirname(o.record), { recursive: true, mode: 0o700 })
    fs.writeFileSync(`${o.record}.new`, JSON.stringify(all), { mode: 0o600 })
    fs.renameSync(`${o.record}.new`, o.record)
  }

  if (!fs.existsSync(path.join(source, 'SKILL.md'))) {
    log.error('skill.source_missing', { source, code: 'SS_SKILL_MISSING' })
    return () => {}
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
      fs.mkdirSync(root, { recursive: true })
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
        continue
      }
      if (found.kind === 'link') fs.unlinkSync(at)
      if (found.kind === 'copy' && !removeCopy(at, found.files)) {
        log.warn('skill.left', { at, code: 'SS_SKILL_NOT_EMPTY' })
        continue
      }
      const how = place(at)
      log.info(stale ? 'skill.replaced' : 'skill.hung', { at, how, source, ...(found.kind === 'link' ? { was: found.target } : {}) })
    } catch (e) {
      log.error('skill.hang_failed', { at, error: describeError(e) })
    }
  }

  return () => {
    for (const [at, what] of hung) {
      try {
        const now = look(at)
        const mine = (now.kind === 'link' && same(now.target, what)) || (now.kind === 'copy' && now.id === what)
        if (now.kind === 'none') log.info('skill.gone', { at })
        else if (!mine) log.warn('skill.left', { at, code: 'SS_SKILL_TAKEN', found: now.kind })
        else if (now.kind === 'link') { fs.unlinkSync(at); log.info('skill.unhung', { at, how: 'link' }) }
        else if (now.kind === 'copy') {
          if (removeCopy(at, now.files)) log.info('skill.unhung', { at, how: 'copy' })
          else log.warn('skill.left', { at, code: 'SS_SKILL_NOT_EMPTY' })
        }
        if (now.kind === 'none' || mine) remember(at, null)
      } catch (e) {
        log.error('skill.unhang_failed', { at, error: describeError(e) })
      }
    }
    hung.clear()
  }
}
