// 本机名字、流水账、锁。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { Log } from '../src/worker/log.ts'
import { openJournal } from '../src/worker/transfer/journal.ts'
import { arrange, inside, localName, withNumber } from '../src/worker/transfer/local-name.ts'
import { holdLock } from '../src/worker/transfer/lock.ts'
import type { Task } from '../src/worker/transfer/types.ts'

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ss-files-'))
const logged = () => { const seen: string[] = []; const put = (ev: string) => { seen.push(ev) }; return { seen, log: { info: put, warn: put, error: put, hide() {} } satisfies Log } }

test('任何名字都出不了目标文件夹', () => {
  const nasty = ['../../etc/passwd', '..', '../', './x', '/etc/passwd', '//a', 'a//b', 'a/../../b', '..\\..\\win.ini', 'C:\\Windows\\x.dll', 'C:/x', '\\\\server\\share\\x', '...', 'a/..', '\0', 'x\0/../y', '~/x', '%2e%2e/x']
  for (const platform of ['linux', 'win32', 'darwin']) {
    for (const [i, parts] of arrange(nasty, platform).entries()) {
      const full = inside('/home/u/Downloads', parts)
      assert.ok(full.startsWith('/home/u/Downloads/'), `${platform} ${nasty[i]} → ${full}`)
      for (const p of parts) assert.doesNotMatch(p, /[\\/\0]|^\.{1,2}$|^$/, nasty[i])
    }
  }
  assert.throws(() => inside('/home/u/Downloads', ['..', 'x']), /外面/)
  assert.throws(() => inside('/home/u/Down', ['../Downloads/x']), /外面/)
  assert.equal(inside('/', ['x']), '/x')
})

test('Windows：保留名、末尾的点和空格、不许用的字符', () => {
  const win = (s: string) => localName(s, 'win32')
  assert.deepEqual(['CON', 'con.txt', 'Aux.tar.gz', 'COM1', 'lpt9.log', 'COM¹', 'CONIN$', 'nul .txt'].map(win), ['_CON', '_con.txt', '_Aux.tar.gz', '_COM1', '_lpt9.log', '_COM¹', '_CONIN$', '_nul .txt'])
  assert.deepEqual(['CONSOLE.txt', 'COM10', 'icon', 'nulls'].map(win), ['CONSOLE.txt', 'COM10', 'icon', 'nulls'])
  assert.deepEqual(['名字.', '名字 . ', 'a<b>c:d"e|f?g*h'].map(win), ['名字_', '名字___', 'a_b_c_d_e_f_g_h'])
  assert.equal(localName('a<b>?.txt ', 'linux'), 'a<b>?.txt ')
  assert.equal(localName('12:30.png', 'darwin'), '12_30.png')
})

test('反斜杠、控制字符、把名字倒着显示的字符：哪个系统都换掉', () => {
  for (const p of ['linux', 'win32', 'darwin']) {
    assert.equal(localName('反\\斜\n杠\t.txt', p), '反_斜_杠_.txt')
    assert.equal(localName('照片\u202egpj.exe', p), '照片_gpj.exe')
  }
})

test('超长的名字：截短主名、留住后缀、不切坏字', () => {
  const long = localName('😀'.repeat(100) + '.xlsx', 'linux')
  assert.ok(Buffer.byteLength(long) <= 240 && long.endsWith('😀.xlsx') && !long.includes('\ufffd'))
  assert.equal(localName('报告'.repeat(30) + '.docx', 'linux'), '报告'.repeat(30) + '.docx')
  assert.ok(Buffer.byteLength(withNumber(long, 99)) <= 255)
  assert.deepEqual([withNumber('a.txt', 2), withNumber('无后缀', 3), withNumber('.bashrc', 2)], ['a (2).txt', '无后缀 (3)', '.bashrc (2)'])
})

