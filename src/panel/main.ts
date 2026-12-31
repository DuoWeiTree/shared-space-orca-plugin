// 面板入口：保存画面状态、和后台说话、处理点击和键盘。画面怎么写在 view-*.ts 里。
// 连接和界面状态的真身在后台；页面随时可能被 Orca 换掉，重开时照后台的状态接着画。
import { createBatch } from '../batch.ts'
import { LANGUAGE_ROW, pickLang, setLang, T, type Language } from '../i18n/index.ts'
import type { ConnInput, ConnState, Fail, FailKind, ListAnswer, ListPage, ManageAnswer, ManageFail, ManageNote, ManageView, Named, SavedConn, SkillState, SortBy, TransferState, UiState, Version } from '../protocol.ts'
import { failText, manageFailText } from './copy.ts'
import { handOver, look } from './drop.ts'
import { childPath, copyPathOf, count, crumbsOf, kindOf, parentPath, placeName, shownName } from './format.ts'
import { ICONS } from './icons.ts'
import { buildView, needsAll, newFolder, pickKey, splitItems, topOf, windowOf, type Row, type Rows } from './list-model.ts'
import { createRequests } from './rpc.ts'
import { appBarHtml, connBarHtml, drawerHtml, languageHtml, noticesHtml, setupHtml, shellHtml, skillHtml, skillStuck, stateCard, type FormView } from './view-conn.ts'
import { changingText, manageHtml, subject } from './view-manage.ts'
import { bigHtml, conflictHtml, dockHtml, nameOf, overlayHtml, type Big } from './view-transfer.ts'
import { brokenHtml, colHeadHtml, crumbsHtml, deniedHtml, editRowHtml, emptyHtml, noMatchHtml, rowHtml, selectBarHtml, skeletonHtml, sortLabel, summaryHtml } from './view-files.ts'

const $ = (id: string) => document.getElementById(id)!
const panel = $('panel'), wrap = $('wrap'), list = $('list'), menu = $('menu'), toast = $('toast'), tooltip = $('tooltip')
const filterInput = $('filterInput') as HTMLInputElement
const { plugin } = orca

const blank = (): SavedConn => ({ endpoint: '', bucket: '', accessKey: '', region: '', name: '', startFolder: '' })
const formIds = new WeakMap<SavedConn, number>()
let formCount = 0
function newForm(from: SavedConn): FormView {
  const draft = { ...from }
  formIds.set(draft, ++formCount)
  return { draft, checking: false, advOpen: draft.region !== '' || draft.startFolder !== '', showSecret: false, replacing: false, problem: null, bad: new Set() }
}
const freshUi = (): UiState => ({ path: '', sortBy: 'name', sortDir: 'asc', filter: '', draft: null, keyNoticeSeen: false })

// ---------- 状态 ----------
let state: ConnState | null = null
/** 后台说的版本。还没问到是 undefined，不知道是 null。 */
let version: Version | undefined
let skill: SkillState | null = null
let language: Language = 'auto'
/** 选的语言记下来了没有。没记下来时那一行下面有提示，再点一次会重试。 */
let languageSaved = true
let skillBusy = false
let ui = freshUi()
let workerDown = false
/** 没起名字时后台拿桶名当名字；填写时要还原成空，不然换了桶还叫旧名字。 */
const formOf = (c: SavedConn) => newForm({ ...c, name: c.name === c.bucket ? '' : c.name })
let form = newForm(blank())
let secret = ''
let drawer = false
let confirming = false
let retrying = false
let focused = -1
let transfers: TransferState = { tasks: [], conflicts: 0, conflict: null, picking: false }
const batchOf = createBatch()
let batch = batchOf([])
let dockOpen = false
let applyAll = false
/** 拖着东西停在哪：某个文件夹那一行，或整个列表（row 是 -1）。 */
let over: { row: number } | null = null
let big: Big | null = null
/** 选中的，用 pickKey 记；换文件夹就清空。 */
let picked = new Map<string, Named>()
/** 正在填新名字。item 是空的就是新建文件夹。字放在这里，列表重画也不丢。 */
type Edit = { item: Row | null; value: string; busy: boolean }
let edit: Edit | null = null
let editComposing = false
let manage: ManageView | null = null
/** 自己这次要删的全部名字；后台只给前几个，读过好几页时要靠它就地去掉。 */
let deleting: { path: string; items: Named[] } | null = null
/** 没有权限的提示条。存的是怎么说，换了语言跟着变。 */
let denied: (() => string) | null = null

type Dir = { path: string; rev: number; folders: string[]; files: ListPage['files']; next: string | null; stale: boolean; pages: number; loading: boolean; fail: Fail | null; moreFailed: boolean }
const newDir = (path: string, rev: number): Dir => ({ path, rev, folders: [], files: [], next: null, stale: false, pages: 0, loading: false, fail: null, moreFailed: false })
let dir = newDir('', -1)
let rows: Row[] = []
/** 每次读文件夹一个编号；编号对不上的回答作废。 */
let loadId = 0

const log = (ev: string, e?: unknown) => {
  const x = e as { code?: unknown; message?: unknown; cause?: { code?: unknown } } | undefined
  console.warn('[共享空间]', ev, x?.code ?? '', x?.cause?.code ?? '', x?.message ?? '')
}
const request = createRequests((name, input, options) => (plugin.request as (n: string, i: unknown, o: object) => Promise<unknown>)(name, input, options), log)

// ---------- 改画面 ----------
const painted = new WeakMap<Element, string>()
/** 内容没变就不动页面；换掉时把焦点放回原来那个控件。 */
function paint(el: HTMLElement, html: string, key = html): boolean {
  if (painted.get(el) === key) return false
  painted.set(el, key)
  const had = el.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null
  const range = had instanceof HTMLInputElement && had.selectionStart !== null ? [had.selectionStart, had.selectionEnd!] as const : null
  el.innerHTML = html
  if (had) {
    const again = had.id ? document.getElementById(had.id) : had.dataset.act ? el.querySelector<HTMLElement>(`[data-act="${had.dataset.act}"]`) : null
    again?.focus({ preventScroll: true })
    if (range && again instanceof HTMLInputElement) {
      if (again.id === 'editInput' && edit) again.value = edit.value // 先有字才选得中
      again.setSelectionRange(...range)
    }
  }
  if (tipTarget && !tipTarget.isConnected) hideTip()
  return true
}
/** 表单只在换了一份或结构变化时重画，打字时不动它，中文输入法才不会被打断。 */
function paintForm(el: HTMLElement, make: (f: FormView) => string): void {
  if (paint(el, make(form), formIds.get(form.draft) + make({ ...form, draft: blank() }))) {
    const box = el.querySelector<HTMLInputElement>('#f-secret')
    if (box) box.value = secret
  }
}
/** 只改变了的地方，按钮不换掉：进度一秒变好几次，换掉的话人点到一半就落空。 */
function morph(old: Element, next: Element): void {
  for (const { name } of [...old.attributes]) if (!next.hasAttribute(name)) old.removeAttribute(name)
  for (const { name, value } of next.attributes) if (old.getAttribute(name) !== value) old.setAttribute(name, value)
  const [a, b] = [[...old.childNodes], [...next.childNodes]]
  b.forEach((n, i) => {
    const o = a[i]
    if (!o) old.append(n)
    else if (o instanceof Element && n instanceof Element && o.tagName === n.tagName && o.getAttribute('data-act') === n.getAttribute('data-act') && o.getAttribute('data-task') === n.getAttribute('data-task')) morph(o, n)
    else if (o.nodeType === Node.TEXT_NODE && n.nodeType === Node.TEXT_NODE) { if (o.nodeValue !== n.nodeValue) o.nodeValue = n.nodeValue }
    else o.replaceWith(n)
  })
  for (const o of a.slice(b.length)) o.remove()
}
function paintLive(el: HTMLElement, html: string): void {
  if (painted.get(el) === html) return
  painted.set(el, html)
  const next = document.createElement('div')
  next.id = el.id
  next.innerHTML = html
  morph(el, next)
  if (tipTarget && !tipTarget.isConnected) hideTip()
}
const show = (id: string, on: boolean) => { $(id).hidden = !on }

type Screen = 'boot' | 'down' | 'setup' | 'shell' | 'files'
function screen(): Screen {
  if (workerDown) return 'down'
  if (!state || (!state.conn && state.phase === 'connecting')) return 'boot'
  if (!state.conn || state.fail?.kind === 'no-secret') return 'setup'
  if (state.phase === 'failed') return 'shell'
  // 断网时还有能看的列表就留着，没有才换成整页说明。
  if (state.phase === 'reconnecting' && !(dir.rev === state.rev && (dir.pages > 0 || dir.path !== ''))) return 'shell'
  return 'files'
}

