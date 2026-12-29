// 传输部分的画面：底部停靠条、重名卡、拖放提示、文件较大的提示。
import type { Conflict, TransferFail, TransferState, TransferView } from '../protocol.ts'
import type { Batch } from '../batch.ts'
import { transferFailText } from './copy.ts'
import { count, esc, formatSize, formatTime } from './format.ts'
import { ICONS } from './icons.ts'

export const nameOf = (t: TransferView) => (t.kind === 'many' ? `${t.name} 等 ${t.files > 0 ? `${count(t.files)} 个文件` : '多个文件'}` : t.name)
const percentOf = (t: TransferView) => (t.total > 0 ? Math.min(99, Math.floor((t.bytes / t.total) * 100)) : 0)

function dockLabel(b: Batch, tasks: TransferView[], conflicts: number): { text: string; tone: '' | 'ok' | 'danger' | 'warn'; busy: boolean } {
  const failed = tasks.filter((t) => t.status === 'failed')
  const more = failed.length ? ` · ${failed.length} 失败` : ''
  const { live } = b
  if (live.length > 0) {
    const every = (...s: TransferView['status'][]) => live.every((t) => s.includes(t.status))
    if (live.some((t) => t.status === 'reading')) return { text: '正在读取，请先别切走', tone: '', busy: true }
    if (every('ask')) return { text: `${conflicts} 个重名文件等你选${more}`, tone: 'warn', busy: false }
    if (every('need-key')) return { text: `${live.length} 项等重新填写密钥`, tone: 'warn', busy: false }
    if (every('offline', 'need-key')) return { text: `${live.length} 项等网络恢复后接着传`, tone: 'warn', busy: false }
    return { text: `正在传输 ${live.length} / ${b.all.length}${more}`, tone: '', busy: true }
  }
  const done = tasks.length - failed.length
  if (failed.length === 0) return { text: `已完成 ${done} 项`, tone: 'ok', busy: false }
  const denied = failed.every((t) => t.fail?.kind === 'denied')
  return { text: `${failed.length} 项${denied ? '没有权限' : '传输失败'}${done ? ` · ${done} 完成` : ''}`, tone: 'danger', busy: false }
}

const COLOR = { '': 'var(--accent)', ok: 'var(--ok)', danger: 'var(--danger)', warn: 'var(--warn)' }

