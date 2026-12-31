import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'
import { en } from '../src/i18n/en.ts'
import { langOf, pickLang, setLang, T } from '../src/i18n/index.ts'
import { zh } from '../src/i18n/zh.ts'
import { failText, manageFailText, transferFailText } from '../src/panel/copy.ts'
import { formatTime, placeName } from '../src/panel/format.ts'
import { ROOT, type ConnState } from '../src/protocol.ts'
import { createLanguage, systemLocale } from '../src/worker/language.ts'
import { createLog } from '../src/worker/log.ts'
import { createStatusItem } from '../src/worker/status-bar.ts'
import { windowsScript } from '../src/worker/system/picker.ts'

const HAN = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/
afterEach(() => setLang('zh'))

type Leaf = { at: string; text: string | ((...args: unknown[]) => unknown) }
const leaves = (x: object, at = ''): Leaf[] => Object.entries(x).flatMap(([k, v]) => {
  const here = `${at}.${k}`
  return typeof v === 'object' && v !== null ? leaves(v, here) : [{ at: here, text: v as Leaf['text'] }]
})

test('中英两份的名字和参数一一对应，每个参数都用上，英文里没有中文', () => {
  const [a, b] = [leaves(zh), leaves(en)]
  assert.deepEqual(b.map((x) => x.at).sort(), a.map((x) => x.at).sort())
  const theirs = new Map(b.map((x) => [x.at, x.text]))
  for (const { at, text } of a) {
    const other = theirs.get(at)!
    assert.equal(typeof other, typeof text, at)
    if (typeof text === 'string') {
      assert.ok(!HAN.test(other as string), `${at}：${String(other)}`)
      continue
    }
    assert.equal((other as Function).length, text.length, `${at} 的参数个数`)
    // 月份要用真的数；其余给 7 开头的记号，看两边是不是都写出来了。
    const args = at === '.time.day' ? [3, 71] : at === '.time.full' ? [2071, 3, 72] : Array.from({ length: text.length }, (_, i) => `7${i}7`)
    for (const [lang, f] of [['zh', text], ['en', other]] as const) {
      const said = JSON.stringify((f as (...x: unknown[]) => unknown)(...args))
      for (const x of args) if (x !== 3) assert.ok(said.includes(String(x)), `${lang}${at} 没用上第 ${(args as unknown[]).indexOf(x) + 1} 个参数：${said}`)
      if (lang === 'en') assert.ok(!HAN.test(said), `${at}：${said}`)
    }
  }
})