function render(): void {
  const s = screen()
  const withBar = s === 'shell' || s === 'files'
  paint($('conn'), withBar ? connBarHtml(state!, drawer, version) : appBarHtml(version))
  paint($('notices'), withBar ? noticesHtml(state!, ui.keyNoticeSeen, retrying, denied, state!.phase === 'connected' && skill?.install === null && !drawer) : '')
  if (withBar && drawer) paintForm($('drawer'), (f) => drawerHtml(f, confirming, state!.phase === 'connected', batch.live.length, changingText(manage), skill ? skillHtml(skill, skillBusy) : '', languageHtml(language, languageSaved)))
  else paint($('drawer'), '')

  show('full', s !== 'files')
  show('files', s === 'files')
  $('full').className = s === 'setup' ? 'setup-scroll' : 'state-stage'
  if (s === 'setup') paintForm($('full'), (f) => setupHtml(f, state!, skill && (skill.install || skillStuck(skill)) ? skillHtml(skill, skillBusy) : '', languageHtml(language, languageSaved))) // 断开以后也要能移除
  else if (s === 'shell') paint($('full'), shellHtml(state!, retrying))
  else if (s === 'boot') paint($('full'), '<div class="state-card"><span class="spinner"></span></div>')
  else if (s === 'down') paint($('full'), stateCard(ICONS.alertLg, 'warn', T.conn.down, T.conn.downDesc, `<button type="button" class="btn btn-primary btn-sm" data-act="boot">${T.btn.retry}</button>`))
  else renderFiles()

  const dock = withBar && transfers.tasks.length > 0
  paintLive($('dock'), dock ? dockHtml(transfers, batch, dockOpen && !(s === 'files' && (big || transfers.conflict)), state!.conn!.bucket) : '')

  placeToast()
}

/** 排序或筛选要用到全部内容，但还没取完。 */
const incomplete = () => needsAll(ui) && dir.next !== null
const waiting = () => (dir.pages === 0 && !dir.fail) || incomplete()

const online = () => state?.phase === 'connected'
/** 确认条跟在要删的那一行下面；多选的、那一行没画出来的，放在列表上方。 */
function barRow(): number {
  if (manage?.kind !== 'delete' || manage.count !== 1 || manage.path !== dir.path || waiting()) return -1
  if (manage.phase !== 'counting' && manage.phase !== 'confirm') return -1
  const key = pickKey(manage.items[0]!)
  return rows.findIndex((r) => pickKey(r) === key)
}
const editKey = () => (edit?.item ? pickKey(edit.item) : null)
function fillEdit(): void {
  const box = document.querySelector<HTMLInputElement>('#editInput')
  if (box && edit && box.value !== edit.value && !editComposing) box.value = edit.value
}

function renderFiles(): void {
  const selecting = picked.size > 0
  if (selecting && $('toolbar').contains(document.activeElement)) wrap.focus({ preventScroll: true })
  show('selectBar', selecting)
  show('toolbar', !selecting)
  if (selecting) paint($('selectBar'), selectBarHtml(picked.size, online()))
  wrap.classList.toggle('has-selection', selecting)
  paint($('newFolderBtn'), ICONS.folderPlus)
  ;($('newFolderBtn') as HTMLButtonElement).disabled = !online()
  paint($('opsEdit'), edit && !edit.item ? editRowHtml('folder', { label: T.manage.newFolderLabel, ok: T.btn.create, busy: edit.busy }) : '')
  paintLive($('opsBar'), manage && barRow() < 0 ? manageHtml(manage, state!.conn!.bucket) : '')
  fillEdit()
  paint($('crumbs'), crumbsHtml(ui.path))
  paint($('colHead'), colHeadHtml(ui, selecting))
  paint($('uploadBtn'), `${ICONS.upload}<span class="btn-label-hide-narrow">${T.btn.upload}</span>`)
  ;($('uploadBtn') as HTMLButtonElement).disabled = state!.phase !== 'connected'
  paint($('overlay'), over && over.row < 0 ? overlayHtml(labelOf(ui.path)) : '')
  if (paint($('card'), big ? bigHtml(big, labelOf(big.path)) : transfers.conflict ? conflictHtml(transfers.conflict, transfers.conflicts - 1) : '')) {
    const all = document.querySelector<HTMLInputElement>('#conflictAll')
    if (all) all.checked = applyAll
  }
  paint($('sortBtn'), ICONS.sort)
  $('uploadBtn').dataset.tip = $('uploadHint').textContent = T.files.uploadTip
  $('sortBtn').dataset.tip = T.files.sortedBy(sortLabel(ui))
  paint($('searchIcon'), ICONS.search)
  paint($('filterClear'), ICONS.close)
  if (filterInput.value !== ui.filter && !composing) filterInput.value = ui.filter
  show('filterClear', ui.filter !== '' && !incomplete())
  show('filterSpin', ui.filter !== '' && incomplete() && !dir.moreFailed)

  const strip = incomplete() && !dir.moreFailed
  show('strip', strip)
  if (strip) paint($('strip'), `<span class="spinner" style="width:12px;height:12px"></span><span>${(ui.filter.trim() ? T.files.filtering : T.files.sorting)(count(dir.folders.length + dir.files.length))}</span>`)

  let card = ''
  if (dir.fail) {
    const t = failText(dir.fail, state!.conn!.bucket)
    card = dir.fail.kind === 'denied' ? deniedHtml(dir.path) : brokenHtml(dir.path, T.files.broken, state!.phase === 'reconnecting' ? T.files.brokenOffline : t.desc)
  } else if (incomplete() && dir.moreFailed) card = brokenHtml(dir.path, T.files.unread, T.files.unreadDesc)
  else if (!waiting() && rows.length === 0 && dir.next === null) card = ui.filter.trim() ? noMatchHtml(ui.filter.trim()) : emptyHtml(dir.path)
  show('state', card !== '')
  show('wrap', card === '')
  if (card) paint($('state'), card)

  const hasSummary = !waiting() && !dir.fail && !(card && dir.moreFailed)
  show('summary', hasSummary)
  if (hasSummary) paint($('summary'), summaryHtml({ shown: rows.length, loaded: dir.folders.length + dir.files.length, complete: dir.next === null, loading: dir.loading, failed: dir.moreFailed, stale: dir.stale, filtering: ui.filter.trim() !== '' }))

  wrap.setAttribute('aria-busy', String(waiting()))
  if (card) return
  if (waiting()) {
    list.style.padding = ''
    paint(list, skeletonHtml())
  } else renderRows()
}

/** 每种行的高度，画出来以后量；宽窄不同高度不同。 */
const height = { folder: 40, file: 40 }
const GAP = 2
let barHeight = 0
function shape(): Rows {
  const n = rows.findIndex((r) => !r.folder)
  const folders = n < 0 ? rows.length : n
  const row = barRow()
  return { folders, files: rows.length - folders, folderHeight: height.folder, fileHeight: height.file, gap: GAP, extra: row < 0 ? null : { row, height: barHeight } }
}
function renderRows(again = true): void {
  if (editComposing && edit?.item) return // 正在用输入法选字，重画会打断
  const g = shape()
  const w = windowOf({ ...g, scrollTop: wrap.scrollTop, viewport: wrap.clientHeight })
  const editing = editKey()
  const now = new Date()
  list.style.padding = `${w.before}px 0 ${w.after}px`
  paint(list, rows.slice(w.from, w.to).map((r, i) => {
    const at = w.from + i
    const html = editing === pickKey(r)
      ? editRowHtml(r.folder ? 'folder' : kindOf(r.name), { label: T.manage.renameLabel, ok: T.btn.confirm, busy: edit!.busy, height: r.folder ? height.folder : height.file })
      : rowHtml(r, at, at === focused, now, at === over?.row, picked.has(pickKey(r)))
    return at === g.extra?.row ? `${html}<div class="bar-slot" id="rowBar"></div>` : html
  }).join(''))
  fillEdit()
  const slot = document.getElementById('rowBar')
  if (slot) paintLive(slot, manageHtml(manage!, state!.conn!.bucket))
  wrap.setAttribute('aria-rowcount', String(rows.length))
  if (focused >= 0) wrap.setAttribute('aria-activedescendant', `row-${focused}`)
  else wrap.removeAttribute('aria-activedescendant')
  const folder = list.querySelector<HTMLElement>('.file-row.is-folder')?.offsetHeight || height.folder
  const file = list.querySelector<HTMLElement>('.file-row:not(.is-folder)')?.offsetHeight || height.file
  const bar = slot ? slot.offsetHeight + GAP : barHeight
  if (again && (folder !== height.folder || file !== height.file || bar !== barHeight)) {
    Object.assign(height, { folder, file })
    barHeight = bar
    renderRows(false)
  }
}
const topOfRow = (i: number) => topOf(shape(), i)

