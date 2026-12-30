// 在 Linux 上顶替 Windows 的选择窗口：命令换成 sh 或 pwsh，其他都走插件自己的代码。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after } from 'node:test'
import type { Log } from '../src/worker/log.ts'
import { pick } from '../src/worker/system/picker.ts'
import { run, type Run } from '../src/worker/system/run.ts'

export type Line = { ev: string } & Record<string, unknown>
export function recorder(): { log: Log; lines: Line[]; has: (ev: string) => Promise<Line> } {
  const lines: Line[] = []
  const put = (ev: string, data?: Record<string, unknown>) => { lines.push({ ...data, ev }) }
  const has = async (ev: string) => {
    for (let i = 0; i < 240; i++) {
      const hit = lines.find((l) => l.ev === ev)
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error(`日志里没有 ${ev}：${JSON.stringify(lines)}`)
  }
  return { log: { info: put, warn: put, error: put, hide() {} }, lines, has }
}
export const quick = async <T>(p: Promise<T>, ms = 2_000) => {
  const at = Date.now()
  try { return await p } finally { assert.ok(Date.now() - at < ms, `用了 ${Date.now() - at} 毫秒`) }
}

const scriptOf = (args: string[]) => Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-pick-'))
after(() => fs.rmSync(base, { recursive: true, force: true }))
export const freshDir = () => path.join(fs.mkdtempSync(path.join(base, 'd-')), 'picker')
type More = { dir?: string; signal?: AbortSignal; folder?: boolean }
const pickBy = (by: Run, log: Log, { dir = freshDir(), signal, folder = false }: More) => pick(folder, { platform: 'win32', env: {}, log, dir, run: by, ...(signal ? { signal } : {}) })

/** 用 sh 演窗口进程。$F 是插件要的结果文件；give 把几行内容写进去再改名。 */
export const bySh = (script: string, log: Log, more: More = {}) => pickBy((_cmd, args, o) => {
  const file = scriptOf(args).match(/\$out = '(.*?)'; /)![1]!
  return run('sh', ['-c', `F='${file}'; give() { printf '%s\\n' "$@" >"$F.tmp"; printf END >>"$F.tmp"; mv "$F.tmp" "$F"; }; ${script}`], o)
}, log, more)

/** 真的脚本一字不改地跑在 pwsh 里，只有窗口是假的：answer 是点了什么，spoil 是开窗口期间标准输出出了什么事。 */
export const byPwsh = (pwsh: string, fake: { answer: 'OK' | 'Cancel'; paths?: string[]; spoil?: 'silent' | 'closed'; after?: string }, log: Log, more: More = {}) => pickBy((_cmd, args, o) => {
  const load = 'Add-Type -AssemblyName System.Windows.Forms\n'
  const script = scriptOf(args)
  assert.ok(script.includes(load))
  const lit = (s: string) => `@"${s.replaceAll('"', '""')}"`
  const spoil = { silent: 'Console.SetOut(System.IO.TextWriter.Null);', closed: 'new Microsoft.Win32.SafeHandles.SafeFileHandle((IntPtr)1, true).Dispose();', none: '' }[fake.spoil ?? 'none']
  const answer = `public DialogResult ShowDialog(Form f) { ${spoil} return DialogResult.${fake.answer}; }`
  const stub = `Add-Type -TypeDefinition @'
using System;
namespace System.Windows.Forms {
  public enum DialogResult { None, OK, Cancel }
  public static class Application { public static void EnableVisualStyles() {} }
  public class Form { public bool TopMost, ShowInTaskbar; public double Opacity; public string StartPosition; public void Show() {} public void Hide() {} public void Activate() {} public void Close() { ${fake.after ?? ''} } }
  public class OpenFileDialog { public string Title; public bool Multiselect; public string[] FileNames = { ${(fake.paths ?? []).map(lit).join(', ')} }; ${answer} }
  public class FolderBrowserDialog { public string Description; public bool ShowNewFolderButton; public string SelectedPath = ${lit(fake.paths?.[0] ?? '')}; ${answer} }
}
'@
`
  return run(pwsh, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script.replace(load, () => stub), 'utf16le').toString('base64')], o)
}, log, more)