function itemHtml(t: TransferView, bucket: string): string {
  const failed = t.status === 'failed'
  const denied = failed && t.fail?.kind === 'denied'
  const pct = percentOf(t)
  const why = (f: TransferFail) => transferFailText(f, bucket, t.dir)
  const progress = t.files > 1 ? `${count(t.filesDone)} / ${count(t.files)} 个` : formatSize(t.total)
  const links = t.links > 0 ? `跳过 ${count(t.links)} 个链接` : ''
  const place = t.dir === 'up' ? t.target : t.status === 'done' ? `已存到「下载」${t.target === t.name ? '' : `：${t.target}`}` : '存到「下载」文件夹（重名自动加序号）'
  let left = place
  let right = ''
  switch (t.status) {
    case 'reading': left = '正在读取，请先别切走'; right = `${pct}%`; break
    case 'checking': right = t.dir === 'up' ? '正在检查重名' : '正在清点'; break
    case 'waiting': right = '排队中'; break
    case 'running': right = `${pct}% · ${progress}`; break
    case 'offline': left = '网络断开了，连上后接着传'; right = `${pct}%`; break
    case 'need-key': left = '重新填写密钥后接着传'; right = `${pct}%`; break
    case 'ask': right = '有重名，等你选'; break
    case 'done': right = [links, t.filesDone > 1 ? `${count(t.filesDone)} 个文件` : '', '已完成'].filter(Boolean).join(' · '); break
    case 'failed': {
      const first = t.failed[0]
      left = t.fail ? why(t.fail) : first ? `${t.files > 1 ? `${first.name}：` : ''}${why(first.fail)}` : why({ kind: 'unknown' })
      right = t.files > 1 && t.filesFailed > 0 ? `${count(t.filesFailed)} 个没成功` : denied ? '' : '失败'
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
          ${failed || t.status === 'done' ? '' : button('cancel-task', 'btn-ghost', '取消')}
          ${denied ? '<span class="status-chip danger">没有权限</span>' : ''}
          ${failed && t.fail?.kind !== 'unread' ? button('retry-task', 'btn-soft', '重试') : ''}
          ${failed ? `<button type="button" class="icon-btn icon-btn-sm" data-act="remove-task" data-id="${t.id}" aria-label="从清单里移除" data-tip="移除">${ICONS.close}</button>` : ''}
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
    <section class="transfer-dock" aria-label="上传与下载进度">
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
            <span class="tabular">传输队列（${s.tasks.length}）${live && !reading ? '<span class="btn-label-hide-narrow">· 切换标签不中断</span>' : ''}</span>
            <div style="display:flex;gap:4px;flex-shrink:0">
              ${done > 0 ? '<button type="button" class="btn btn-ghost btn-xs" data-act="clear-done">清除已完成</button>' : ''}
              ${live ? '<button type="button" class="btn btn-danger-ghost btn-xs" data-act="cancel-all">全部取消</button>' : ''}
            </div>
          </div>
          ${newest.slice(0, DRAWN).map((t) => itemHtml(t, bucket)).join('')}
          ${newest.length > DRAWN ? `<div class="transfer-item"><div class="transfer-item-sub"><span>还有 ${newest.length - DRAWN} 项没列出来</span></div></div>` : ''}
        </div>` : ''}
    </section>`
}

export function conflictHtml(c: Conflict, rest: number, now = new Date()): string {
  const line = (x: { size: number; mtime: number }) => `${formatSize(x.size)}${x.mtime ? ` · ${formatTime(x.mtime, now)}` : ''}`
  return `
    <div class="conflict-backdrop" role="dialog" aria-modal="true" aria-label="遇到重名文件">
      <div class="conflict-card">
        <div class="conflict-head">
          <span class="conflict-title"><span style="color:var(--warn);display:inline-flex">${ICONS.alert}</span><span>${c.target ? `「${esc(c.target)}」里` : '文件夹里'}已有同名文件</span></span>
          <button type="button" class="icon-btn icon-btn-sm" data-act="skip-all" aria-label="重名的都不传了" data-tip="重名的都不传了">${ICONS.close}</button>
        </div>
        <div class="conflict-file">
          <span class="conflict-filename">${esc(c.name)}</span>
          <div class="conflict-compare tabular"><span>已有：${line(c.old)}</span><span>新文件：${line(c.new)}</span></div>
        </div>
        ${rest > 0 ? `<label class="conflict-check"><input type="checkbox" id="conflictAll" /><span>其余 ${count(rest)} 个重名文件都这样处理</span></label>` : ''}
        <div class="conflict-actions">
          <button type="button" class="btn btn-primary btn-sm" data-act="resolve" data-how="replace">替换</button>
          <button type="button" class="btn btn-secondary btn-sm" data-act="resolve" data-how="both">两个都留</button>
          <button type="button" class="btn btn-ghost btn-sm" data-act="resolve" data-how="skip">跳过</button>
        </div>
      </div>
    </div>`
}

export const overlayHtml = (label: string) => `
  <div class="drop-overlay" aria-live="polite">
    <div class="drop-overlay-card">
      <div class="drop-overlay-icon">${ICONS.uploadLg}</div>
      <div class="drop-overlay-title">松开上传到「${esc(label)}」</div>
      <div class="drop-overlay-sub">支持一次拖入多个文件或整个文件夹</div>
    </div>
  </div>`

/** 拖进来的太大：不读内容，请人在系统窗口里再选一次。 */
export type Big = { path: string; rev: number; label: string; files: number; folders: number }
export function bigHtml(b: Big): string {
  const both = b.files > 0 && b.folders > 0
  const button = (folder: boolean, first: boolean) => `<button type="button" class="btn ${first ? 'btn-primary' : 'btn-secondary'} btn-sm" data-act="big-pick" data-folder="${folder ? 1 : 0}">选择${folder ? '文件夹' : '文件'}</button>`
  return `
    <div class="conflict-backdrop" role="dialog" aria-modal="true" aria-label="文件较大">
      <div class="conflict-card">
        <div class="conflict-head">
          <span class="conflict-title"><span style="color:var(--accent);display:inline-flex">${ICONS.upload}</span><span>文件较大，请在窗口里选一次</span></span>
          <button type="button" class="icon-btn icon-btn-sm" data-act="big-close" aria-label="不传了">${ICONS.close}</button>
        </div>
        <div class="conflict-file"><div class="conflict-compare"><span>拖进来的合计超过 20 MB。${both ? '文件和文件夹要分两次选。' : ''}</span><span>会传到「${esc(b.label)}」。</span></div></div>
        <div class="conflict-actions ${both ? '' : 'two'}">
          ${b.files > 0 ? button(false, true) : ''}${b.folders > 0 ? button(true, b.files === 0) : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-act="big-close">取消</button>
        </div>
      </div>
    </div>`
}