/** 重新排好要显示的行。上面多出文件夹时跟着挪滚动位置，正在用的那一行不跳，没有就让最上面那行不跳；键盘停在哪一行也不变。 */
function rebuild(): void {
  const g = shape()
  const before = g.folders
  const at = rows[focused]
  const busy = g.extra?.row ?? rows.findIndex((r) => pickKey(r) === editKey()) // 在改名，或在问要不要删
  const seen = (i: number) => i >= 0 && topOf(g, i + 1) > wrap.scrollTop && topOf(g, i) < wrap.scrollTop + wrap.clientHeight
  // 停在最上面又没在忙，就不挪，新来的直接看得到。
  const held = seen(busy) ? busy : wrap.scrollTop === 0 ? -1 : seen(focused) ? focused : rows.findIndex((_, i) => seen(i))
  const keep = rows[held]
  rows = incomplete() ? [] : buildView({ ...ui, folders: dir.folders, files: dir.files, multiPage: dir.pages > 1 || dir.next !== null })
  if (!incomplete()) {
    const there = new Set(rows.map(pickKey))
    for (const key of picked.keys()) if (!there.has(key)) picked.delete(key)
    if (edit?.item && !there.has(pickKey(edit.item))) edit = null
  }
  const placeOf = (r: Row) => rows.findIndex((x) => pickKey(x) === pickKey(r))
  if (at) {
    const i = placeOf(at)
    if (i >= 0) focused = i
  }
  if (!keep) return
  // 文件会因为改了大小、时间而换位置，不能跟着它走，只看前面多了几个文件夹。
  const added = keep.folder ? placeOf(keep) - held : shape().folders - before
  if (added > 0 && rows.length > 0) {
    render()
    wrap.scrollTop += added * (height.folder + GAP)
  }
}

// ---------- 后台 ----------
let saveTimer: ReturnType<typeof setTimeout> | undefined
/** 打字时攒一下再存；换文件夹、改排序马上存，页面随时可能被换掉。 */
function saveUi(wait = 0): void {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    ui.draft = drawer || screen() === 'setup' ? { ...form.draft } : null
    request('ui.save', ui).catch((e: unknown) => log('记不住界面状态', e))
  }, wait)
}

const spaceOf = (c: SavedConn | null) => c && JSON.stringify([c.endpoint, c.bucket, c.startFolder])
function applyState(next: ConnState): void {
  if (state && next.rev < state.rev) return
  const before = state
  state = next
  workerDown = false
  if (next.conn && before?.conn && spaceOf(before.conn) !== spaceOf(next.conn)) Object.assign(ui, { path: '', filter: '' })
  if (before?.rev !== next.rev) { big = null; denied = null; edit = null; picked.clear() }
  if (before?.phase === 'reconnecting' && next.phase === 'connected' && before.rev === next.rev) say(T.conn.back)
  if (next.fail?.kind === 'no-secret' && before?.fail?.kind !== 'no-secret') form = next.conn ? formOf(next.conn) : newForm(blank())
  const readable = next.phase === 'connected' || next.phase === 'reconnecting'
  if (readable && dir.rev !== next.rev) return void load(ui.path)
  if (next.phase === 'connected') {
    if (dir.stale || dir.fail) return void load(ui.path, dir.stale)
    if (dir.moreFailed) return void more()
  }
  render()
}

async function ask(path: string, rev: number, token: string | null): Promise<ListAnswer> {
  try {
    return await request('files.list', { rev, path, token })
  } catch (e) {
    const { code } = e as { code?: string }
    log('读取文件夹出错', e)
    return { ok: false, rev, fail: { kind: (code === 'timeout' ? 'timeout' : 'unknown') satisfies FailKind, ...(code ? { code } : {}) } }
  }
}

/** 正在读的时候传进来的文件夹。读到的内容可能还没有它们，读完要补上。 */
let late: string[] = []
/** keep：先留着现在的内容，新的到了再换。 */
async function load(path: string, keep = false): Promise<boolean> {
  if (!state) return false
  const id = ++loadId
  late = []
  const { rev } = state
  if (!(keep && dir.path === path && dir.rev === rev && dir.pages > 0)) {
    dir = newDir(path, rev)
    rows = []
    focused = -1
    wrap.scrollTop = 0
  }
  dir.loading = true
  render()
  const a = await ask(path, rev, null)
  if (id !== loadId) return false
  dir.loading = false
  if (!a.ok) {
    if (a.fail.code === 'STALE') { // 连接刚换过；新状态会推过来，这里再问一次以防漏掉
      dir.rev = -1
      void refreshState()
      return false
    }
    if (!keep || dir.pages === 0) dir.fail = a.fail
    render()
    return false
  }
  dir = { ...newDir(path, rev), folders: a.page.folders, files: a.page.files, next: a.page.next, stale: a.page.stale, pages: 1 }
  for (const name of late) putName(folderRow(name))
  rebuild()
  if (focused >= rows.length) focused = -1
  render()
  fill()
  return true
}

async function more(): Promise<void> {
  if (dir.loading || dir.next === null || dir.stale) return
  const id = loadId
  Object.assign(dir, { loading: true, moreFailed: false })
  render()
  const a = await ask(dir.path, dir.rev, dir.next)
  if (id !== loadId) return
  dir.loading = false
  if (a.ok) {
    const known = new Set(dir.folders)
    dir.folders = dir.folders.concat(a.page.folders.filter((f) => !known.has(f)))
    dir.files = dir.files.concat(a.page.files)
    dir.next = a.page.next
    dir.pages++
    rebuild()
  } else dir.moreFailed = true
  render()
  fill()
}
/** 快滚到底了，或者排序、筛选要用全部内容，就接着取。 */
function fill(): void {
  if (dir.next === null || dir.loading || dir.moreFailed || screen() !== 'files') return
  if (needsAll(ui) || wrap.scrollTop + wrap.clientHeight * 2 > wrap.scrollHeight) void more()
}

function go(path: string): void {
  if (path === ui.path) {
    void load(path, true).then((ok) => { if (ok && !dir.stale) say(T.files.refreshed) })
    return
  }
  leave()
  Object.assign(ui, { path, filter: '' })
  saveUi()
  void load(path)
  if (!panel.contains(document.activeElement) || document.activeElement === document.body) wrap.focus({ preventScroll: true })
}

function arrange(change: Partial<UiState>, wait = 0): void {
  Object.assign(ui, change)
  focused = -1
  wrap.scrollTop = 0
  saveUi(wait)
  rebuild()
  render()
  fill()
}
const sortBy = (k: SortBy) => arrange(ui.sortBy === k ? { sortDir: ui.sortDir === 'asc' ? 'desc' : 'asc' } : { sortBy: k, sortDir: 'asc' })

// ---------- 语言 ----------
/** Orca 现在的界面语言。面板里拿不到时看浏览器的。 */
const localeOf = (): string => orca.locale || navigator.language
/** 换成这种语言，并改好 panel.html 里写死的那些控件；其余的靠 render 重画。 */
function useLanguage(next: Language): void {
  language = next
  setLang(pickLang(next, localeOf()))
  document.documentElement.lang = pickLang(next, localeOf()) === 'zh' ? 'zh-CN' : 'en'
  document.title = T.app
  const labels = { files: T.files.region, uploadBtn: T.btn.upload, newFolderBtn: T.btn.newFolder, sortBtn: T.files.sort, filterInput: T.files.filter, filterClear: T.btn.clearFilter, wrap: T.files.list }
  for (const [id, text] of Object.entries(labels)) $(id).setAttribute('aria-label', text)
  $('newFolderBtn').dataset.tip = T.btn.newFolder
  filterInput.placeholder = T.files.filterHint
}
/** Orca 换了界面语言时没有通知，所以面板每次露出来都看一眼。 */
let toldLocale = localeOf()
function checkLocale(): void {
  if (document.hidden || localeOf() === toldLocale) return
  toldLocale = localeOf()
  useLanguage(language)
  render()
  void refreshState()
}
document.addEventListener('visibilitychange', checkLocale)
window.addEventListener('focus', checkLocale)
async function setLanguage(next: Language): Promise<void> {
  if (next === language && languageSaved) return
  const again = next === language
  toast.classList.remove('show') // 还是上一种语言写的
  useLanguage(next)
  languageSaved = true
  render()
  let saved = false
  let problem = () => T.language.notSaved
  try {
    saved = (await request('language.set', { language: next, locale: localeOf() })).saved
  } catch (e) {
    log('语言没记下来', e)
    problem = () => T.noAnswer
  }
  if (next !== language) return // 等回话时又换了别的，以后面那次为准
  languageSaved = saved
  if (!saved) say(problem(), 5_000)
  else if (again) say(T.language.saved)
  render()
  document.querySelector('.lang-fail')?.scrollIntoView({ block: 'nearest' }) // 面板矮的时候别被下面的按钮挡住
}

