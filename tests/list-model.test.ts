import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FailKind, ManageFailKind, FileEntry } from '../src/protocol.ts'
import { failText, manageFailText } from '../src/panel/copy.ts'
import { childPath, copyPathOf, crumbsOf, formatSize, formatTime, kindOf, parentPath } from '../src/panel/format.ts'
import { buildView, needsAll, newFolder, pickKey, splitItems, topOf, windowOf, type ViewInput } from '../src/panel/list-model.ts'

const base: ViewInput = {
  folders: ['素材', '报告10', '报告9'],
  files: [['b2.txt', 5, 300], ['b10.txt', 1, 100], ['啊.png', 9, 200], ['A.txt', 5, 400]] as FileEntry[],
  multiPage: false, sortBy: 'name', sortDir: 'asc', filter: ''
}
const names = (over: Partial<ViewInput> = {}) => buildView({ ...base, ...over }).map((r) => r.name)

test('文件夹始终在前；名字按数字、中文拼音、英文，数字比大小', () => {
  assert.deepEqual(names(), ['报告9', '报告10', '素材', '啊.png', 'A.txt', 'b2.txt', 'b10.txt'])
  assert.deepEqual(names({ sortDir: 'desc' }), ['素材', '报告10', '报告9', 'b10.txt', 'b2.txt', 'A.txt', '啊.png'])
})
test('按大小、时间排：文件夹仍按名字从前往后；一样大的按名字', () => {
  assert.deepEqual(names({ sortBy: 'size' }).slice(3), ['b10.txt', 'A.txt', 'b2.txt', '啊.png'])
  assert.deepEqual(names({ sortBy: 'time', sortDir: 'desc' }), ['报告9', '报告10', '素材', 'A.txt', 'b2.txt', '啊.png', 'b10.txt'])
})
test('超过一页的文件夹按存储的次序，倒序就反过来', () => {
  assert.deepEqual(names({ multiPage: true }), ['素材', '报告10', '报告9', 'b2.txt', 'b10.txt', '啊.png', 'A.txt'])
  assert.deepEqual(names({ multiPage: true, sortDir: 'desc' }).slice(3), ['A.txt', '啊.png', 'b10.txt', 'b2.txt'])
})
test('筛选不分大小写，去掉两头空格，文件夹也筛', () => {
  assert.deepEqual(names({ filter: ' B1 ' }), ['b10.txt'])
  assert.deepEqual(names({ filter: '报告' }), ['报告9', '报告10'])
})
test('什么时候必须先取完全部', () => {
  const q = { sortBy: 'name', sortDir: 'asc', filter: '' } as const
  assert.equal(needsAll(q), false)
  assert.equal(needsAll({ ...q, filter: '  ' }), false)
  for (const over of [{ filter: 'a' }, { sortBy: 'size' }, { sortBy: 'time' }, { sortDir: 'desc' }] as const) assert.equal(needsAll({ ...q, ...over }), true)
})
test('只画看得见的行：两头补白加起来等于总高', () => {
  const g = { folders: 3, files: 5000, folderHeight: 38, fileHeight: 44, gap: 2, viewport: 500 }
  const total = 3 * 40 + 5000 * 46
  for (const scrollTop of [0, 100, 121, 50_000, total - 500, total + 999]) {
    const w = windowOf({ ...g, scrollTop })
    const drawn = Array.from({ length: w.to - w.from }, (_, i) => (w.from + i < 3 ? 40 : 46)).reduce((a, b) => a + b, 0)
    assert.equal(w.before + drawn + w.after, total)
    const top = Math.min(scrollTop, total - 500)
    assert.ok(w.before <= top && w.before + drawn >= Math.min(total, top + 500), `scrollTop ${scrollTop}`)
    assert.ok(w.to - w.from < 60)
  }
  assert.deepEqual(windowOf({ ...g, folders: 0, files: 0, scrollTop: 0 }), { from: 0, to: 0, before: 0, after: 0 })
})
test('某一行下面多一段：两头补白照样对得上，那一段前后的行都画得到', () => {
  const g = { folders: 3, files: 5000, folderHeight: 38, fileHeight: 44, gap: 2, viewport: 500 }
  for (const row of [0, 2, 3, 40, 5002]) {
    const e = { ...g, extra: { row, height: 90 } }
    const total = 3 * 40 + 5000 * 46 + 90
    assert.equal(topOf(e, 5003), total)
    assert.equal(topOf(e, row), topOf(g, row))
    const near = topOf(e, row)
    for (const scrollTop of [0, near - 100, near, near + 60, near + 120, near + 200, total].map((y) => Math.max(0, y))) {
      const w = windowOf({ ...e, scrollTop })
      const top = Math.min(scrollTop, total - 500)
      assert.ok(w.before <= top && topOf(e, w.to) >= top + 500 && w.to - w.from < 60, `第 ${row} 行 滚到 ${scrollTop}`)
      assert.equal(topOf(e, w.to) + w.after, total)
    }
  }
})
test('多选：文件夹和文件同名分得开；装不下一条消息就分开，不丢不乱', () => {
  assert.notEqual(pickKey({ name: 'a', folder: true }), pickKey({ name: 'a', folder: false }))
  const items = Array.from({ length: 3000 }, (_, i) => ({ name: `文件名字 ${i}`, folder: false }))
  const parts = splitItems(items)
  assert.ok(parts.length > 1 && parts.every((p) => Buffer.byteLength(JSON.stringify(p)) < 49 * 1024))
  assert.deepEqual(parts.flat(), items)
  assert.deepEqual([splitItems([]).length, splitItems([1]).length], [0, 1])
})
test('改名删除的失败都有大白话', () => {
  const kinds: ManageFailKind[] = ['exists', 'gone', 'changed', 'mismatch', 'odd-name', 'bad-name', 'too-many', 'in-transfer', 'in-manage', 'interrupted', 'not-ready', 'denied', 'network', 'timeout', 'server', 'auth', 'no-secret', 'unknown']
  for (const kind of kinds) assert.doesNotMatch(manageFailText({ kind, code: 'SOME_CODE' }, 'demo'), /SOME_CODE|undefined|null|^$|。$/, kind)
  assert.match(manageFailText({ kind: 'bad-name', code: 'space' }, ''), /空格/)
})
test('大小和时间', () => {
  assert.deepEqual([0, 999, 1024, 348160, 5033164, 3 * 2 ** 30].map(formatSize), ['0 B', '999 B', '1.0 KB', '340 KB', '4.8 MB', '3.00 GB'])
  const now = new Date(2026, 11, 28, 16)
  const at = (...a: [number, number, number, number, number]) => formatTime(new Date(...a).getTime(), now)
  assert.deepEqual([at(2026, 11, 28, 9, 5), at(2026, 11, 27, 23, 59), at(2026, 11, 26, 1, 0), at(2025, 11, 28, 1, 0), formatTime(0, now)], ['今天 09:05', '昨天 23:59', '12月26日', '2025/12/28', ''])
})
test('路径：奇怪的名字也进得去、退得回、复制得对', () => {
  assert.equal(childPath('', 'a'), 'a/')
  assert.equal(childPath('a/', ''), 'a//')
  assert.equal(parentPath('a//'), 'a/')
  assert.equal(parentPath('a/'), '')
  assert.equal(parentPath('/'), '')
  assert.deepEqual(crumbsOf('a/b c/'), ['a', 'b c'])
  assert.equal(copyPathOf({ bucket: 'demo', startFolder: 'x/y' }, 'a/', '<中> &.txt'), 'demo/x/y/a/<中> &.txt')
  assert.equal(copyPathOf({ bucket: 'demo', startFolder: '' }, '', '顶.txt'), 'demo/顶.txt')
})
test('类型', () => {
  assert.deepEqual(['a.PNG', 'b.mp4', 'c.pdf', 'd.xlsx', 'e.pptx', 'f.mp3', 'g.zip', 'h', 'i.docx'].map(kindOf), ['image', 'video', 'pdf', 'sheet', 'slide', 'audio', 'zip', 'doc', 'doc'])
})
test('每种失败都有大白话，不出现状态码和术语', () => {
  const kinds: Record<FailKind, true> = { address: true, dns: true, refused: true, timeout: true, network: true, proxy: true, tls: true, scheme: true, 'not-s3': true, auth: true, clock: true, bucket: true, denied: true, server: true, 'no-secret': true, local: true, unknown: true }
  const seen = new Set<string>()
  for (const kind of Object.keys(kinds) as FailKind[]) {
    const t = failText({ kind, code: 'SOME_CODE' }, 'demo')
    assert.ok(t.badge.length >= 2 && t.badge.length <= 5, `${kind} ${t.badge}`)
    const all = t.title + t.desc + t.short
    assert.doesNotMatch(all, /SOME_CODE|\b[45]\d\d\b|S3|TLS|DNS|Access ?Denied|Session|Token/i, kind)
    assert.ok(!seen.has(t.short), `重复：${t.short}`)
    seen.add(t.short)
  }
})

test('别处传来的东西，在正在看的文件夹里会多出哪个文件夹', () => {
  const up = (remote: string, kind: 'file' | 'folder' | 'many' = 'file') => ({ remote, kind, name: '素材' })
  assert.equal(newFolder('', up('')), null) // 只多了文件
  assert.equal(newFolder('', up('', 'folder')), '素材')
  assert.equal(newFolder('', up('', 'many')), null) // 不知道都有哪些
  assert.equal(newFolder('', up('新的/里层/')), '新的')
  assert.equal(newFolder('', up('新的/', 'folder')), '新的')
  assert.equal(newFolder('资料/', up('资料/新的/')), '新的')
  assert.equal(newFolder('资料/', up('资料/', 'folder')), '素材')
  assert.equal(newFolder('资料/', up('资料2/新的/')), null)
  assert.equal(newFolder('资料/里层/', up('资料/', 'folder')), null) // 传在上一层
  assert.equal(newFolder('资料/', up('')), null)
})
