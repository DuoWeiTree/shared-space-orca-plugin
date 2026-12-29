// 文件部分的画面：路径、列头、每一行、空和出错、底部一行。
import type { SortBy } from '../protocol.ts'
import { count, crumbsOf, esc, formatSize, formatTime, kindOf, parentPath, shownName, type Kind } from './format.ts'
import { ICONS } from './icons.ts'
import type { Query, Row } from './list-model.ts'
import { stateCard } from './view-conn.ts'

const SORT_NAMES: [SortBy, string][] = [['name', '名称'], ['size', '大小'], ['time', '修改时间']]
export const sortLabel = (q: Query) => `${SORT_NAMES.find(([k]) => k === q.sortBy)![1]} ${q.sortDir === 'asc' ? '↑' : '↓'}`

export function crumbsHtml(path: string): string {
  const parts = crumbsOf(path)
  const last = parts.at(-1)
  const up = parentPath(path)
  const sep = '<span class="crumb-sep">/</span>'
  const current = (name: string) => `<button type="button" class="crumb-btn current" data-act="go" data-path="${esc(path)}" data-tip="${esc(name)} · 点一下刷新"><span>${esc(name)}</span></button>`
  const here = last === undefined ? '全部文件' : shownName(last)
  return `
    <nav class="crumbs crumbs-full" aria-label="当前路径">
      ${last === undefined ? current(here) : '<button type="button" class="crumb-btn" data-act="go" data-path=""><span>全部文件</span></button>'}
      ${parts.length > 1 ? `${sep}<button type="button" class="crumb-btn" data-act="go" data-path="${esc(up)}" data-tip="返回上一级：${esc(parts.slice(0, -1).map(shownName).join(' / '))}" aria-label="返回上一级"><span>…</span></button>` : ''}
      ${last === undefined ? '' : sep + current(here)}
    </nav>
    <div class="crumb-narrow-back">
      ${last === undefined ? '' : `<button type="button" class="icon-btn icon-btn-sm" data-act="go" data-path="${esc(up)}" aria-label="返回上一级" data-tip="返回上一级">${ICONS.back}</button>`}
      ${current(here)}
    </div>`
}