async function refreshState(): Promise<void> {
  try {
    const got = await request('conn.get', { locale: localeOf() })
    version = got.version
    skill = got.skill
    useLanguage(got.language)
    languageSaved = got.languageSaved
    applyTransfers(got.transfers)
    applyState(got.state)
    applyManage(got.manage)
  } catch (e) {
    log('问不到连接状态', e)
    workerDown = true
    version = null // 后台没了，不拿以前的版本顶上
    render()
  }
}

async function boot(): Promise<void> {
  workerDown = false
  render()
  try {
    const got = await request('conn.get', { locale: localeOf() })
    version = got.version
    skill = got.skill
    useLanguage(got.language)
    languageSaved = got.languageSaved
    ui = got.ui
    const { draft } = ui
    if (draft) form = newForm(draft)
    applyTransfers(got.transfers, true)
    manage = got.manage
    applyState(got.state)
    if (draft && screen() !== 'setup') { // 上次改设置改到一半
      drawer = true
      render()
    }
  } catch (e) {
    log('后台没有回应', e)
    workerDown = true
    version = null // 后台没了，不拿以前的版本顶上
    render()
  }
}

// ---------- 填写和修改连接 ----------
const NEEDED = ['endpoint', 'bucket', 'accessKey', 'secretKey'] as const
const ABOUT_ADDRESS: ReadonlySet<FailKind> = new Set(['address', 'dns', 'refused', 'timeout', 'scheme', 'not-s3', 'tls'])

async function submit(): Promise<void> {
  if (form.checking || !state) return
  const editing = drawer
  const input: ConnInput = { ...form.draft, secretKey: secret }
  const lacking = NEEDED.filter((k) => input[k].trim() === '' && !(k === 'secretKey' && editing && !form.replacing))
  if (lacking.length > 0) {
    Object.assign(form, { problem: () => T.conn.missing(lacking.map((k) => T.conn[k]).join(T.comma)), bad: new Set(lacking) })
    render()
    $(lacking[0] === 'secretKey' ? 'f-secret' : `f-${lacking[0]}`).focus()
    return
  }
  const mine = form
  Object.assign(form, { checking: true, problem: null, bad: new Set() })
  render()
  try {
    const a = await request('conn.save', input)
    if (mine !== form) return applyState(a.state) // 等的时候已经关掉了
    form.checking = false
    if (a.ok) {
      secret = ''
      drawer = false
      form = newForm(blank())
      ui.keyNoticeSeen = false
      applyState(a.state)
      saveUi()
      say(a.startFolderEmpty ? T.conn.doneEmpty : editing ? T.conn.applied : T.conn.done, a.startFolderEmpty ? 5000 : undefined)
      return
    }
    if (!a.superseded) {
      form.problem = () => failText(a.fail, input.bucket).short
      form.bad = new Set(ABOUT_ADDRESS.has(a.fail.kind) ? ['endpoint'] : a.fail.kind === 'bucket' ? ['bucket'] : a.fail.kind === 'auth' ? ['accessKey', 'secretKey'] : a.fail.kind === 'no-secret' ? ['secretKey'] : [])
      if (a.fail.kind === 'denied') form.advOpen = true
    }
  } catch (e) {
    log('检查连接出错', e)
    form.checking = false
    form.problem = () => T.noAnswer
  }
  render()
}

function openDrawer(): void {
  drawer = true
  confirming = false
  secret = ''
  form = formOf(state!.conn!)
  render()
  saveUi()
}
function closeDrawer(): void {
  if (form.checking) return say(T.conn.wait)
  if (form.problem) say(T.conn.restored)
  drawer = confirming = false
  secret = ''
  form = newForm(blank())
  render()
  saveUi()
}

/** 装上或移除 AI 技能，马上生效。 */
async function setSkill(install: boolean, quiet = false): Promise<void> {
  if (skillBusy) return
  skillBusy = true
  render()
  try {
    skill = await request('skill.set', { install })
    const wrong = skill.saveFailed || skill.places.some((p) => p.fail)
    if (wrong && !(quiet && !skill.saveFailed)) say(install ? T.skill.installedPartly : T.skill.removedPartly, 5_000)
    else if (!quiet) say(install ? T.skill.installedNow : T.skill.removedNow)
  } catch (e) {
    log('AI 技能没改成', e)
    say(T.noAnswer)
  }
  skillBusy = false
  render()
}

async function disconnect(): Promise<void> {
  try {
    const a = await request('conn.disconnect')
    drawer = confirming = false
    secret = ''
    form = newForm(blank())
    ui = freshUi()
    loadId++
    dir = newDir('', -1)
    rows = []
    manage = null
    edit = null
    picked.clear()
    applyState(a.state)
    say(a.secretLeft ? T.conn.secretLeft : T.conn.disconnected, a.secretLeft ? 6000 : undefined)
  } catch (e) {
    log('断开出错', e)
    say(T.conn.cantDisconnect)
  }
}

// ---------- 传输 ----------
const labelOf = (path: string) => (path === '' ? T.allFiles : shownName(crumbsOf(path).at(-1)!))
const fine = (what: string, p: Promise<unknown>) => { p.catch((e: unknown) => { log(what, e); say(T.noAnswer) }) }

/** 正在看的文件夹里多了东西，就悄悄再读一次。读过好几页的不动，免得滚动位置跳走。 */
let refreshTimer: ReturnType<typeof setTimeout> | undefined
function refreshSoon(): void {
  refreshTimer ??= setTimeout(() => {
    refreshTimer = undefined
    if (screen() === 'files' && state!.phase === 'connected' && dir.pages === 1 && !dir.loading) void load(ui.path, true)
  }, 1_200)
}

/** 正在看的文件夹里多出一个文件夹：就地补一行，不重读，翻过好几页的也能补。 */
function showFolder(name: string): void {
  if (dir.loading) late.push(name)
  if (dir.pages === 0 || dir.folders.includes(name)) return
  putName(folderRow(name))
  rebuild()
}

function applyTransfers(next: TransferState, quiet = false): void {
  const before = new Map(transfers.tasks.map((t) => [t.id, t]))
  const last = new Set(batch.live.length > 0 ? batch.all.map((t) => t.id) : [])
  if (next.conflict?.task !== transfers.conflict?.task || next.conflict?.file !== transfers.conflict?.file) applyAll = false
  transfers = next
  batch = batchOf(next.tasks)
  if (!quiet && state?.conn) {
    const here = `${state.conn.startFolder ? `${state.conn.startFolder}/` : ''}${dir.path}`
    for (const t of next.tasks) {
      const old = before.get(t.id)
      if (t.dir === 'up' && t.filesDone > (old?.filesDone ?? 0)) {
        if (here.startsWith(t.remote)) refreshSoon()
        const folder = newFolder(here, t)
        if (folder !== null) showFolder(folder)
      }
      if (t.status !== 'failed' || old?.status === 'failed') continue
      dockOpen = true
      if (t.dir === 'up' && t.fail?.kind === 'denied') denied = () => T.transfer.cantUploadTo(placeName(t.target))
    }
    // 很小的文件可能一出现就已经传完，也要算上。
    const ended = batch.live.length > 0 ? [] : next.tasks.filter((t) => last.has(t.id) || !before.has(t.id))
    if (ended.length > 0) {
      const failed = ended.filter((t) => t.status === 'failed').length
      const [one] = ended
      if (failed > 0) say(T.transfer.someNotDone(failed), 4_000)
      else if (ended.length === 1) say(one!.dir === 'up' ? T.transfer.uploaded(nameOf(one!)) : T.transfer.savedAs(one!.target))
      else say(T.transfer.allDone(ended.length))
    }
  }
  if (next.tasks.length === 0) dockOpen = false
  render()
}

