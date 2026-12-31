// 传输部分的画面：底部停靠条、重名卡、拖放提示、文件较大的提示。
import type { Conflict, TransferFail, TransferState, TransferView } from '../protocol.ts'
import type { Batch } from '../batch.ts'
import { T } from '../i18n/index.ts'
import { transferFailText } from './copy.ts'
import { count, esc, formatSize, formatTime, placeName } from './format.ts'
import { ICONS } from './icons.ts'

export const nameOf = (t: TransferView) => (t.kind !== 'many' ? t.name : t.files > 0 ? T.transfer.many(t.name, count(t.files)) : T.transfer.manySome(t.name))
const percentOf = (t: TransferView) => (t.total > 0 ? Math.min(99, Math.floor((t.bytes / t.total) * 100)) : 0)

function dockLabel(b: Batch, tasks: TransferView[], conflicts: number): { text: string; tone: '' | 'ok' | 'danger' | 'warn'; busy: boolean } {
  const failed = tasks.filter((t) => t.status === 'failed')
  const more = (text: string) => (failed.length ? T.transfer.withFailed(text, failed.length) : text)
  const { live } = b
  if (live.length > 0) {
    const every = (...s: TransferView['status'][]) => live.every((t) => s.includes(t.status))
    if (live.some((t) => t.status === 'reading')) return { text: T.transfer.reading, tone: '', busy: true }
    if (every('ask')) return { text: more(T.transfer.asking(conflicts)), tone: 'warn', busy: false }
    if (every('need-key')) return { text: T.transfer.needKey(live.length), tone: 'warn', busy: false }
    if (every('offline', 'need-key')) return { text: T.transfer.offline(live.length), tone: 'warn', busy: false }
    return { text: more(T.transfer.running(live.length, b.all.length)), tone: '', busy: true }
  }
  const done = tasks.length - failed.length
  if (failed.length === 0) return { text: T.transfer.done(done), tone: 'ok', busy: false }
  const denied = failed.every((t) => t.fail?.kind === 'denied')
  const text = denied ? T.transfer.denied(failed.length) : T.transfer.failed(failed.length)
  return { text: done ? T.transfer.withDone(text, done) : text, tone: 'danger', busy: false }
}

const COLOR = { '': 'var(--accent)', ok: 'var(--ok)', danger: 'var(--danger)', warn: 'var(--warn)' }