export function colHeadHtml(q: Query, selecting = false): string {
  const col = (k: SortBy, style: string) => {
    const on = q.sortBy === k
    return `<span style="${style}"><button type="button" class="col-sort-btn ${on ? 'active' : ''}" data-act="sort" data-sort="${k}">${SORT_NAMES.find(([n]) => n === k)![1]} ${on ? (q.sortDir === 'asc' ? '↑' : '↓') : ''}</button></span>`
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
      <button type="button" class="row-check ${selected ? 'checked' : ''}" data-act="toggle-pick" tabindex="-1" role="checkbox" aria-checked="${selected}" aria-label="选择 ${name}">${selected ? ICONS.checkXs : ''}</button>
      <span class="ft-slot"><span class="ft-icon ft-${kind}">${iconOf(kind)}</span><button type="button" class="ft-hover-check" data-act="toggle-pick" tabindex="-1" aria-label="选择 ${name}" data-tip="多选"><span class="ft-hover-check-box"></span></button></span>
      <div class="file-main" role="gridcell">
        <span class="file-name" data-tip="${name}">${name}</span>
        ${r.folder ? '' : `<span class="file-meta-sub tabular">${size}${time ? ` · ${time}` : ''}</span>`}
      </div>
      <span class="file-col-size tabular">${size}</span>
      <span class="file-col-time tabular">${time}</span>
      ${target ? '<span class="drop-folder-tag">传进此文件夹</span>' : `<div class="file-row-actions">
        <button type="button" class="icon-btn icon-btn-sm row-quick-act" data-act="copy-path" tabindex="-1" aria-label="复制路径" data-tip="复制文件路径发给 AI">${ICONS.copy}</button>
        <button type="button" class="icon-btn icon-btn-sm row-quick-act" data-act="download" tabindex="-1" aria-label="下载" data-tip="${r.folder ? '按原目录下载到「下载」文件夹' : '下载到「下载」文件夹'}">${ICONS.download}</button>
        <button type="button" class="icon-btn icon-btn-sm" data-act="row-menu" tabindex="-1" aria-haspopup="menu" aria-label="更多操作" data-tip="更多">${ICONS.more}</button>
      </div>`}
    </div>`
}

/** 编辑名字的一行。框里的字由 main.ts 填，这样打字时不用重画。 */
export const editRowHtml = (kind: Kind, o: { label: string; ok: string; busy: boolean; height?: number }) => `
  <div class="inline-edit-row" ${o.height ? `style="height:${o.height}px"` : ''}>
    <span class="ft-icon ft-${kind}">${iconOf(kind)}</span>
    <input id="editInput" class="text-input" type="text" aria-label="${o.label}" autocomplete="off" spellcheck="false" ${o.busy ? 'readonly' : ''} />
    <button type="button" class="btn btn-primary btn-xs" data-act="edit-ok" ${o.busy ? 'disabled' : ''}>${o.ok}</button>
    <button type="button" class="btn btn-ghost btn-xs" data-act="edit-cancel">取消</button>
  </div>`

export const selectBarHtml = (n: number, online: boolean) => `
  <div class="select-bar">
    <div class="select-bar-left">
      <button type="button" class="icon-btn icon-btn-sm" data-act="clear-pick" aria-label="取消多选" data-tip="取消选择">${ICONS.close}</button>
      <span class="tabular">已选 ${count(n)} 项</span>
    </div>
    <div class="select-bar-actions">
      <button type="button" class="btn btn-primary btn-xs" data-act="download-picked" ${online ? '' : 'disabled'}>${ICONS.download}<span>下载</span></button>
      <button type="button" class="btn btn-danger-ghost btn-xs" data-act="delete-picked" ${online ? '' : 'disabled'}>${ICONS.trash}<span>删除</span></button>
    </div>
  </div>`

export const skeletonHtml = () => [62, 48, 78, 54, 70, 44, 66].map((w) => `
  <div class="skel-row"><div class="skel-box"></div><div class="skel-lines">
    <div class="skel-line" style="width:${w}%"></div><div class="skel-line" style="width:32%;height:8px"></div></div></div>`).join('')

const back = `<button type="button" class="btn btn-secondary btn-sm" data-act="up">${ICONS.back}<span>返回上一级</span></button>`
const again = `<button type="button" class="btn btn-secondary btn-sm" data-act="reload">${ICONS.refresh}<span>重试</span></button>`

export const deniedHtml = (path: string) => stateCard(ICONS.lockLg, 'danger', '没有权限打开这个文件夹', `当前密钥无权查看「${esc(shownName(crumbsOf(path).at(-1) ?? '全部文件'))}」里的内容。`, path === '' ? again : back)
export const brokenHtml = (path: string, title: string, desc: string) => stateCard(ICONS.alertLg, 'warn', esc(title), esc(desc), (path === '' ? '' : back) + again)
export const noMatchHtml = (word: string) => stateCard(ICONS.search, '', '没有匹配的文件', `当前文件夹里没找到包含「${esc(word)}」的项目。`, '<button type="button" class="btn btn-secondary btn-sm" data-act="clear-filter">清空筛选</button>')
/** 「上传」按钮的提示。读屏靠 aria-describedby 找到 #uploadHint 里的同一句。 */
export const UPLOAD_TIP = '传大文件请点这里，全速上传；拖拽上传会限速'
export const emptyHtml = (path: string) => stateCard(ICONS.folderLg, '', path === '' ? '这里还没有文件' : '这个文件夹是空的', '把电脑里的文件或文件夹拖进来，或点下面上传。', `<button type="button" class="btn btn-primary btn-sm" data-act="upload-menu" aria-haspopup="menu" aria-describedby="uploadHint" data-tip="${UPLOAD_TIP}">${ICONS.upload}<span>上传</span></button><button type="button" class="btn btn-secondary btn-sm" data-act="new-folder">${ICONS.folderPlus}<span>新建文件夹</span></button>${path === '' ? '' : back}`)

export function summaryHtml(s: { shown: number; loaded: number; complete: boolean; loading: boolean; failed: boolean; stale: boolean; filtering: boolean }): string {
  if (s.failed) return '<span>后面的没取到</span><button type="button" class="btn btn-ghost btn-xs" data-act="more">重试</button>'
  const left = s.filtering ? `匹配 ${count(s.shown)} 项（共 ${count(s.loaded)} 项）` : s.complete ? `共 ${count(s.loaded)} 项` : `已加载 ${count(s.loaded)} 项`
  const right = s.stale ? '<span>断网前的内容</span>'
    : s.filtering ? '<button type="button" class="btn btn-ghost btn-xs" data-act="clear-filter">清空筛选</button>'
    : s.loading ? '<span class="spinner" style="width:11px;height:11px"></span>'
    : s.complete ? '<span>拖入文件即可上传</span>' : '<span>往下滚动继续加载</span>'
  return `<span>${left}</span>${right}`
}