const PICK_TEXT = { 'no-picker': 'noPicker', 'pick-failed': 'pickFailed', 'cant-write': 'cantWrite', 'no-path': 'noPath', 'not-started': 'notStarted' } as const
let againUntil = 0
/** 回答有没有去开窗口。上一个窗口还没关时先说一声，再点一次才重开。 */
function pickFiles(folder: boolean, at = { rev: state!.rev, path: ui.path }): boolean {
  if (blocked(at.path)) return false
  const again = transfers.picking
  if (again && Date.now() > againUntil) {
    againUntil = Date.now() + 15_000
    say(T.transfer.pickerOpen, 6_000)
    return false
  }
  againUntil = 0
  fine('打不开选择窗口', request('transfer.pick', { ...at, folder, again }))
  return true
}
const uploadMenu = (anchor: HTMLElement) => openMenu(anchor, [
  { html: `<span class="menu-item-left">${ICONS.doc}<span>${T.files.menu.uploadFiles}</span></span>`, run: () => pickFiles(false) },
  { html: `<span class="menu-item-left">${ICONS.folder}<span>${T.files.menu.uploadFolder}</span></span>`, run: () => pickFiles(true) }
])
function download(items: Named[]): void {
  if (!online()) return say(T.transfer.downloadOffline)
  say(items.length === 1 ? T.transfer.downloading(shownName(items[0]!.name)) : T.transfer.downloadingMany(items.length))
  const at = { rev: state!.rev, path: dir.path }
  for (const part of splitItems(items.map(({ name, folder }) => ({ name, folder })))) fine('下载没开始', request('transfer.download', { ...at, items: part }))
}
function resolve(action: 'replace' | 'both' | 'skip', all = applyAll): void {
  const { conflict: c, conflicts } = transfers
  if (!c) return
  const n = all ? conflicts : 1
  applyAll = false
  fine('重名没处理成', request('transfer.resolve', { task: c.task, file: c.file, action, all }))
  say((action === 'skip' ? T.transfer.skipped : action === 'replace' ? T.transfer.replacing : T.transfer.keptBoth)(n))
}

async function dropped(entries: FileSystemEntry[], path: string): Promise<void> {
  if (blocked(path)) return
  const to = { rev: state!.rev, path }
  let d
  try {
    d = await look(entries)
  } catch (e) {
    log('拖进来的东西读不了', e)
    return say(T.transfer.unread, 4_000)
  }
  if (d.big) {
    if (state?.rev !== to.rev) return
    big = { ...to, files: d.files, folders: d.folders }
    return render()
  }
  try {
    await handOver(d, to, request)
  } catch (e) {
    log('没把内容交完', e)
    if (blocked(path)) return
    // 清单里会标出「没读完」；自己点了取消的不用再说
    if (!transfers.tasks.some((t) => t.fail?.kind === 'unread' || t.name === d.name)) say(T.transfer.unread, 4_000)
  }
}

const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes('Files') ?? false
const canDrop = () => screen() === 'files' && state!.phase === 'connected'
const setOver = (next: typeof over) => { if (next?.row !== over?.row) { over = next; render() } }
const rowUnder = (e: DragEvent) => {
  const el = (e.target as Element).closest<HTMLElement>('[data-idx]')
  const i = el ? Number(el.dataset.idx) : -1
  return rows[i]?.folder ? i : -1
}
// 整个页面都要接住，否则松手时浏览器会离开面板去打开那个文件。
document.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return
  e.preventDefault()
  const ok = canDrop() && $('files').contains(e.target as Node)
  e.dataTransfer!.dropEffect = 'copy' // 现在不能传也要接住，才能告诉人为什么
  setOver(ok ? { row: rowUnder(e) } : null)
})
document.addEventListener('dragleave', (e) => { if (e.relatedTarget === null) setOver(null) })
document.addEventListener('dragend', () => setOver(null))
document.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return
  e.preventDefault()
  const row = canDrop() && $('files').contains(e.target as Node) ? rowUnder(e) : null
  setOver(null)
  // 这一步只能在事件里做，过后浏览器就不给了。
  const entries = [...e.dataTransfer!.items].map((x) => x.webkitGetAsEntry()).filter((x) => x !== null)
  if (row === null) return say(T.transfer.connectFirst)
  if (entries.length > 0) void dropped(entries, row < 0 ? ui.path : childPath(dir.path, rows[row]!.name))
})

// ---------- 新建、改名、删除 ----------
const focusEdit = (from: number, to: number) => {
  const box = document.querySelector<HTMLInputElement>('#editInput')
  box?.focus({ preventScroll: true })
  box?.setSelectionRange(from, to)
}
/** 正在改名或删除的文件夹里，先不传。 */
function blocked(path: string): boolean {
  if (!manage || (manage.phase !== 'running' && manage.phase !== 'stopped')) return false
  const roots = [...manage.items.filter((x) => x.folder).map((x) => x.name), ...(manage.to !== null && manage.items[0]!.folder ? [manage.to] : [])]
  if (!roots.some((name) => path.startsWith(childPath(manage!.path, name)))) return false
  say(T.transfer.inManage, 4_000)
  return true
}
/** 一次只做一件。正在做的、停在半路的，要先了结。 */
function occupied(): boolean {
  if (!online()) { say(T.manage.offline); return true }
  if (manage?.phase === 'running' || manage?.phase === 'stopped' || (manage?.phase === 'counting' && manage.kind === 'rename')) {
    say(manage.phase === 'stopped' ? T.manage.settleFirst : T.manageFail.inManage, 4_000)
    return true
  }
  return false
}
const asking = (v: ManageView | null) => v?.kind === 'delete' && (v.phase === 'counting' || v.phase === 'confirm')
const tell = (id: string, act: 'confirm' | 'cancel' | 'resume' | 'undo' | 'dismiss') =>
  fine('没做成', request('manage.act', { id, act }).then((a) => { if (!a.ok && a.fail.kind !== 'gone' && a.fail.kind !== 'not-ready') refuse(a.fail, (how) => T.manage[how].act) }))
function cancelAsking(): void {
  if (!manage || !asking(manage)) return
  tell(manage.id, 'cancel')
  manage = null
}
/** 离开这个文件夹：没填完的名字、没确认的删除、选中的都作废。 */
function leave(): void {
  edit = null
  editComposing = false
  picked.clear()
  cancelAsking()
}
/** 没做成，说为什么。没有权限的另外留一条，免得一闪就过去了。 */
function refuse(fail: ManageFail, what: (how: 'not' | 'cant') => string): void {
  if (fail.kind === 'denied') { denied = () => what('cant'); say(T.manage.denied) }
  else say(what('not') + T.colon + manageFailText(fail, state?.conn?.bucket ?? ''), 5_000)
  render()
}

function startEdit(item: Row | null): void {
  if (occupied()) return
  cancelAsking()
  picked.clear()
  edit = { item, value: item ? item.name : T.btn.newFolder, busy: false }
  if (item) focusRow(rows.indexOf(item))
  render()
  const dot = item && !item.folder ? item.name.lastIndexOf('.') : 0
  focusEdit(0, dot > 0 ? dot : edit.value.length)
}
function stopEdit(): void {
  edit = null
  editComposing = false
  render()
  wrap.focus({ preventScroll: true })
}
async function commitEdit(): Promise<void> {
  const mine = edit
  if (!mine || mine.busy || !state) return
  const { item, value } = mine
  if (item && value === item.name) return stopEdit()
  const at = { rev: state.rev, path: dir.path }
  mine.busy = true
  render()
  let a: ManageAnswer
  try {
    a = item ? await request('manage.rename', { ...at, item: { name: item.name, folder: item.folder }, to: value }) : await request('manage.mkdir', { ...at, name: value })
  } catch (e) {
    log('名字没交上去', e)
    if (edit === mine) mine.busy = false
    say(T.noAnswer)
    return render()
  }
  mine.busy = false
  const what = (how: 'not' | 'cant') => (item ? T.manage[how].rename(shownName(item.name)) : T.manage[how].mkdir(value))
  if (!a.ok) {
    const { fail } = a
    if (edit !== mine) return refuse(fail, what)
    // 换个名字就行的，留着让人接着改。
    if (fail.kind === 'exists' || fail.kind === 'bad-name') {
      render()
      focusEdit(0, mine.value.length)
      return say(fail.kind === 'exists' ? T.manage.exists(value) : manageFailText(fail, ''), 4_000)
    }
    stopEdit()
    return refuse(fail, what)
  }
  if (edit === mine) stopEdit()
  if (item) return // 改得怎样，后台会接着说
  say(T.manage.created(value))
  if (state.rev === at.rev && dir.path === at.path) { putName({ name: value, folder: true, size: 0, mtime: 0 }); rebuild(); showRow(`${value}/`) }
}

