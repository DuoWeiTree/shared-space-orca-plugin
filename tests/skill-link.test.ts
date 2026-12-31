import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { hangSkill, SKILL } from '../src/worker/agent/skill-link.ts'

type Line = { level: string; ev: string; [k: string]: any }
/** 平常两个技能文件夹都已经在了；fresh 是什么都没有的电脑。 */
function setup(fresh = false) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-skill-')))
  const lines: Line[] = []
  const add = (level: string) => (ev: string, data = {}) => { lines.push({ level, ev, ...data }) }
  const log = { info: add('info'), warn: add('warn'), error: add('error'), hide() {} }
  const version = (v: string) => {
    const dir = path.join(base, 'plugin', v, 'skills', SKILL)
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'SKILL.md'), v)
    fs.writeFileSync(path.join(dir, 'scripts/run.sh'), 'run')
    return dir
  }
  const roots = [path.join(base, 'home/.agents/skills'), path.join(base, 'home/.claude/skills')]
  if (!fresh) for (const r of roots) fs.mkdirSync(r, { recursive: true })
  const places = roots.map((r) => path.join(r, SKILL))
  const hang = (source: string, over = {}) => hangSkill({ source, roots, record: path.join(base, 'data/skill.json'), log, ...over }).off
  const seen = () => places.map((p) => { try { return fs.readFileSync(path.join(p, 'SKILL.md'), 'utf8') } catch { return null } })
  const events = () => lines.splice(0).map((l) => l.ev)
  return { base, lines, version, roots, places, hang, seen, events }
}
const noLinks = () => { throw Object.assign(new Error('不让建'), { code: 'EPERM' }) }

