// AI 技能的开关：默认不装，点了才放，选择记得住，旧版自动放的收得走。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { drawerHtml, noticesHtml, skillHtml } from '../src/panel/view-conn.ts'
import type { ConnState, SkillState } from '../src/protocol.ts'
import { createSkill } from '../src/worker/agent/skill.ts'
import { SKILL } from '../src/worker/agent/skill-link.ts'

function setup(o: { claude?: boolean; choice?: string } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-skill-set-')))
  const home = path.join(base, 'home'), dir = path.join(home, '.shared-space-orca'), source = path.join(base, 'plugin/skills', SKILL)
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(source, { recursive: true })
  fs.writeFileSync(path.join(source, 'SKILL.md'), 'x')
  if (o.claude) fs.mkdirSync(path.join(home, '.claude'))
  const file = path.join(dir, 'ai-skill.json')
  if (o.choice !== undefined) fs.writeFileSync(file, o.choice)
  const events: [string, any][] = []
  const put = (ev: string, d: Record<string, unknown> = {}) => { events.push([ev, d]) }
  const log = { info: put, warn: put, error: put, hide() {} }
  const make = () => createSkill({ source, home, dir, log })
  const [agents, claude] = ['.agents', '.claude'].map((d) => path.join(home, d, 'skills', SKILL)) as [string, string]
  /** 除了插件自己的数据，个人文件夹里还有什么。 */
  const left = () => (fs.readdirSync(home, { recursive: true }) as string[]).filter((f) => !f.startsWith('.shared-space-orca')).sort()
  return { home, dir, source, file, events, make, agents, claude, left, saved: () => fs.readFileSync(file, 'utf8') }
}

test('全新的电脑：启动什么都不写；装上放进去，移除后不留东西', () => {
  const s = setup()
  const k = s.make()
  k.start()
  assert.deepEqual([k.state().install, s.left(), fs.existsSync(s.file)], [null, [], false])
  assert.deepEqual(k.state().places, [{ path: s.agents, fail: null }], '没有 .claude 就不列它')
  assert.equal(k.set(true).install, true)
  assert.deepEqual([fs.readlinkSync(s.agents), fs.existsSync(path.join(s.home, '.claude'))], [s.source, false])
  assert.deepEqual(JSON.parse(s.saved()), { install: true })
  assert.equal(k.set(false).install, false)
  assert.deepEqual([s.left(), JSON.parse(s.saved())], [[], { install: false }])
})

test('已经有 .claude 才放进去；停用收走，再启用照记住的来；.claude 本身不动', () => {
  const s = setup({ claude: true })
  const k = s.make()
  k.start()
  assert.deepEqual(k.state().places.map((p) => p.path), [s.agents, s.claude])
  k.set(true)
  k.stop()
  assert.deepEqual(s.left(), ['.claude'])
  const again = s.make()
  again.start()
  assert.deepEqual([fs.readlinkSync(s.agents), fs.readlinkSync(s.claude)], [s.source, s.source])
  again.set(false)
  const off = s.make()
  off.start()
  assert.deepEqual([off.state().install, s.left()], [false, ['.claude']])
})

test('安装工具预先写好的文件：启动就照它做，带 BOM 也认；写坏了当没选过，并记下原因', () => {
  for (const text of ['{"install": true}', '\uFEFF{"install":true}\r\n']) {
    const s = setup({ choice: text })
    s.make().start()
    assert.ok(fs.existsSync(s.agents), JSON.stringify(text))
  }
  for (const text of ['', '{', 'null', '[]', 'true', '{"install":"true"}', '{"install":1}', '{"Install":true}']) {
    const s = setup({ choice: text })
    const k = s.make()
    k.start()
    assert.deepEqual([k.state().install, s.left()], [null, []], text)
    const [, why] = s.events.find(([ev]) => ev === 'skill.choice_unreadable')!
    assert.ok(why.file === s.file && why.error.message, text)
    assert.equal(s.saved(), text, '不改别人写的文件')
  }
})