const folderRow = (name: string): Row => ({ name, folder: true, size: 0, mtime: 0 })
/** 就地改列表，不用重读，滚动位置也不动。 */
function putName(r: Row): void {
  if (r.folder) {
    if (dir.folders.includes(r.name)) return
    const i = dir.folders.findIndex((x) => x > r.name)
    dir.folders = i < 0 ? [...dir.folders, r.name] : dir.folders.toSpliced(i, 0, r.name)
  } else {
    const i = dir.files.findIndex((x) => x[0] > r.name)
    // 比已经取到的都靠后，等往下滚时自然会取到。
    if (i < 0 && dir.next !== null) return
    dir.files = i < 0 ? [...dir.files, [r.name, r.size, r.mtime]] : dir.files.toSpliced(i, 0, [r.name, r.size, r.mtime])
  }
}
function dropNames(items: Named[]): void {
  const gone = new Set(items.map(pickKey))
  dir.folders = dir.folders.filter((name) => !gone.has(`${name}/`))
  dir.files = dir.files.filter(([name]) => !gone.has(name))
}
function showRow(key: string): void {
  const i = rows.findIndex((r) => pickKey(r) === key)
  if (i >= 0) focusRow(i)
  else render()
}

function askDelete(items: Named[]): void {
  if (items.length === 0 || occupied()) return
  edit = null
  const list = items.map(({ name, folder }) => ({ name, folder }))
  if (splitItems(list).length > 1) return say(T.manage.tooMany, 4_000)
  deleting = { path: dir.path, items: list }
  const at = { rev: state!.rev, path: dir.path }
  const what = (how: 'not' | 'cant') => (list.length === 1 ? T.manage[how].delete(shownName(list[0]!.name)) : T.manage[how].deleteMany(count(list.length)))
  fine('删除没开始', request('manage.count', { ...at, items: list }).then((a) => { if (!a.ok) refuse(a.fail, what) }))
}

/** 做完了，正在看的地方要跟着变。 */
function settle(v: Pick<ManageView, 'kind' | 'path' | 'items' | 'to'>, clean: boolean): void {
  const inside = v.items.find((x) => x.folder && ui.path.startsWith(childPath(v.path, x.name)))
  if (inside && clean) { // 正在看的文件夹自己被改名或删掉了
    const old = childPath(v.path, inside.name)
    return go(v.kind === 'rename' ? childPath(v.path, v.to!) + ui.path.slice(old.length) : v.path)
  }
  if (dir.path !== v.path || dir.pages === 0) return
  const [one] = v.items
  if (clean && v.kind === 'rename' && one) {
    const old = rows[focused]
    const size = dir.files.find(([name]) => name === one.name)?.[1] ?? 0
    dropNames([one])
    const next: Row = { name: v.to!, folder: one.folder, size: one.folder ? 0 : size, mtime: one.folder ? 0 : Date.now() }
    putName(next)
    rebuild()
    if (old && pickKey(old) === pickKey(one)) showRow(pickKey(next))
  } else if (clean && v.kind === 'delete' && deleting?.path === v.path) {
    dropNames(deleting.items)
    rebuild()
    focused = Math.min(focused, rows.length - 1)
  } else return void load(ui.path, true) // 只做了一部分，或不知道都有哪些：老实重读
  render()
  if (dir.pages === 1) refreshSoon()
  fill()
}

function applyManage(next: ManageView | null): void {
  const before = manage?.id === next?.id ? manage : null
  // 问的时候人已经去了别的文件夹：不在看不见的地方等着确认。
  if (next && asking(next) && next.path !== ui.path) { tell(next.id, 'cancel'); manage = null; return render() }
  manage = next
  if (next?.phase === 'running' && next.kind === 'delete') picked.clear()
  if (next?.phase === 'ended' && before?.phase !== 'ended') { picked.clear(); settle(next, false) }
  render()
  if (next?.phase !== 'confirm' || before?.phase === 'confirm') return
  const row = barRow()
  if (row >= 0) { // 那一行可能滚到外面了，连同确认条一起露出来
    const [top, bottom] = [topOfRow(row), topOfRow(row + 1) + 8]
    if (bottom > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = bottom - wrap.clientHeight
    if (top < wrap.scrollTop) wrap.scrollTop = top
    render()
  }
  const el = document.activeElement
  if (el === document.body || el === wrap || $('selectBar').contains(el) || el?.closest('.inline-confirm-bar')) panel.querySelector<HTMLElement>('[data-act="manage"][data-how="cancel"]')?.focus({ preventScroll: true })
}
function noteManage(n: ManageNote): void {
  if (manage && manage.kind === n.op) manage = null
  const what = () => subject(n)
  if (n.kind === 'failed') {
    refuse(n.fail!, (how) => (n.op === 'rename' ? T.manage[how].rename(what()) : n.count > 1 ? T.manage[how].deleteMany(count(n.count)) : T.manage[how].delete(what())))
    if (n.fail!.kind === 'gone' && dir.path === n.path) void load(ui.path, true)
    return
  }
  if (n.kind === 'undone') say(T.manage.undoneNote(what()))
  else if (n.kind === 'renamed') say(T.manage.renamedNote(n.to!))
  else say(n.count > 1 ? T.manage.deletedManyNote(count(n.count)) : T.manage.deletedNote(what()))
  if (n.rev === state?.rev && n.kind === 'undone') { if (dir.path === n.path) refreshSoon() }
  else if (n.rev === state?.rev) settle({ kind: n.op, path: n.path, items: n.op === 'delete' && deleting?.path === n.path ? deleting.items : n.items, to: n.to }, true)
  render()
}
function togglePick(r: Row): void {
  const key = pickKey(r)
  if (!picked.delete(key)) picked.set(key, { name: r.name, folder: r.folder })
  render()
}

async function retry(): Promise<void> {
  if (retrying) return
  retrying = true
  render()
  try {
    applyState(await request('conn.retry'))
  } catch (e) {
    log('重试出错', e)
    say(T.noAnswer)
  }
  retrying = false
  render()
}

// ---------- 提示、菜单、复制 ----------
let toastTimer: ReturnType<typeof setTimeout> | undefined
function say(text: string, ms = 2300): void {
  toast.textContent = text
  toast.classList.add('show')
  placeToast()
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toast.classList.remove('show'), ms)
}

/** 提示不能盖住要点的按钮和要看的字：从底部往上找空处，找不到就先不显示。 */
const AVOID = '.conflict-card, .inline-confirm-bar, .inline-edit-row, .conn-drawer-foot, .state-card .btn, .setup-surface .btn'
function placeToast(): void {
  if (!toast.classList.contains('show')) return
  const box = panel.getBoundingClientRect()
  const seen = (el: Element | null) => { const r = el?.getBoundingClientRect(); return r && r.height > 0 ? r : null }
  const h = toast.offsetHeight
  const [left, right] = [(box.width - toast.offsetWidth) / 2, (box.width + toast.offsetWidth) / 2]
  let bottom = Math.min(box.bottom - 6, ...['.transfer-dock', '#summary'].flatMap((s) => seen(document.querySelector(s))?.top ?? [])) - 8
  const walls = [...panel.querySelectorAll(AVOID)].map(seen).filter((r) => r !== null).sort((a, b) => b.bottom - a.bottom)
  for (const r of walls) if (bottom > r.top - 4 && bottom - h < r.bottom + 4 && r.left - box.left < right && r.right - box.left > left) bottom = r.top - 8
  toast.style.bottom = `${box.bottom - bottom}px`
  toast.classList.toggle('held', bottom - h < (seen(document.querySelector('.conn-bar'))?.bottom ?? box.top) + 2)
}

