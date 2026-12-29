import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localPath, storePath } from '../src/worker/agent/paths.ts'

const win = (s: string) => { const r = localPath(s, 'win32'); return r.ok ? r.path : null }
const nix = (s: string) => { const r = localPath(s, 'linux'); return r.ok ? r.path : null }

test('Windows 上的本机路径：盘符、共享文件夹、Git Bash 写法都认，不完整的不认', () => {
  for (const [from, to] of [
    ['C:\\资料\\合同 一.pdf', 'C:\\资料\\合同 一.pdf'], ['c:/资料/a.txt', 'C:\\资料\\a.txt'], ['/c/Users/甲 乙/a.txt', 'C:\\Users\\甲 乙\\a.txt'], ['/D/x', 'D:\\x'],
    ['/cygdrive/d/x/', 'D:\\x'], ['\\\\server\\share\\夹\\a', '\\\\server\\share\\夹\\a'], ['//server/share/夹', '\\\\server\\share\\夹'], ['C:\\a\\..\\b', 'C:\\b'], ['C:\\' + '长'.repeat(300), 'C:\\' + '长'.repeat(300)], ['/c', 'C:\\'], ['C:\\', 'C:\\']
  ] as const) assert.equal(win(from), to, from)
  for (const bad of ['a.txt', '.\\a', '..\\a', 'C:a.txt', 'C:', '\\a', '/tmp/a', '/home/u/a', '~/a', '~\\a', '', 'C:\\a.txt:流', 'C:\\a b"', '\\\\?\\C:\\a', '\\\\.\\COM1', '\\\\server', 'C:\\a\\con', 'C:\\nul.txt', '1:\\a']) assert.equal(win(bad), null, bad)
})
test('Mac 和 Linux 上只认从 / 开始的', () => {
  for (const [from, to] of [['/家/a b.txt', '/家/a b.txt'], ['/a/../b/', '/b'], ['/a\\b', '/a\\b'], ['/', '/']] as const) assert.equal(nix(from), to, from)
  for (const bad of ['a', './a', '~/a', '', 'C:\\a', 'C:/a']) assert.equal(nix(bad), null, bad)
})
test('存储里的路径：开头结尾的斜杠随意，. 是最外层，会跑到别处的不收', () => {
  for (const [from, to] of [['资料/合同', '资料/合同'], ['/资料/合同/', '资料/合同'], ['.', ''], ['', ''], ['/', ''], ['./资料', '资料'], ['a\\b', 'a\\b']] as const) assert.equal(storePath(from), to, from)
  for (const bad of ['..', '../a', 'a/../b', 'a/./b', 'a//b', '长'.repeat(400)]) assert.equal(storePath(bad), null, bad.slice(0, 20))
})
