// 文件部分的画面：路径、列头、每一行、空和出错、底部一行。
import { T } from '../i18n/index.ts'
import type { SortBy } from '../protocol.ts'
import { count, crumbsOf, esc, formatSize, formatTime, kindOf, parentPath, shownName, type Kind } from './format.ts'
import { ICONS } from './icons.ts'
import type { Query, Row } from './list-model.ts'
import { stateCard } from './view-conn.ts'

export const sortLabel = (q: Query) => `${T.files.col[q.sortBy]} ${q.sortDir === 'asc' ? '↑' : '↓'}`

export function crumbsHtml(path: string): string {
  const parts = crumbsOf(path)
  const last = parts.at(-1)
  const up = parentPath(path)
  const sep = '<span class="crumb-sep">/</span>'
  const current = (name: string) => `<button type="button" class="crumb-btn current" data-act="go" data-path="${esc(path)}" data-tip="${T.files.refreshTip(esc(name))}"><span>${esc(name)}</span></button>`
  const here = last === undefined ? T.allFiles : shownName(last)
  return `
    <nav class="crumbs crumbs-full" aria-label="${T.files.path}">
      ${last === undefined ? current(here) : `<button type="button" class="crumb-btn" data-act="go" data-path=""><span>${T.allFiles}</span></button>`}
      ${parts.length > 1 ? `${sep}<button type="button" class="crumb-btn" data-act="go" data-path="${esc(up)}" data-tip="${T.files.backTo(esc(parts.slice(0, -1).map(shownName).join(' / ')))}" aria-label="${T.btn.back}"><span>…</span></button>` : ''}
      ${last === undefined ? '' : sep + current(here)}
    </nav>
    <div class="crumb-narrow-back">
      ${last === undefined ? '' : `<button type="button" class="icon-btn icon-btn-sm" data-act="go" data-path="${esc(up)}" aria-label="${T.btn.back}" data-tip="${T.btn.back}">${ICONS.back}</button>`}
      ${current(here)}
    </div>`
}

export function colHeadHtml(q: Query, selecting = false): string {
  const col = (k: SortBy, style: string) => {
    const on = q.sortBy === k
    return `<span style="${style}"><button type="button" class="col-sort-btn ${on ? 'active' : ''}" data-act="sort" data-sort="${k}">${T.files.col[k]} ${on ? (q.sortDir === 'asc' ? '↑' : '↓') : ''}</button></span>`
  }
  return `<span style="width:${selecting ? 53 : 28}px;flex-shrink:0"></span>${col('name', 'flex:1')}${col('size', 'width:74px;text-align:right')}${col('time', 'width:92px;text-align:right')}<span class="col-tail"></span>`
}

const iconOf = (kind: ReturnType<typeof kindOf>) => ICONS[kind === 'pdf' ? 'doc' : kind]

export function rowHtml(r: Row, i: number, focused: boolean, now: Date, target = false, selected = false): string {
  const kind = r.folder ? 'folder' : kindOf(r.name)
  const name = esc(shownName(r.name))
  const [size, time] = r.folder ? ['', ''] : [formatSize(r.size), formatTime(r.mtime, now)]
  return `
    <div class="file-row ${r.folder ? 'is-folder' : ''} ${focused ? 'is-focused' : ''} ${target ? 'is-drop-target' : ''} ${selected ? 'is-selected' : ''}" id="row-${i}" data-idx="${i}" role="row" aria-rowindex="${i + 1}" aria-selected="${selected}">
      <button type="button" class="row-check ${selected ? 'checked' : ''}" data-act="toggle-pick" tabindex="-1" role="checkbox" aria-checked="${selected}" aria-label="${T.files.pick(name)}">${selected ? ICONS.checkXs : ''}</button>
      <span class="ft-slot"><span class="ft-icon ft-${kind}">${iconOf(kind)}</span><button type="button" class="ft-hover-check" data-act="toggle-pick" tabindex="-1" aria-label="${T.files.pick(name)}" data-tip="${T.files.pickTip}"><span class="ft-hover-check-box"></span></button></span>
      <div class="file-main" role="gridcell">
        <span class="file-name" data-tip="${name}">${name}</span>
        ${r.folder ? '' : `<span class="file-meta-sub tabular">${size}${time ? ` · ${time}` : ''}</span>`}
      </div>
      <span class="file-col-size tabular">${size}</span>
      <span class="file-col-time tabular">${time}</span>
      ${target ? `<span class="drop-folder-tag">${T.files.dropHere}</span>` : `<div class="file-row-actions">
        <button type="button" class="icon-btn icon-btn-sm row-quick-act" data-act="copy-path" tabindex="-1" aria-label="${T.files.copyPath}" data-tip="${T.files.copyPathTip}">${ICONS.copy}</button>
        <button type="button" class="icon-btn icon-btn-sm row-quick-act" data-act="download" tabindex="-1" aria-label="${T.btn.download}" data-tip="${r.folder ? T.files.downloadFolderTip : T.files.downloadTip}">${ICONS.download}</button>
        <button type="button" class="icon-btn icon-btn-sm" data-act="row-menu" tabindex="-1" aria-haspopup="menu" aria-label="${T.files.more}" data-tip="${T.files.moreTip}">${ICONS.more}</button>
      </div>`}
    </div>`
}

