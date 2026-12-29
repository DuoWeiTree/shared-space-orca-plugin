// 列表怎么排、怎么筛、画哪几行。只有计算，不碰页面。
import type { FileEntry, Named, SortBy, SortDir, TransferView } from '../protocol.ts'

export type Row = { name: string; folder: boolean; size: number; mtime: number }
export type Query = { sortBy: SortBy; sortDir: SortDir; filter: string }
export type ViewInput = Query & {
  folders: string[]
  files: FileEntry[]
  /** 内容超过一页。这时按存储给的次序排，往下滚时已看过的行不会挪位。 */
  multiPage: boolean
}

const byName = new Intl.Collator('zh-CN', { numeric: true })

/** 只有「按名称从前往后、不筛选」能边滚边取，其他都得先取完。 */
export const needsAll = (q: Query): boolean => q.sortBy !== 'name' || q.sortDir !== 'asc' || q.filter.trim() !== ''

export function buildView(v: ViewInput): Row[] {
  const word = v.filter.trim().toLowerCase()
  const hit = (name: string) => word === '' || name.toLowerCase().includes(word)
  const sign = v.sortDir === 'asc' ? 1 : -1
  const names = (a: Row, b: Row) => (v.multiPage ? 0 : byName.compare(a.name, b.name))
  const arrange = (rows: Row[], by: SortBy, dir: number) => {
    if (by === 'name' && v.multiPage) return dir === 1 ? rows : rows.reverse()
    const value = (r: Row) => (by === 'size' ? r.size : r.mtime)
    return rows.sort((a, b) => (by === 'name' ? names(a, b) * dir : (value(a) - value(b)) * dir || names(a, b)))
  }
  const folders = v.folders.filter(hit).map((name): Row => ({ name, folder: true, size: 0, mtime: 0 }))
  const files = v.files.filter((f) => hit(f[0])).map(([name, size, mtime]): Row => ({ name, folder: false, size, mtime }))
  return [...arrange(folders, 'name', v.sortBy === 'name' ? sign : 1), ...arrange(files, v.sortBy, sign)]
}

const SPARE = 8

/** gap 算在每行下面；extra 是某一行下面多出来的一段，比如删除的确认条。 */
export type Rows = { folders: number; files: number; folderHeight: number; fileHeight: number; gap: number; extra?: { row: number; height: number } | null }

/** 文件夹行和文件行各自等高、文件夹在前，所以第几行在哪里可以直接算出来。 */
const plainTop = (g: Rows, i: number) => Math.min(i, g.folders) * (g.folderHeight + g.gap) + Math.max(0, i - g.folders) * (g.fileHeight + g.gap)
export const topOf = (g: Rows, i: number) => plainTop(g, i) + (g.extra && i > g.extra.row ? g.extra.height : 0)

export function windowOf(g: Rows & { scrollTop: number; viewport: number }) {
  const a = g.folderHeight + g.gap
  const b = g.fileHeight + g.gap
  const count = g.folders + g.files
  const rowAt = (at: number) => {
    let y = at
    if (g.extra) {
      const end = plainTop(g, g.extra.row + 1)
      if (y >= end) y = Math.max(end - 1, y - g.extra.height)
    }
    return y < g.folders * a ? Math.floor(y / a) : g.folders + Math.floor((y - g.folders * a) / b)
  }
  const total = topOf(g, count)
  const top = Math.max(0, Math.min(g.scrollTop, total - g.viewport))
  const from = Math.min(count, Math.max(0, rowAt(top) - SPARE))
  const to = Math.min(count, rowAt(top + g.viewport) + 1 + SPARE)
  return { from, to, before: topOf(g, from), after: total - topOf(g, to) }
}

// ---------- 多选 ----------
/** 文件夹和文件可以同名，所以文件夹的后面加斜杠。 */
export const pickKey = (r: Named) => (r.folder ? `${r.name}/` : r.name)

/** 一条消息装不下的，分成几条。 */
export function splitItems<T>(items: T[], limit = 48 * 1024): T[][] {
  const out: T[][] = []
  let size = Infinity
  for (const x of items) {
    const n = new TextEncoder().encode(JSON.stringify(x)).length + 1
    if (size + n > limit) { out.push([]); size = 0 }
    out.at(-1)!.push(x)
    size += n
  }
  return out
}

/** 上传到了东西，正在看的文件夹（完整前缀）里会多出哪个文件夹。没有，或说不准，就是 null。 */
export function newFolder(here: string, t: Pick<TransferView, 'remote' | 'kind' | 'name'>): string | null {
  if (t.remote === here) return t.kind === 'folder' ? t.name : null
  return t.remote.startsWith(here) ? t.remote.slice(here.length).split('/')[0]! : null
}
