import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { findDownloads } from '../src/worker/system/downloads.ts'
import { pick } from '../src/worker/system/picker.ts'
import type { Log } from '../src/worker/log.ts'
import type { RunResult } from '../src/worker/system/run.ts'

const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ss-home-'))
const never = async (): Promise<RunResult> => { throw new Error('不该执行命令') }
const enoent = () => Object.assign(new Error('x'), { code: 'ENOENT' })

test('Linux「下载」：中文名、绝对路径、重复项、停用、没有文件', async () => {
  const at = async (text: string | null) => {
    const h = home()
    if (text !== null) { fs.mkdirSync(path.join(h, '.config')); fs.writeFileSync(path.join(h, '.config/user-dirs.dirs'), text) }
    return (await findDownloads({ platform: 'linux', env: {}, home: h, run: never })).dir.replace(h, '~')
  }
  assert.equal(await at('XDG_DOWNLOAD_DIR="$HOME/下载"\n'), '~/下载')
  assert.equal(await at('XDG_DOWNLOAD_DIR="/data/my files"\n'), '/data/my files')
  assert.equal(await at('# XDG_DOWNLOAD_DIR="$HOME/no"\nXDG_DOWNLOAD_DIR="$HOME/a"\nXDG_DOWNLOAD_DIR="$HOME/b"\n'), '~/b')
  assert.equal(await at('XDG_DOWNLOAD_DIR="$HOME/"\n'), '~/Downloads')
  assert.equal(await at('XDG_DOWNLOAD_DIR="relative"\n'), '~/Downloads')
  assert.equal(await at(null), '~/Downloads')
})

test('Windows「下载」：问系统；问不到就报错，不瞎猜', async () => {
  const ask = (stdout: string, code = 0) => findDownloads({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, home: 'C:\\Users\\u', run: async (cmd, args) => {
    assert.equal(cmd, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    assert.ok(args.includes('-EncodedCommand'))
    return { code, stdout, stderr: 'boom' }
  } })
  assert.equal((await ask('\ufeffPATH D:\\资料\\下载\r\n')).dir, 'D:\\资料\\下载')
  await assert.rejects(ask('', 1), /boom/)
  await assert.rejects(ask('PATH \r\n'))
})

test('Mac「下载」固定是 ~/Downloads', async () => {
  assert.equal((await findDownloads({ platform: 'darwin', env: {}, home: '/Users/u', run: never })).dir, '/Users/u/Downloads')
})

test('选择窗口：选中、取消、出错分得开', async () => {
  const win = (stdout: string, code = 0, stderr = '') => pick(false, { platform: 'win32', env: {}, log, run: async () => ({ code, stdout, stderr }) })
  assert.deepEqual(await win('PATH C:\\a b\\中 文.txt\r\nPATH D:\\x.bin\r\nDONE\r\n'), ['C:\\a b\\中 文.txt', 'D:\\x.bin'])
  assert.equal(await win('CANCEL\r\nDONE\r\n'), null)
  await assert.rejects(win('', 1, 'execution of scripts is disabled'), /disabled/)
  await assert.rejects(win(''), /没有给出结果/)
  const mac = (stdout: string, code = 0, stderr = '') => pick(true, { platform: 'darwin', env: {}, log, run: async (c) => { assert.equal(c, 'osascript'); return { code, stdout, stderr } } })
  assert.deepEqual(await mac('/Users/u/图 片/\n'), ['/Users/u/图 片/'])
  assert.equal(await mac('', 1, 'execution error: User canceled. (-128)'), null)
  await assert.rejects(mac('', 1, 'not allowed (-1743)'), /1743/)
})

test('Linux：先 zenity，没有就 kdialog，都没有就说缺什么', async () => {
  const have = (...names: string[]) => {
    const seen: string[] = []
    return { seen, deps: { platform: 'linux', env: {}, log, run: async (c: string): Promise<RunResult> => { seen.push(c); if (!names.includes(c)) throw enoent(); return { code: 0, stdout: '/a/一.txt\n/b\n', stderr: '' } } } }
  }
  const z = have('zenity', 'kdialog')
  assert.deepEqual([await pick(false, z.deps), z.seen], [['/a/一.txt', '/b'], ['zenity']])
  const k = have('kdialog')
  assert.deepEqual([await pick(false, k.deps), k.seen], [['/a/一.txt', '/b'], ['zenity', 'kdialog']])
  await assert.rejects(pick(false, have().deps), /zenity.*kdialog/)
  assert.equal(await pick(false, { platform: 'linux', env: {}, log, run: async () => ({ code: 1, stdout: '', stderr: '' }) }), null)
})