/** 编辑名字的一行。框里的字由 main.ts 填，这样打字时不用重画。 */
export const editRowHtml = (kind: Kind, o: { label: string; ok: string; busy: boolean; height?: number }) => `
  <div class="inline-edit-row" ${o.height ? `style="height:${o.height}px"` : ''}>
    <span class="ft-icon ft-${kind}">${iconOf(kind)}</span>
    <input id="editInput" class="text-input" type="text" aria-label="${o.label}" autocomplete="off" spellcheck="false" ${o.busy ? 'readonly' : ''} />
    <button type="button" class="btn btn-primary btn-xs" data-act="edit-ok" ${o.busy ? 'disabled' : ''}>${o.ok}</button>
    <button type="button" class="btn btn-ghost btn-xs" data-act="edit-cancel">${T.btn.cancel}</button>
  </div>`

export const selectBarHtml = (n: number, online: boolean) => `
  <div class="select-bar">
    <div class="select-bar-left">
      <button type="button" class="icon-btn icon-btn-sm" data-act="clear-pick" aria-label="${T.files.unpick}" data-tip="${T.files.unpickTip}">${ICONS.close}</button>
      <span class="tabular">${T.files.picked(count(n))}</span>
    </div>
    <div class="select-bar-actions">
      <button type="button" class="btn btn-primary btn-xs" data-act="download-picked" ${online ? '' : 'disabled'}>${ICONS.download}<span>${T.btn.download}</span></button>
      <button type="button" class="btn btn-danger-ghost btn-xs" data-act="delete-picked" ${online ? '' : 'disabled'}>${ICONS.trash}<span>${T.btn.remove}</span></button>
    </div>
  </div>`

export const skeletonHtml = () => [62, 48, 78, 54, 70, 44, 66].map((w) => `
  <div class="skel-row"><div class="skel-box"></div><div class="skel-lines">
    <div class="skel-line" style="width:${w}%"></div><div class="skel-line" style="width:32%;height:8px"></div></div></div>`).join('')

const back = () => `<button type="button" class="btn btn-secondary btn-sm" data-act="up">${ICONS.back}<span>${T.btn.back}</span></button>`
const again = () => `<button type="button" class="btn btn-secondary btn-sm" data-act="reload">${ICONS.refresh}<span>${T.btn.retry}</span></button>`

export const deniedHtml = (path: string) => stateCard(ICONS.lockLg, 'danger', T.files.deniedTitle, T.files.deniedDesc(esc(path === '' ? T.allFiles : shownName(crumbsOf(path).at(-1)!))), path === '' ? again() : back())
export const brokenHtml = (path: string, title: string, desc: string) => stateCard(ICONS.alertLg, 'warn', esc(title), esc(desc), (path === '' ? '' : back()) + again())
export const noMatchHtml = (word: string) => stateCard(ICONS.search, '', T.files.noMatch, T.files.noMatchDesc(esc(word)), `<button type="button" class="btn btn-secondary btn-sm" data-act="clear-filter">${T.btn.clearFilter}</button>`)
/** 「上传」按钮的提示，读屏靠 aria-describedby 找到 #uploadHint 里的同一句。 */
export const emptyHtml = (path: string) => stateCard(ICONS.folderLg, '', path === '' ? T.files.emptyRoot : T.files.emptyFolder, T.files.emptyDesc, `<button type="button" class="btn btn-primary btn-sm" data-act="upload-menu" aria-haspopup="menu" aria-describedby="uploadHint" data-tip="${T.files.uploadTip}">${ICONS.upload}<span>${T.btn.upload}</span></button><button type="button" class="btn btn-secondary btn-sm" data-act="new-folder">${ICONS.folderPlus}<span>${T.btn.newFolder}</span></button>${path === '' ? '' : back()}`)

export function summaryHtml(s: { shown: number; loaded: number; complete: boolean; loading: boolean; failed: boolean; stale: boolean; filtering: boolean }): string {
  if (s.failed) return `<span>${T.files.moreFailed}</span><button type="button" class="btn btn-ghost btn-xs" data-act="more">${T.btn.retry}</button>`
  const left = s.filtering ? T.files.matched(count(s.shown), count(s.loaded)) : s.complete ? T.files.total(count(s.loaded)) : T.files.loaded(count(s.loaded))
  const right = s.stale ? `<span>${T.files.stale}</span>`
    : s.filtering ? `<button type="button" class="btn btn-ghost btn-xs" data-act="clear-filter">${T.btn.clearFilter}</button>`
    : s.loading ? '<span class="spinner" style="width:11px;height:11px"></span>'
    : s.complete ? `<span>${T.files.dragHint}</span>` : `<span>${T.files.scrollHint}</span>`
  return `<span>${left}</span>${right}`
}
