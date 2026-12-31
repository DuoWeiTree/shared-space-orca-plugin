// 改名和删除的画面：数、确认、正在做、停在半路、做完有话说。都画在列表上方或那一行下面。
import type { ManageView } from '../protocol.ts'
import { T } from '../i18n/index.ts'
import { manageFailText } from './copy.ts'
import { count, esc, formatSize, shownName } from './format.ts'

export const subject = (v: Pick<ManageView, 'items' | 'count'>): string => (v.count === 1 ? shownName(v.items[0]!.name) : T.files.picked(count(v.count)))

type Btn = [act: string, text: string, cls?: string]
function bar(tone: 'danger' | 'busy' | 'warn', id: string, msg: string, buttons: Btn[]): string {
  return `
    <div class="inline-confirm-bar ${tone}" role="${tone === 'danger' ? 'alertdialog' : 'status'}" ${tone === 'danger' ? `aria-label="${T.manage.confirmLabel}"` : ''}>
      <div class="inline-confirm-msg tabular">${msg}</div>
      ${buttons.length === 0 ? '' : `<div class="inline-confirm-btns">${buttons.map(([act, text, cls = 'btn-ghost']) => `<button type="button" class="btn ${cls} btn-xs" data-act="manage" data-how="${act}" data-id="${id}">${text}</button>`).join('')}</div>`}
    </div>`
}
const spin = '<span class="spinner" style="width:11px;height:11px;display:inline-block;vertical-align:-1px;margin-right:6px"></span>'
const track = (percent: number) => `<span class="progress-track"><span class="progress-fill" style="display:block;width:${percent}%"></span></span>`

export function manageHtml(v: ManageView, bucket: string): string {
  const t = T.manage
  const strong = (s: string) => `<strong>${esc(s)}</strong>`
  const what = strong(subject(v))
  const to = v.to === null ? '' : strong(v.to)
  const why = v.fail ? esc(manageFailText(v.fail, bucket)) : ''
  const folder = v.items[0]!.folder

  if (v.phase === 'counting') return v.kind === 'delete'
    ? bar('busy', v.id, spin + (v.count === 1 && !folder ? t.looking(what) : v.files > 0 ? t.countingSoFar(what, count(v.files)) : t.counting(what)), [['cancel', T.btn.cancel]])
    : bar('busy', v.id, spin + (v.files > 0 ? t.tallyingSoFar(what, count(v.files)) : t.tallying(what)), [['cancel', T.btn.cancel]])

  if (v.phase === 'confirm') {
    const size = formatSize(v.bytes)
    const names = v.count === 1 ? '' : `<span class="names">${v.items.map((x) => T.quoted(esc(shownName(x.name)))).join(t.between)}${v.count > v.items.length ? t.andMore : ''}</span>`
    const ask = v.count === 1 && !folder ? t.askFile(what, size) : v.files === 0 ? t.askEmpty(what)
      : (v.count === 1 ? t.askFolder : t.askMany)(what, strong(t.nFiles(count(v.files))), size)
    return bar('danger', v.id, ask + names, [['confirm', T.manage.confirmLabel, 'btn-danger'], ['cancel', T.btn.cancel]])
  }

  if (v.phase === 'running') {
    const n = v.files > 0 ? t.progress(count(Math.min(v.done, v.files)), count(v.files)) : ''
    if (v.step === 'delete') return bar('busy', v.id, spin + t.deleting(what, n) + track(v.percent), [['cancel', t.stop]])
    if (v.step === 'copy') return bar('busy', v.id, spin + t.renaming(what, to, folder ? n : `${v.percent}%`) + track(v.percent), [['cancel', T.btn.cancel]])
    if (v.step === 'sweep') return bar('busy', v.id, spin + t.sweeping(to, folder ? n : '') + track(v.percent), [])
    return bar('busy', v.id, spin + t.undoing(what), [])
  }

  if (v.phase === 'stopped') {
    const n = t.ofFiles(count(v.done), count(v.files))
    const because = v.fail?.kind === 'mismatch' || !v.fail?.name || v.fail.kind === 'odd-name' ? t.because(why) : t.becauseAt(why, esc(v.fail.name))
    if (v.step === 'delete') return bar('warn', v.id, t.deleteStopped(what, n) + because, [['resume', t.keepDeleting, 'btn-secondary'], ['dismiss', t.stopDeleting]])
    if (v.step === 'copy') return bar('warn', v.id, t.renameStopped(what, to, n) + because, [['resume', t.keepRenaming, 'btn-secondary'], ['undo', t.undo]])
    if (v.step === 'sweep') return bar('warn', v.id, t.sweepStopped(what, to, n) + because, [['resume', t.keepDeleting, 'btn-secondary'], ['dismiss', t.leave]])
    return bar('warn', v.id, t.undoStopped(what, to) + because, [['resume', t.keepUndoing, 'btn-secondary'], ['dismiss', t.leave]])
  }

  const r = v.result!
  const names = r.leftNames.map((x) => `<span class="names">${esc(x.name)}${T.colon}${esc(manageFailText(x.fail, bucket))}</span>`).join('') + (r.left > r.leftNames.length && r.leftNames.length > 0 ? `<span class="names">${t.namesCut}</span>` : '')
  const ok: Btn[] = [['dismiss', T.btn.gotIt, 'btn-secondary']]
  if (r.undone) return bar('warn', v.id, t.undone(what) + (r.left > 0 ? t.copiesLeft(to, count(r.left)) : '') + (r.moved > 0 ? t.copiesKept(to, count(r.moved)) : '') + names, ok)
  if (v.kind === 'rename') return bar('warn', v.id, t.renamed(to) + (r.left > 0 ? t.oldLeft(what, count(r.left)) : '') + (r.moved > 0 ? t.oldKept(what, count(r.moved)) : '') + names, ok)
  const gone = r.left > 0 ? (r.cancelled ? t.haltedLeft : t.deletedLeft)(what, count(r.done), count(r.left)) : (r.cancelled ? t.halted : t.deleted)(what, count(r.done))
  return bar('warn', v.id, gone + (r.moved > 0 ? t.newKept(count(r.moved)) : '') + names, ok)
}

/** 断开连接前要说的话。 */
export const changingText = (v: ManageView | null): string =>
  !v || (v.phase !== 'running' && v.phase !== 'stopped') ? ''
    : v.kind === 'delete' ? T.manage.beforeCut.delete
    : v.step === 'sweep' ? T.manage.beforeCut.sweep : T.manage.beforeCut.rename