function itemHtml(t: TransferView, bucket: string): string {
  const failed = t.status === 'failed'
  const denied = failed && t.fail?.kind === 'denied'
  const pct = percentOf(t)
  const why = (f: TransferFail) => transferFailText(f, bucket, t.dir)
  const progress = t.files > 1 ? T.transfer.progress(count(t.filesDone), count(t.files)) : formatSize(t.total)
  const links = t.links > 0 ? T.transfer.links(count(t.links)) : ''
  const place = t.dir === 'up' ? placeName(t.target) : t.status !== 'done' ? T.transfer.willSave : t.target === t.name ? T.transfer.savedTo : T.transfer.savedAs(t.target)
  let left = place
  let right = ''
  switch (t.status) {
    case 'reading': left = T.transfer.reading; right = `${pct}%`; break
    case 'checking': right = t.dir === 'up' ? T.transfer.checkingNames : T.transfer.counting; break
    case 'waiting': right = T.transfer.queued; break
    case 'running': right = `${pct}% · ${progress}`; break
    case 'offline': left = T.transfer.offlineItem; right = `${pct}%`; break
    case 'need-key': left = T.transfer.needKeyItem; right = `${pct}%`; break
    case 'ask': right = T.transfer.askItem; break
    case 'done': right = [links, t.filesDone > 1 ? T.transfer.filesDone(count(t.filesDone)) : '', T.transfer.doneItem].filter(Boolean).join(' · '); break
    case 'failed': {
      const first = t.failed[0]
      left = t.fail ? why(t.fail) : first ? `${t.files > 1 ? first.name + T.colon : ''}${why(first.fail)}` : why({ kind: 'unknown' })
      right = t.files > 1 && t.filesFailed > 0 ? T.transfer.someFailed(count(t.filesFailed)) : denied ? '' : T.transfer.failedItem
    }
  }
  const button = (act: string, cls: string, text: string) => `<button type="button" class="btn ${cls} btn-xs" data-act="${act}" data-id="${t.id}">${text}</button>`
  const tone = failed ? 'danger' : t.status === 'done' ? 'ok' : ''
  return `
    <div class="transfer-item" data-task="${t.id}">
      <div class="transfer-item-top">
        <span class="transfer-item-name">
          <span style="color:${COLOR[tone]};display:inline-flex;flex-shrink:0">${t.dir === 'up' ? ICONS.upload : ICONS.download}</span>
          <span data-tip="${esc(nameOf(t))}">${esc(nameOf(t))}</span>
        </span>
        <div style="display:flex;align-items:center;gap:4px;flex-shrink:0">
          ${failed || t.status === 'done' ? '' : button('cancel-task', 'btn-ghost', T.btn.cancel)}
          ${denied ? `<span class="status-chip danger">${T.transfer.deniedItem}</span>` : ''}
          ${failed && t.fail?.kind !== 'unread' ? button('retry-task', 'btn-soft', T.btn.retry) : ''}
          ${failed ? `<button type="button" class="icon-btn icon-btn-sm" data-act="remove-task" data-id="${t.id}" aria-label="${T.transfer.removeItem}" data-tip="${T.transfer.removeTip}">${ICONS.close}</button>` : ''}
        </div>
      </div>
      ${failed || t.status === 'done' ? '' : `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>`}
      <div class="transfer-item-sub ${tone} tabular"><span class="transfer-sub-left" data-tip="${esc(left)}">${esc(left)}</span><span style="flex-shrink:0">${right}</span></div>
    </div>`
}

/** 展开后最多画这么多条；几百条同时画没人看，也会卡。 */
const DRAWN = 60