/** 这些文件里的中文只写进日志，或是抛给日志看的错误，不给人看。 */
const LOG_ONLY = ['worker/log.ts', 'worker/config.ts', 'worker/language.ts', 'worker/version.ts', 'worker/net/', 'worker/s3/', 'worker/transfer/', 'worker/manage/', 'worker/system/', 'worker/agent/skill', 'worker/connection.ts', 'panel/rpc.ts', 'panel/drop.ts']
test('界面和后台给人看的代码里没有写死的中文', () => {
  const src = path.resolve(import.meta.dirname, '../src')
  const bad: string[] = []
  for (const f of fs.readdirSync(src, { recursive: true, encoding: 'utf8' }).map((x) => x.replaceAll('\\', '/'))) {
    if (!/\.(ts|html)$/.test(f) || f.startsWith('i18n/') || LOG_ONLY.some((x) => f.startsWith(x))) continue
    const code = fs.readFileSync(path.join(src, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[\s;{])\/\/.*$/gm, '$1')
      .replace(/\b(log|fine)\('[^'\n]*'/g, '').replace(/\bnew Error\((['`]).*?\1/g, '').replace("console.warn('[共享空间]'", '')
    code.split('\n').forEach((line, i) => { if (HAN.test(line)) bad.push(`${f}:${i + 1} ${line.trim().slice(0, 100)}`) })
  }
  assert.deepEqual(bad, [])
  // 选择窗口在只写日志的那个文件夹里，标题另外看。
  setLang('en')
  assert.ok(windowsScript(true, 'x').includes("Description = 'Choose a folder'") && windowsScript(false, 'x').includes("Title = 'Choose files'"))
})

test('zh 开头都用中文，其他都用英文；手动选的优先', () => {
  for (const [locale, want] of [['zh', 'zh'], ['zh-CN', 'zh'], ['zh-Hant-TW', 'zh'], ['zh_CN.UTF-8', 'zh'], ['en-US', 'en'], ['ja', 'en'], ['C', 'en'], ['', 'en'], ['zha', 'en']]) assert.equal(langOf(locale!), want, locale)
  assert.deepEqual([pickLang('en', 'zh-CN'), pickLang('zh', 'en-US'), pickLang('auto', 'zh-TW')], ['en', 'zh', 'zh'])
  assert.equal(systemLocale({ LANG: 'zh_CN.UTF-8' }, 'linux'), 'zh_CN.UTF-8')
  assert.equal(systemLocale({ LC_ALL: 'en_US', LANG: 'zh_CN' }, 'linux'), 'en_US')
})

function setup(files: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-lang-'))
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text)
  const logs: string[] = []
  const log = createLog({ dir: path.join(dir, 'logs'), echo: (l) => { logs.push(l) } })
  let changed = 0
  const make = (system = 'en-US') => createLanguage({ dir, log, system: () => system, onChange: () => { changed++ } })
  return { dir, logs, make, file: path.join(dir, 'language.json'), changes: () => changed, done: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('没选过就跟随：先看电脑，面板一报就跟 Orca，重启后还记得', () => {
  const s = setup()
  const a = s.make('en-US')
  assert.deepEqual([a.get(), T.app, fs.existsSync(s.file)], ['auto', 'Shared Space', false])
  a.report('zh-CN')
  assert.deepEqual([T.app, s.changes()], ['共享空间', 1])
  a.report('zh-CN')
  a.report(undefined)
  assert.equal(s.changes(), 1, '没变就不动')
  s.make('en-US')
  assert.equal(T.app, '共享空间', '面板没开也记得 Orca 是中文')
  s.done()
})

test('手动选的马上生效并记住；乱写的不认；写不进去照样生效，但要说', () => {
  const s = setup()
  const a = s.make()
  assert.equal(a.set('en', 'zh-CN'), true)
  assert.deepEqual([a.get(), T.app], ['en', 'Shared Space'])
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')), { language: 'en', locale: 'zh-CN' })
  a.set('fr', 'zh-CN')
  assert.equal(a.get(), 'en')
  assert.equal(s.make().get(), 'en')
  fs.rmSync(s.file)
  fs.mkdirSync(path.join(s.file, 'x'), { recursive: true })
  assert.equal(a.set('zh', 'zh-CN'), false)
  assert.equal(T.app, '共享空间')
  assert.ok(s.logs.some((l) => l.includes('language.not_saved')))
  // 再选同一个就是重试：还写不进去照样说，能写了就记下来。
  const n = s.changes()
  assert.deepEqual([a.saved(), a.set('zh', 'zh-CN'), s.changes()], [false, false, n])
  fs.rmSync(s.file, { recursive: true })
  assert.deepEqual([a.set('zh', 'zh-CN'), a.saved(), s.changes()], [true, true, n + 1])
  assert.equal(s.make().get(), 'zh')
  s.done()
})

test('从只有中文的旧版升级：面板还没开过时照旧是中文，设置文件不动；文件坏了当没选过', () => {
  const old = '{"version":1,"conn":null,"secretRef":null,"cleanup":[],"held":[]}'
  const s = setup({ 'config.json': old })
  const a = s.make('en-US')
  assert.deepEqual([a.get(), T.app, fs.readFileSync(path.join(s.dir, 'config.json'), 'utf8')], ['auto', '共享空间', old])
  a.report('en-US')
  assert.equal(T.app, 'Shared Space')
  s.make('zh-CN')
  assert.equal(T.app, 'Shared Space')
  s.done()
  const b = setup({ 'language.json': '{坏' })
  assert.equal(b.make('en-US').get(), 'auto')
  assert.ok(b.logs.some((l) => l.includes('language.unreadable')))
  b.done()
})

test('传输进度说的是还剩几个，删除失败说几项，中英是同一个数', () => {
  assert.deepEqual([zh.transfer.running(1, 5), en.transfer.running(1, 5)], ['还剩 1 项，共 5 项', '1 of 5 left'])
  assert.deepEqual([zh.manage.not.deleteMany('3'), en.manage.not.deleteMany('3')], ['这 3 项没有删除', "Couldn't delete 3 items"])
  assert.deepEqual([zh.manage.cant.deleteMany('3'), en.manage.cant.deleteMany('3')], ['没有权限：无法删除这 3 项', "No access: can't delete 3 items"])
})

test('同一个状态、同一个错误，换了语言再取就是另一种', () => {
  const item = createStatusItem()
  const conn = { phase: 'reconnecting', conn: { name: 'Files' }, fail: null } as unknown as ConnState
  const none = { tasks: [], conflicts: 0 }
  const now = new Date(2026, 11, 31, 20)
  const all = () => [item(conn, none).text, failText({ kind: 'auth' }, '').badge, transferFailText({ kind: 'denied' }, '', 'up'), manageFailText({ kind: 'too-many', count: 5000 }, ''), placeName(ROOT), placeName(''),
    formatTime(new Date(2026, 11, 31, 9, 5).getTime(), now), formatTime(new Date(2026, 2, 4).getTime(), now), formatTime(new Date(2024, 2, 4).getTime(), now)]
  assert.deepEqual(all(), ['重连中', '密钥不对', '没有权限上传到这里', '里面超过 5,000 个文件，请分开来做', '全部文件', '（没有名字）', '今天 09:05', '3月4日', '2024/3/4'])
  setLang('en')
  assert.deepEqual(all(), ['Reconnecting', 'Wrong key', 'No access to upload here', 'More than 5,000 files inside. Do it in parts', 'All files', '(no name)', 'Today 09:05', 'Mar 4', 'Mar 4, 2024'])
})