test('撞名各自编号：只差大小写、换过字符、文件和文件夹同名', () => {
  const at = (keys: string[], p: string) => arrange(keys, p).map((x) => x.join('/'))
  assert.deepEqual(at(['A.txt', 'a.txt'], 'win32'), ['A.txt', 'a (2).txt'])
  assert.deepEqual(at(['A.txt', 'a.txt'], 'linux'), ['A.txt', 'a.txt'])
  assert.deepEqual(at(['Photo/1', 'photo/1', 'Photo/2'], 'darwin'), ['Photo/1', 'photo (2)/1', 'Photo/2'])
  assert.deepEqual(at(['a\\b', 'a_b'], 'linux'), ['a_b', 'a_b (2)'])
  assert.deepEqual(at(['x', 'x/1', 'x/空/'], 'linux'), ['x', 'x (2)/1', 'x (2)/空'])
  assert.deepEqual(at(['e\u0301.txt', '\u00e9.txt'], 'darwin').length, 2)
  assert.notEqual(...(at(['e\u0301.txt', '\u00e9.txt'], 'darwin') as [string, string]))
})

const task = (id: string, at = 1): Task => ({ id, at, dir: 'up', kind: 'file', name: id, conn: { ref: 'r', endpoint: 'http://s.test', bucket: 'b', accessKey: 'k', region: '' }, remote: '', label: '', sources: [], root: null, inbox: null, phase: 'ready', links: 0, fail: null, files: [{ rel: 'x', key: 'x', local: '/x', size: 1, mtime: 1, state: 'todo' }] })

test('流水账：重开后和内存里一致；最后一行写一半不影响前面的', () => {
  const dir = temp()
  const { log, seen } = logged()
  const j = openJournal(dir, log)
  const t = task('one')
  j.create(t)
  j.write(t, { e: 'file', i: 0, set: { upload: { id: 'U', partSize: 8, etags: [null, null] } } }, true)
  j.write(t, { e: 'part', i: 0, n: 1, etag: '"b"' })
  j.write(t, { e: 'set', set: { phase: 'failed' } })
  j.close()
  assert.deepEqual(openJournal(dir, log).load(), [t])
  assert.equal(fs.readFileSync(path.join(dir, 'one.jsonl'), 'utf8').split('\n').length, 2, '念完要合成一行')
  fs.appendFileSync(path.join(dir, 'one.jsonl'), '{"e":"set","set":{"phase":"re')
  assert.deepEqual(openJournal(dir, log).load(), [t])
  assert.ok(seen.includes('journal.line_dropped'))
  const again = openJournal(dir, log)
  again.remove(again.load()[0]!)
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('坏掉的账本留底，不拖累别的任务；按时间排', () => {
  const dir = temp()
  const { log } = logged()
  const j = openJournal(dir, log)
  j.create(task('b', 2)); j.create(task('a', 1))
  fs.writeFileSync(path.join(dir, 'c.jsonl'), 'not json')
  fs.writeFileSync(path.join(dir, 'd.jsonl'), '{"e":"task","v":9}\n')
  assert.deepEqual(openJournal(dir, log).load().map((t) => t.id), ['a', 'b'])
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.broken')).sort(), ['c.jsonl.broken', 'd.jsonl.broken'])
  assert.deepEqual(openJournal(path.join(dir, 'none'), log).load(), [])
})

test('锁：活着的不抢，走了马上接，只是进程号还在的等一阵再接', { timeout: 20_000 }, async () => {
  const { log } = logged()
  const until = async (ok: () => boolean, ms: number) => { for (const end = Date.now() + ms; Date.now() < end;) { if (ok()) return true; await new Promise((r) => setTimeout(r, 10)) } return false }
  const dir = temp()
  let a = 0, b = 0
  const freeA = holdLock(dir, { log, touchEvery: 50, onHeld: () => { a++ } })
  const freeB = holdLock(dir, { log, touchEvery: 50, onHeld: () => { b++ } })
  assert.deepEqual([a, await until(() => b > 0, 500)], [1, false])
  freeA()
  assert.ok(await until(() => b > 0, 1000))
  freeB()
  assert.deepEqual(fs.readdirSync(dir), [])

  const dead = spawn('true'); await once(dead, 'exit')
  fs.writeFileSync(path.join(dir, 'lock'), `${dead.pid} x`)
  let c = 0
  holdLock(dir, { log, onHeld: () => { c++ } })()
  assert.equal(c, 1)

  const other = spawn('sleep', ['10'])
  fs.writeFileSync(path.join(dir, 'lock'), `${other.pid} x`)
  let d = 0
  const freeD = holdLock(dir, { log, touchEvery: 100, onHeld: () => { d++ } })
  assert.equal(d, 0)
  assert.ok(await until(() => d > 0, 2000))
  freeD(); other.kill()
})
