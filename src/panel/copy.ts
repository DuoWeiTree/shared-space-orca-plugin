// 每种失败怎么跟用户说。只说人话，不出现状态码和术语；错误码在日志里。字在 ../i18n/ 里。
import { T } from '../i18n/index.ts'
import type { Fail, FailKind, ManageFail, ManageFailKind, SkillFail, TransferFail, TransferFailKind } from '../protocol.ts'
import { count, formatSize } from './format.ts'
import type { IconName } from './icons.ts'

export type FailText = {
  /** 顶部小胶囊 */ badge: string
  title: string
  desc: string
  /** 填写设置时的一句话，不带句号 */ short: string
  tone: 'warn' | 'danger'
  icon: IconName
}

const WARN: ReadonlySet<FailKind> = new Set(['dns', 'refused', 'timeout', 'network', 'proxy', 'server'])
const LOCK: ReadonlySet<FailKind> = new Set(['denied', 'no-secret'])

export function failText({ kind }: Fail, bucket: string): FailText {
  const [badge, title, desc, short] = kind === 'bucket' ? T.fail.bucket(bucket) : T.fail[kind]
  return { badge, title, desc, short, ...(WARN.has(kind) ? { tone: 'warn', icon: 'wifiOffLg' } : { tone: 'danger', icon: LOCK.has(kind) ? 'lockLg' : 'alertLg' }) }
}

/** 传输失败时清单里的一句话，不带句号。 */
export function transferFailText(fail: TransferFail, bucket: string, dir: 'up' | 'down'): string {
  const t = T.transferFail
  const own: Partial<Record<TransferFailKind, string>> = {
    gone: t.gone,
    'source-gone': t.sourceGone,
    'source-busy': t.sourceBusy,
    'source-locked': t.sourceLocked,
    changing: t.changing,
    'no-space': fail.short ? t.noSpaceBy(formatSize(fail.short)) : t.noSpace,
    'no-write': t.noWrite,
    'too-long': t.tooLong,
    unread: t.unread,
    denied: dir === 'up' ? t.deniedUp : t.deniedDown,
    server: t.server,
    unknown: t.unknown
  }
  return own[fail.kind] ?? failText(fail as Fail, bucket).short
}

/** 新建、改名、删除做不成时的一句话，不带句号。 */
export function manageFailText(fail: ManageFail, bucket: string): string {
  const t = T.manageFail
  const own: Partial<Record<ManageFailKind, string>> = {
    exists: t.exists,
    gone: t.gone,
    changed: t.changed,
    mismatch: fail.name ? t.mismatchAt(fail.name) : t.mismatch,
    'odd-name': fail.name ? t.oddNameAt(fail.name) : t.oddName,
    'bad-name': fail.name ? t.longPath(fail.name) : (t.badNames as Record<string, string>)[fail.code ?? ''] ?? t.badName,
    'too-many': t.tooMany(count(fail.count ?? 0)),
    'in-transfer': t.inTransfer(fail.count ?? 1),
    'in-manage': t.inManage,
    interrupted: t.interrupted,
    'not-ready': t.notReady,
    denied: t.denied,
    timeout: t.timeout,
    network: t.network,
    server: t.server,
    unknown: t.unknown
  }
  return own[fail.kind] ?? failText(fail as Fail, bucket).short
}

/** AI 技能的某个位置没装上或没移除，为什么。 */
export function skillFailText({ kind, code }: SkillFail): string {
  const t = T.skill
  if (kind === 'taken') return t.taken
  if (kind === 'not-empty') return t.notEmpty
  if (kind === 'source') return t.source
  const why = code === 'EACCES' || code === 'EPERM' ? t.why.denied : code === 'ENOSPC' ? t.why.full : code === 'EROFS' ? t.why.readonly : code === 'EEXIST' || code === 'ENOTDIR' ? t.why.blocked : code ? t.why.code(code) : t.why.unknown
  return kind === 'write' ? t.cantWrite(why) : t.cantRemove(why)
}