test('从自动装的旧版升级：没有选择文件，收走旧版放的；别人的不动', () => {
  const s = setup({ claude: true })
  const old = path.join(s.home, 'old', SKILL) // 旧版的位置，更新后已经不在了
  for (const at of [s.agents, s.claude]) fs.mkdirSync(path.dirname(at), { recursive: true })
  fs.symlinkSync(old, s.agents)
  fs.mkdirSync(s.claude)
  fs.writeFileSync(path.join(s.claude, 'SKILL.md'), 'theirs')
  fs.mkdirSync(path.join(s.dir, 'agent'))
  const record = path.join(s.dir, 'agent/skill.json')
  fs.writeFileSync(record, JSON.stringify({ [s.agents]: old, [s.claude]: old }))
  const k = s.make()
  k.start()
  assert.equal(k.state().install, null)
  assert.equal(fs.lstatSync(s.agents, { throwIfNoEntry: false }), undefined)
  assert.equal(fs.readFileSync(path.join(s.claude, 'SKILL.md'), 'utf8'), 'theirs')
  assert.deepEqual(JSON.parse(fs.readFileSync(record, 'utf8')), {})
})

test('同名位置是别人的、放不进去、选择记不下来：说得出是哪个路径、为什么', () => {
  const s = setup({ claude: true })
  fs.mkdirSync(s.claude, { recursive: true })
  fs.writeFileSync(path.join(s.home, '.agents'), '这里是个文件')
  const k = s.make()
  k.start()
  const now = k.set(true)
  assert.deepEqual(now.places.map((p) => [p.path, p.fail?.kind]), [[s.agents, 'write'], [s.claude, 'taken']])
  const html = skillHtml(now, false)
  for (const words of [s.agents, s.claude, '放不进去', '已经有同名的', 'data-act="skill-install"']) assert.ok(html.includes(words), words)
  assert.ok(!html.includes('已安装'))
  k.set(false)
  assert.ok(fs.statSync(s.claude).isDirectory())

  const b = setup()
  const kb = b.make()
  kb.start()
  fs.mkdirSync(`${b.file}.new`)
  const bad = kb.set(true)
  assert.deepEqual([bad.saveFailed, bad.install, b.left()], [true, null, []], '记不下来就不装')
  assert.ok(skillHtml(bad, false).includes(b.file))
})

test('画面：没选过才提示；设置里看得到完整路径；装好后能移除', () => {
  const conn = { phase: 'connected', conn: { bucket: 'b' }, fail: null } as unknown as ConnState
  assert.match(noticesHtml(conn, true, false, null, true), /data-act="skill-look"[\s\S]*data-act="skill-no"/)
  assert.equal(noticesHtml(conn, true, false, null, false), '')
  assert.doesNotMatch(noticesHtml(conn, true, false, () => '没有权限', true), /skill-look/, '有要紧的提示时先不说')
  const state = (install: boolean | null): SkillState => ({ install, file: '/h/ai-skill.json', saveFailed: false, places: [{ path: '/h/.agents/skills/x', fail: null }] })
  const box = skillHtml(state(null), false)
  assert.match(box, /安装会放进[\s\S]*\/h\/\.agents\/skills\/x/)
  assert.match(skillHtml(state(true), false), /已安装[\s\S]*data-act="skill-remove"/)
  const form = { draft: { endpoint: '', bucket: '', accessKey: '', region: '', name: '', startFolder: '' }, checking: false, advOpen: false, showSecret: false, replacing: false, problem: null, bad: new Set<string>() }
  assert.ok(drawerHtml(form, false, true, 0, '', box, '').includes(box))
})

test('移除没删掉时按钮还是「移除」，处理好再点就真的移除，不会又装回去', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const s = setup()
  const k = s.make()
  k.start()
  k.set(true)
  const folder = path.dirname(s.agents)
  fs.chmodSync(folder, 0o500)
  const now = k.set(false)
  fs.chmodSync(folder, 0o700)
  assert.deepEqual([now.install, now.places[0]!.fail?.kind], [false, 'remove'])
  const html = skillHtml(now, false)
  assert.ok(html.includes('data-act="skill-remove"') && !html.includes('data-act="skill-install"') && html.includes('还没移除干净'))
  const then = k.set(false)
  assert.deepEqual([then.places[0]!.fail, s.left()], [null, []])
  assert.ok(skillHtml(then, false).includes('data-act="skill-install"'))
})

test('记录坏了也能启动；关闭以后再来的「安装」不理会', () => {
  const s = setup()
  fs.mkdirSync(path.join(s.dir, 'agent'))
  for (const bad of ['null', '[]', '3', '{']) {
    fs.writeFileSync(path.join(s.dir, 'agent/skill.json'), bad)
    s.make().start()
  }
  assert.equal(s.events.filter(([ev]) => ev === 'skill.record_unreadable').length >= 4, true)
  const k = s.make()
  k.start()
  k.stop()
  k.set(true)
  assert.deepEqual([s.left(), fs.existsSync(s.file)], [[], false])
  assert.ok(s.events.some(([ev]) => ev === 'skill.set_after_stop'))
})