async function copy(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return say(done)
  } catch (e) {
    log('直接写剪贴板不行，换个办法', e)
  }
  const had = document.activeElement as HTMLElement | null
  const box = Object.assign(document.createElement('textarea'), { value: text })
  box.style.cssText = 'position:fixed;opacity:0'
  document.body.append(box)
  box.select()
  const ok = document.execCommand('copy')
  box.remove()
  had?.focus({ preventScroll: true })
  say(ok ? done : T.files.cantCopy)
}
const copyPath = (r: Row) => {
  const p = copyPathOf(state!.conn!, dir.path, r.folder ? `${r.name}/` : r.name)
  return copy(p, T.files.copied(p))
}

/** 放在锚点旁边，但不超出面板。 */
function place(el: HTMLElement, left: number, below: number, above: number, floor: number): void {
  const w = el.offsetWidth, h = el.offsetHeight
  const top = below + h > panel.clientHeight - 8 ? Math.max(floor, above - h) : below
  el.style.left = `${Math.max(8, Math.min(panel.clientWidth - w - 8, left))}px`
  el.style.top = `${Math.max(8, Math.min(panel.clientHeight - h - 8, top))}px`
}
type Item = { html: string; run: () => void; sep?: boolean; danger?: boolean; off?: boolean }
let items: Item[] = []
let menuOwner: HTMLElement | null = null
function openMenu(anchor: HTMLElement, next: Item[]): void {
  dismissTip(anchor)
  items = next
  menuOwner = anchor
  menu.innerHTML = next.map((m, i) => `${m.sep ? '<div class="menu-sep" role="separator"></div>' : ''}<button type="button" class="menu-item ${m.danger ? 'danger' : ''}" role="menuitem" data-item="${i}" ${m.off ? 'disabled' : ''}>${m.html}</button>`).join('')
  menu.classList.add('open')
  const a = anchor.getBoundingClientRect()
  place(menu, a.right - menu.offsetWidth, a.bottom + 4, a.top - 4, 40)
  menu.querySelector('button')?.focus({ preventScroll: true })
}
function closeMenu(refocus = false): void {
  if (!menuOwner) return
  const owner = menuOwner
  menuOwner = null
  menu.classList.remove('open')
  if (refocus) (owner.isConnected && !owner.closest('#list') ? owner : wrap).focus({ preventScroll: true })
  hideTip() // 焦点是还回去的，不是人走过去的
}
const sortMenu = (anchor: HTMLElement) => openMenu(anchor, (['name', 'size', 'time'] as const).map((k) => ({
  html: `<span class="menu-item-left">${T.files.by[k]}</span>${ui.sortBy === k ? `<span class="menu-check">${ui.sortDir === 'asc' ? '↑' : '↓'}</span>` : ''}`,
  run: () => sortBy(k)
})))
const rowMenu = (anchor: HTMLElement, r: Row) => openMenu(anchor, [
  ...(r.folder ? [{ html: `<span class="menu-item-left">${ICONS.folder}<span>${T.files.menu.open}</span></span>`, run: () => go(childPath(dir.path, r.name)) }] : []),
  { html: `<span class="menu-item-left">${ICONS.download}<span>${r.folder ? T.files.menu.downloadFolder : T.btn.download}</span></span>`, run: () => download([r]) },
  { html: `<span class="menu-item-left">${ICONS.copy}<span>${r.folder ? T.files.menu.copyFolderPath : T.files.menu.copyFilePath}</span></span>`, run: () => void copyPath(r) },
  { html: `<span class="menu-item-left">${ICONS.checkSquare}<span>${picked.has(pickKey(r)) ? T.files.menu.unpick : T.files.menu.pick}</span></span>`, run: () => togglePick(r) },
  { html: `<span class="menu-item-left">${ICONS.rename}<span>${T.files.menu.rename}</span></span>`, run: () => startEdit(r), sep: true, off: !online() },
  { html: `<span class="menu-item-left">${ICONS.trash}<span>${T.btn.remove}</span></span>`, run: () => askDelete([r]), danger: true, off: !online() }
])

/** 点一下会重画这一行，所以每次都现找按钮。 */
const menuButton = () => $(`row-${focused}`).querySelector<HTMLElement>('[data-act="row-menu"]')!

let tipTarget: HTMLElement | null = null
/** 已经点过或按 Esc 关掉的：鼠标离开它之前，不再出来。 */
let tipOff: HTMLElement | null = null
/** 只有用 Tab 走过去的焦点才带出提示。点过之后留下的、从选择窗口还回来的都不算。 */
let byTab = false
function showTip(el: HTMLElement): void {
  if (menuOwner || !el.dataset.tip) return
  tipTarget = el
  tooltip.textContent = el.dataset.tip
  tooltip.classList.add('show')
  const r = el.getBoundingClientRect()
  const above = r.top - tooltip.offsetHeight - 6
  place(tooltip, r.left + r.width / 2 - tooltip.offsetWidth / 2, above < 44 ? r.bottom + 6 : above, r.top - 6, 8)
}
function hideTip(): void {
  tipTarget = null
  tooltip.classList.remove('show')
}
function dismissTip(el = tipTarget): void {
  tipOff = el
  hideTip()
}

// ---------- 点击 ----------
const act: Record<string, (el: HTMLElement, row: Row | undefined) => void> = {
  boot: () => void boot(),
  retry: () => void retry(),
  'toggle-drawer': () => (drawer ? closeDrawer() : openDrawer()),
  'open-drawer': openDrawer,
  'close-drawer': closeDrawer,
  'set-language': (el) => void setLanguage(el.dataset.language as Language),
  'skill-install': () => void setSkill(true),
  'skill-remove': () => void setSkill(false),
  'skill-no': () => void setSkill(false, true),
  'skill-look': () => { openDrawer(); document.querySelector('.skill-box')?.scrollIntoView({ block: 'nearest' }) },
  'toggle-adv': () => { form.advOpen = !form.advOpen; render() },
  'toggle-secret': () => { form.showSecret = !form.showSecret; render() },
  'replace-secret': () => { form.replacing = true; render(); $('f-secret').focus() },
  'keep-secret': () => { form.replacing = false; secret = ''; render() },
  'ask-disconnect': () => { confirming = true; render(); panel.querySelector<HTMLElement>('[data-act="cancel-disconnect"]')?.focus() },
  'cancel-disconnect': () => { confirming = false; render() },
  disconnect: () => void disconnect(),
  'dismiss-key': () => { ui.keyNoticeSeen = true; saveUi(); render() },
  go: (el) => go(el.dataset.path!),
  up: () => go(parentPath(ui.path)),
  reload: () => void (dir.moreFailed ? more() : load(ui.path)),
  more: () => void more(),
  sort: (el) => sortBy(el.dataset.sort as SortBy),
  'sort-menu': sortMenu,
  'clear-filter': () => { arrange({ filter: '' }); filterInput.focus() },
  'copy-path': (_el, row) => { if (row) void copyPath(row) },
  'row-menu': (_el, row) => { if (row) rowMenu(menuButton(), row) },
  download: (_el, row) => { if (row) download([row]) },
  'toggle-pick': (_el, row) => { if (row) togglePick(row) },
  'clear-pick': () => { picked.clear(); cancelAsking(); render(); wrap.focus({ preventScroll: true }) },
  'download-picked': () => { download([...picked.values()]); picked.clear(); render(); wrap.focus({ preventScroll: true }) },
  'delete-picked': () => askDelete([...picked.values()]),
  'new-folder': () => startEdit(null),
  'edit-ok': () => void commitEdit(),
  'edit-cancel': stopEdit,
  manage: (el) => {
    const how = el.dataset.how as Parameters<typeof tell>[1]
    if (how === 'cancel' && asking(manage)) { cancelAsking(); render() }
    else tell(el.dataset.id!, how)
    wrap.focus({ preventScroll: true })
  },
  'upload-menu': uploadMenu,
  'toggle-dock': () => { dockOpen = !dockOpen; render() },
  'cancel-task': (el) => fine('取消不了', request('transfer.cancel', { id: el.dataset.id! })),
  'cancel-all': () => fine('取消不了', request('transfer.cancel', { id: null })),
  'retry-task': (el) => fine('重试不了', request('transfer.retry', { id: el.dataset.id! }).then(({ ok }) => { if (!ok) say(T.transfer.otherSpace, 4_000) })),
  'remove-task': (el) => fine('移除不了', request('transfer.clear', { id: el.dataset.id! })),
  'clear-done': () => fine('清除不了', request('transfer.clear', { id: null })),
  resolve: (el) => resolve(el.dataset.how as 'replace' | 'both' | 'skip'),
  'skip-all': () => resolve('skip', true),
  'big-pick': (el) => {
    if (!big) return
    if (!pickFiles(el.dataset.folder === '1', { rev: big.rev, path: big.path })) return
    // 文件和文件夹混着拖的，选完一种还留着另一种。
    if (el.dataset.folder === '1') big.folders = 0
    else big.files = 0
    if (big.files + big.folders === 0) big = null
    else big = { ...big }
    render()
  },
  'big-close': () => { big = null; render() },
  'dismiss-denied': () => { denied = null; render() }
}
panel.addEventListener('click', (e) => {
  const at = e.target as Element
  const item = at.closest<HTMLElement>('[data-item]')
  if (item) {
    const run = items[Number(item.dataset.item)]?.run
    closeMenu(true)
    return run?.()
  }
  const el = at.closest<HTMLElement>('[data-act]')
  const same = menuOwner !== null && el === menuOwner
  closeMenu()
  if (same) return
  const rowEl = at.closest<HTMLElement>('[data-idx]')
  const index = rowEl ? Number(rowEl.dataset.idx) : -1
  if (rowEl) { focused = index; render() }
  if (el) return act[el.dataset.act!]?.(el, rows[index])
  const row = rows[index]
  if (row && (e.ctrlKey || e.metaKey)) return togglePick(row)
  if (row?.folder) go(childPath(dir.path, row.name))
})
panel.addEventListener('change', (e) => { if ((e.target as Element).id === 'conflictAll') applyAll = (e.target as HTMLInputElement).checked })
panel.addEventListener('contextmenu', (e) => {
  const rowEl = (e.target as Element).closest<HTMLElement>('[data-idx]')
  if (!rowEl) return
  e.preventDefault()
  focused = Number(rowEl.dataset.idx)
  render()
  if (rows[focused]) rowMenu(menuButton(), rows[focused]!)
})
panel.addEventListener('submit', (e) => {
  e.preventDefault()
  void submit()
})

