// 跑一个系统自带的命令。非零退出不抛错，由调用方判断；命令不存在才抛（ENOENT）。
import { spawn } from 'node:child_process'

export type RunResult = { code: number; stdout: string; stderr: string }
export type Run = (cmd: string, args: string[], timeoutMs?: number) => Promise<RunResult>

export const run: Run = (cmd, args, timeoutMs) =>
  new Promise((ok, no) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      child.kill()
      no(Object.assign(new Error(`${cmd} ${timeoutMs} 毫秒没有结束`), { code: 'SS_COMMAND_TIMEOUT' }))
    }, timeoutMs)
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => err.push(d))
    child.once('error', (e) => { clearTimeout(timer); no(e) })
    child.once('close', (code) => {
      clearTimeout(timer)
      ok({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
  })

/** Windows 自带的 PowerShell。脚本编码后再传，避开引号和中文乱码。 */
export function powershell(env: Record<string, string | undefined>, script: string): [cmd: string, args: string[]] {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows'
  const full = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`
  return [
    `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')]
  ]
}

export const linesOf = (text: string) => text.replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean)
export const failed = (cmd: string, r: RunResult) =>
  Object.assign(new Error(`${cmd} 退出码 ${r.code}：${r.stderr.trim().slice(0, 400) || '没有输出'}`), { code: 'SS_COMMAND_FAILED' })
