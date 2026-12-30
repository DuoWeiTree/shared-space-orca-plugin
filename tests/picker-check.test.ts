// dev/windows-picker-check.ps1 里抄了一份窗口脚本；抄的和插件用的不一样，检查就没有意义。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { windowsScript } from '../src/worker/system/picker.ts'
import { powershell } from '../src/worker/system/run.ts'

const file = fileURLToPath(new URL('../dev/windows-picker-check.ps1', import.meta.url))
const text = fs.readFileSync(file, 'utf8')
const PWSH = process.env.PWSH

test('检查脚本里的「新写法」就是插件现在用的；带 BOM，5.1 才认得中文', () => {
  assert.equal(text.charCodeAt(0), 0xfeff)
  const block = text.replaceAll('\r\n', '\n').match(/\n\$New = @'\n([\s\S]*?)\n'@\n/)![1]!
  const quoted = (name: string) => text.match(new RegExp(`\\n\\$${name} = '(.*)'`))![1]!.replaceAll("''", "'")
  const prefix = text.match(/\n\$Prefix = "(.*)"/)![1]!.replaceAll('`$', '$')
  for (const folder of [false, true]) {
    const mine = prefix + block.replace('__DIALOG__', () => quoted(folder ? 'FolderDialog' : 'FileDialog')).replace('__PATHS__', () => (folder ? '@($d.SelectedPath)' : '$d.FileNames'))
    const [, args] = powershell({}, windowsScript(folder, '__OUT__'))
    assert.equal(mine, Buffer.from(args.at(-1)!, 'base64').toString('utf16le'))
    for (const arg of args.slice(0, -1)) assert.ok(text.includes(arg), arg)
  }
})

test('检查脚本和窗口脚本都没有语法错误', { skip: PWSH ? false : '没有给 PWSH' }, () => {
  const parse = `$e=$null; [void][Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$null,[ref]$e); $e | % { $_.Extent.StartLineNumber.ToString() + ' ' + $_.Message }`
  for (const script of [text.slice(1), windowsScript(false, 'x'), windowsScript(true, 'x')]) assert.equal(execFileSync(PWSH!, ['-NoProfile', '-Command', parse], { input: script, encoding: 'utf8' }), '')
})