// ---------- 输入 ----------
let composing = false
filterInput.addEventListener('compositionstart', () => { composing = true })
filterInput.addEventListener('compositionend', () => { composing = false; arrange({ filter: filterInput.value }) })
filterInput.addEventListener('input', () => { if (!composing) arrange({ filter: filterInput.value }, 250) })
panel.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement
  if (el.id === 'editInput') { if (edit) edit.value = el.value }
  else if (el.id === 'f-secret') secret = el.value
  else if (el.dataset.field) {
    form.draft[el.dataset.field as keyof SavedConn] = el.value
    saveUi(250)
  }
})

panel.addEventListener('compositionstart', (e) => { if ((e.target as Element).id === 'editInput') editComposing = true })
panel.addEventListener('compositionend', (e) => {
  if ((e.target as Element).id !== 'editInput') return
  editComposing = false
  if (edit) edit.value = (e.target as HTMLInputElement).value
  if (screen() === 'files') render()
})

// ---------- 键盘 ----------
function focusRow(i: number): void {
  focused = Math.max(0, Math.min(rows.length - 1, i))
  const top = topOfRow(focused)
  const h = rows[focused]!.folder ? height.folder : height.file
  if (top < wrap.scrollTop) wrap.scrollTop = top
  else if (top + h + 16 > wrap.scrollTop + wrap.clientHeight) wrap.scrollTop = top + h + 16 - wrap.clientHeight
  render()
  wrap.focus({ preventScroll: true })
  fill()
}
document.addEventListener('keydown', (e) => { byTab = e.key === 'Tab' }, true)
document.addEventListener('pointerdown', () => { byTab = false }, true)
window.addEventListener('blur', () => { byTab = false })
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
  const { key } = e
  if (menuOwner) {
    const all = [...menu.querySelectorAll<HTMLElement>('button:not(:disabled)')]
    const at = all.indexOf(document.activeElement as HTMLElement)
    if (key === 'Escape' || key === 'Tab') closeMenu(true)
    else if (key === 'ArrowDown') all[(at + 1) % all.length]?.focus()
    else if (key === 'ArrowUp') all[(at - 1 + all.length) % all.length]?.focus()
    else return
    return e.preventDefault()
  }
  const el = document.activeElement
  if (el?.classList.contains('lang-option') && key.startsWith('Arrow')) {
    e.preventDefault()
    const all = LANGUAGE_ROW.options.map(([value]) => value)
    const next = all[(all.indexOf(language) + (key === 'ArrowRight' || key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]!
    void setLanguage(next)
    return $(`lang-${next}`).focus()
  }
  if (key === 'Escape') {
    dismissTip()
    if (over) setOver(null)
    else if (big) { big = null; render() }
    else if (transfers.conflict && screen() === 'files') resolve('skip', true)
    else if (edit) stopEdit()
    else if (confirming) { confirming = false; render() }
    else if (asking(manage) && screen() === 'files') { cancelAsking(); render(); wrap.focus({ preventScroll: true }) }
    else if (drawer) closeDrawer()
    else if (picked.size > 0) { picked.clear(); render() }
    else if (ui.filter) arrange({ filter: '' })
    else if (el === filterInput) wrap.focus()
    return
  }
  if (big || transfers.conflict || screen() !== 'files') return
  if (el === filterInput) {
    if (key === 'ArrowDown' && rows.length > 0) { e.preventDefault(); focusRow(0) }
    return
  }
  if (el instanceof HTMLInputElement) {
    if (el.id === 'editInput' && key === 'Enter') { e.preventDefault(); void commitEdit() }
    return
  }
  if (e.repeat && (key === 'Delete' || key === 'F2' || key === ' ')) return
  if (key === '/' && picked.size === 0) { e.preventDefault(); return filterInput.focus() }
  if (key === 'Backspace' && ui.path !== '') { e.preventDefault(); return go(parentPath(ui.path)) }
  if (el !== wrap && el !== document.body) return // 焦点在按钮上，按键归按钮
  const page = Math.max(1, Math.floor(wrap.clientHeight / (height.file + GAP)) - 1)
  const to = { ArrowDown: focused + 1, ArrowUp: focused - 1, PageDown: focused + page, PageUp: focused - page, Home: 0, End: rows.length - 1 }[key]
  if (to !== undefined && rows.length > 0) { e.preventDefault(); return focusRow(to) }
  const row = rows[focused]
  if (key === 'Delete') { e.preventDefault(); return askDelete(picked.size > 0 ? [...picked.values()] : row ? [row] : []) }
  if (key === 'F2' && row) { e.preventDefault(); return startEdit(row) }
  if (key === ' ' && row) { e.preventDefault(); return togglePick(row) }
  if (key === 'Enter' && row) {
    if (row.folder) go(childPath(dir.path, row.name))
    else rowMenu(menuButton(), row)
  }
})

// ---------- 悬停提示和滚动 ----------
panel.addEventListener('mouseover', (e) => {
  const el = (e.target as Element).closest<HTMLElement>('[data-tip]')
  if (el !== tipOff) tipOff = null
  if (el && el !== tipTarget && el !== tipOff) showTip(el)
  else if (!el) hideTip()
})
panel.addEventListener('mouseleave', () => { tipOff = null; hideTip() })
panel.addEventListener('focusin', (e) => {
  const el = (e.target as Element).closest<HTMLElement>('[data-tip]')
  if (byTab && el?.matches(':focus-visible')) showTip(el)
})
panel.addEventListener('focusout', hideTip)
wrap.addEventListener('scroll', () => {
  hideTip()
  if (menuOwner) closeMenu()
  if (screen() !== 'files' || waiting() || wrap.hidden) return
  renderRows()
  fill()
})
new ResizeObserver(() => {
  closeMenu()
  hideTip()
  if (state && screen() === 'files') { render(); fill() }
}).observe(panel)

// ---------- 开始 ----------
plugin.on('conn.changed', ({ version: v, ...next }) => { version = v; applyState(next) })
plugin.on('transfer.changed', (s) => applyTransfers(s))
plugin.on('manage.changed', applyManage)
plugin.on('manage.note', noteManage)
plugin.on('language.changed', (next) => { useLanguage(next.language); languageSaved = next.saved; render() })
plugin.on('skill.changed', (s) => { skill = s; render() })
plugin.on('transfer.note', ({ kind, count: n }) => {
  if (kind === 'in-manage') return say(T.transfer.noteInManage, 4_000)
  if (kind === 'picked') { if (batch.live.length > 0) say(T.transfer.started(n)) } // 已经传完的就不说「开始」了
  else say(T.transfer[PICK_TEXT[kind]], 6_000)
})
useLanguage(language) // 后台回话之前，先跟着 Orca
void boot()