export function dockHtml(s: TransferState, b: Batch, open: boolean, bucket: string): string {
  const { text, tone, busy } = dockLabel(b, s.tasks, s.conflicts)
  const live = b.live.length > 0
  const done = s.tasks.filter((t) => t.status === 'done').length
  const percent = live ? b.percent : Math.round((done / Math.max(1, s.tasks.length)) * 100)
  const newest = [...s.tasks].reverse()
  const reading = s.tasks.some((t) => t.status === 'reading')
  return `
    <section class="transfer-dock" aria-label="${T.transfer.region}">
      <button type="button" class="transfer-summary" data-act="toggle-dock" aria-expanded="${open}">
        <span style="color:${COLOR[tone]};display:inline-flex">${busy ? '<span class="spinner"></span>' : tone === 'ok' ? ICONS.check : ICONS.alert}</span>
        <span class="transfer-summary-main">
          <span class="transfer-summary-top">
            <span class="transfer-summary-label">${text}</span>
            <span class="transfer-summary-pct tabular">${live ? `${percent}%` : `${done}/${s.tasks.length}`}</span>
          </span>
          <span class="progress-track"><span class="progress-fill ${tone === 'warn' ? '' : tone}" style="display:block;width:${percent}%"></span></span>
        </span>
        <span style="color:var(--text-muted);display:inline-flex">${open ? ICONS.chevronDown : ICONS.chevronUp}</span>
      </button>
      ${open ? `
        <div class="transfer-drawer" id="dockList">
          <div class="transfer-drawer-head">
            <span class="tabular">${T.transfer.queue(s.tasks.length)}${live && !reading ? ` <span class="btn-label-hide-narrow">${T.transfer.keepsGoing}</span>` : ''}</span>
            <div style="display:flex;gap:4px;flex-shrink:0">
              ${done > 0 ? `<button type="button" class="btn btn-ghost btn-xs" data-act="clear-done">${T.transfer.clearDone}</button>` : ''}
              ${live ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-act="cancel-all">${T.transfer.cancelAll}</button>` : ''}
            </div>
          </div>
          ${newest.slice(0, DRAWN).map((t) => itemHtml(t, bucket)).join('')}
          ${newest.length > DRAWN ? `<div class="transfer-item"><div class="transfer-item-sub"><span>${T.transfer.hidden(newest.length - DRAWN)}</span></div></div>` : ''}
        </div>` : ''}
    </section>`
}

export function conflictHtml(c: Conflict, rest: number, now = new Date()): string {
  const line = (x: { size: number; mtime: number }) => `${formatSize(x.size)}${x.mtime ? ` · ${formatTime(x.mtime, now)}` : ''}`
  return `
    <div class="conflict-backdrop" role="dialog" aria-modal="true" aria-label="${T.transfer.conflict}">
      <div class="conflict-card">
        <div class="conflict-head">
          <span class="conflict-title"><span style="color:var(--warn);display:inline-flex">${ICONS.alert}</span><span>${c.target ? T.transfer.conflictIn(esc(placeName(c.target))) : T.transfer.conflictHere}</span></span>
          <button type="button" class="icon-btn icon-btn-sm" data-act="skip-all" aria-label="${T.transfer.skipAll}" data-tip="${T.transfer.skipAll}">${ICONS.close}</button>
        </div>
        <div class="conflict-file">
          <span class="conflict-filename">${esc(c.name)}</span>
          <div class="conflict-compare tabular"><span>${T.transfer.old(line(c.old))}</span><span>${T.transfer.fresh(line(c.new))}</span></div>
        </div>
        ${rest > 0 ? `<label class="conflict-check"><input type="checkbox" id="conflictAll" /><span>${T.transfer.applyAll(count(rest))}</span></label>` : ''}
        <div class="conflict-actions">
          <button type="button" class="btn btn-primary btn-sm" data-act="resolve" data-how="replace">${T.transfer.replace}</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="resolve" data-how="both">${T.transfer.both}</button>
          <button type="button" class="btn btn-ghost btn-sm" data-act="resolve" data-how="skip">${T.transfer.skip}</button>
        </div>
      </div>
    </div>`
}

export const overlayHtml = (label: string) => `
  <div class="drop-overlay" aria-live="polite">
    <div class="drop-overlay-card">
      <div class="drop-overlay-icon">${ICONS.uploadLg}</div>
      <div class="drop-overlay-title">${T.transfer.drop(esc(label))}</div>
      <div class="drop-overlay-sub">${T.transfer.dropSub}</div>
    </div>
  </div>`

/** 拖进来的太大：不读内容，请人在系统窗口里再选一次。 */
export type Big = { path: string; rev: number; files: number; folders: number }
export function bigHtml(b: Big, label: string): string {
  const both = b.files > 0 && b.folders > 0
  const button = (folder: boolean, first: boolean) => `<button type="button" class="btn ${first ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="big-pick" data-folder="${folder ? 1 : 0}">${folder ? T.transfer.chooseFolder : T.transfer.chooseFiles}</button>`
  return `
    <div class="conflict-backdrop" role="dialog" aria-modal="true" aria-label="${T.transfer.big}">
      <div class="conflict-card">
        <div class="conflict-head">
          <span class="conflict-title"><span style="color:var(--accent);display:inline-flex">${ICONS.upload}</span><span>${T.transfer.bigTitle}</span></span>
          <button type="button" class="icon-btn icon-btn-sm" data-act="big-close" aria-label="${T.transfer.bigClose}">${ICONS.close}</button>
        </div>
        <div class="conflict-file"><div class="conflict-compare"><span>${T.transfer.bigDesc}${both ? T.transfer.bigBoth : ''}</span><span>${T.transfer.bigTo(esc(label))}</span></div></div>
        <div class="conflict-actions ${both ? '' : 'two'}">
          ${b.files > 0 ? button(false, true) : ''}${b.folders > 0 ? button(true, b.files === 0) : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-act="big-close">${T.btn.cancel}</button>
        </div>
      </div>
    </div>`
}