test('挂上再摘掉：两处都有链接，别的技能不动', () => {
  const s = setup()
  fs.mkdirSync(path.join(s.roots[0]!, 'other'), { recursive: true })
  fs.writeFileSync(path.join(s.roots[0]!, 'other/SKILL.md'), 'other')
  const source = s.version('1')
  const off = s.hang(source)
  assert.deepEqual(s.places.map((p) => fs.readlinkSync(p)), [source, source])
  assert.deepEqual(s.events(), ['skill.hung', 'skill.hung'])
  off()
  assert.deepEqual(s.events(), ['skill.unhung', 'skill.unhung'])
  assert.deepEqual(s.roots.map((r) => fs.readdirSync(r)), [['other'], []])
  assert.equal(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'), '1', '只摘链接，不能删到插件里去')
  off()
  assert.deepEqual(s.events(), [], '摘第二次什么也不做')
})

test('上次异常退出留下的旧链接，改指向现在的版本，断掉的也一样', () => {
  const s = setup()
  const old = s.version('1')
  s.hang(old)
  fs.rmSync(path.join(s.base, 'plugin/1'), { recursive: true })
  s.events()
  const off = s.hang(s.version('2'))
  assert.deepEqual(s.seen(), ['2', '2'])
  assert.deepEqual(s.events(), ['skill.replaced', 'skill.replaced'])
  off()
  assert.deepEqual(s.roots.map((r) => fs.readdirSync(r)), [[], []])
})

test('同名位置是别人的：文件夹、文件、别处的链接、断掉的链接都不动', () => {
  const s = setup()
  const mine = s.version('1')
  const make: ((at: string) => void)[] = [
    (at) => { fs.mkdirSync(at); fs.writeFileSync(path.join(at, 'SKILL.md'), 'theirs') },
    (at) => fs.writeFileSync(at, 'theirs'),
    (at) => fs.symlinkSync(s.version('theirs'), at),
    (at) => fs.symlinkSync('/nowhere/at/all', at)
  ]
  for (const put of make) {
    fs.rmSync(path.join(s.base, 'home'), { recursive: true, force: true })
    fs.mkdirSync(s.roots[0]!, { recursive: true })
    put(s.places[0]!)
    const look = () => { const st = fs.lstatSync(s.places[0]!); return [st.ino, st.mtimeMs] }
    const before = look()
    const off = s.hang(mine)
    assert.deepEqual(s.lines.map((l) => [l.level, l.ev]), [['warn', 'skill.skipped'], ['info', 'skill.hung']])
    assert.equal(s.lines[0]!.code, 'SS_SKILL_TAKEN')
    s.lines.length = 0
    assert.equal(fs.readlinkSync(s.places[1]!), mine, '另一处照挂')
    off()
    assert.deepEqual(look(), before)
    assert.equal(fs.existsSync(s.places[1]!), false)
    s.lines.length = 0
  }
})

test('挂着的时候被人换掉：摘的时候不动它', () => {
  const s = setup()
  const off = s.hang(s.version('1'))
  fs.unlinkSync(s.places[0]!)
  fs.mkdirSync(s.places[0]!)
  fs.unlinkSync(s.places[1]!)
  s.events()
  off()
  assert.deepEqual(s.events(), ['skill.left', 'skill.gone'])
  assert.ok(fs.existsSync(s.places[0]!))
})

test('新版本先挂上、旧版本后停：旧的不能把新的摘掉', () => {
  const s = setup()
  const offOld = s.hang(s.version('1'))
  const offNew = s.hang(s.version('2'))
  offOld()
  assert.deepEqual(s.seen(), ['2', '2'])
  offNew()
  assert.deepEqual(s.seen(), [null, null])
})

test('两个技能文件夹其实是同一个', () => {
  const s = setup(true)
  fs.mkdirSync(s.roots[0]!, { recursive: true })
  fs.mkdirSync(path.dirname(s.roots[1]!), { recursive: true })
  fs.symlinkSync(s.roots[0]!, s.roots[1]!)
  const off = s.hang(s.version('1'))
  assert.deepEqual(s.events(), ['skill.hung', 'skill.already'])
  off()
  assert.deepEqual(fs.readdirSync(s.roots[0]!), [])
})

test('建不了链接就复制一份；停的时候删掉，重启时换成新的', () => {
  const s = setup()
  const off = s.hang(s.version('1'), { symlink: noLinks })
  assert.deepEqual(s.seen(), ['1', '1'])
  assert.ok(!fs.lstatSync(s.places[0]!).isSymbolicLink())
  assert.deepEqual(s.lines.map((l) => [l.ev, l.error?.code ?? l.how]), [['skill.link_refused', 'EPERM'], ['skill.hung', 'copy'], ['skill.link_refused', 'EPERM'], ['skill.hung', 'copy']])
  const again = s.hang(s.version('2'), { symlink: noLinks }) // 上一个没来得及停
  assert.deepEqual(s.seen(), ['2', '2'])
  off()
  assert.deepEqual(s.seen(), ['2', '2'])
  again()
  assert.deepEqual(s.roots.map((r) => fs.readdirSync(r)), [[], []])
})

test('复制的那份里有人放了自己的文件：只删自己的，留下别人的', () => {
  const s = setup()
  const off = s.hang(s.version('1'), { symlink: noLinks })
  fs.writeFileSync(path.join(s.places[0]!, 'scripts/mine.txt'), 'x')
  s.events()
  off()
  assert.deepEqual(s.events(), ['skill.left', 'skill.unhung'])
  assert.deepEqual(fs.readdirSync(s.places[0]!, { recursive: true }).sort(), ['scripts', 'scripts/mine.txt'])
})

test('写不进去、插件里没有技能：记下错误码，不抛错', () => {
  const s = setup(true)
  fs.mkdirSync(path.dirname(s.roots[0]!), { recursive: true })
  fs.writeFileSync(s.roots[0]!, '这里是个文件')
  s.hang(s.version('1'))()
  const bad = s.lines.find((l) => l.ev === 'skill.hang_failed')!
  assert.deepEqual([bad.level, bad.at, bad.error.code], ['error', s.places[0], 'EEXIST'])
  s.events()
  s.hang(path.join(s.base, 'none'))()
  assert.deepEqual(s.events(), ['skill.source_missing'])
})
