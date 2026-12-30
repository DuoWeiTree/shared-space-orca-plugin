// 跑一个系统自带的命令。非零退出不抛错，由调用方判断；命令不存在才抛（ENOENT）。
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { Log } from '../log.ts'

export type RunResult = {
  code: number; stdout: string; stderr: string
  /** 进程怎么收场的。还没发生的是 null。输出比进程早关很多，说明句柄在半路被关掉。 */
  end?: { signal: string | null; exitMs: number | null; outEndMs: number | null }
}
export type RunOptions = {
  timeoutMs?: number
  onLine?: (line: string, pid: number | undefined) => void
  /** 中止时结束这个进程，抛 SS_COMMAND_STOPPED；已经有的输出在错误的 result 里。 */
  signal?: AbortSignal
  log?: Log
}
export type Run = (cmd: string, args: string[], options?: RunOptions) => Promise<RunResult>

/** 进程退出以后，输出多久没有新内容就不再等它关上。 */
const PIPE_WAIT = 1_000

// 只等 close 会一直等下去：close 要进程退出、并且输出管道全关上才有，
// 而管道可能还被它带起来的别的进程拿着（Node 文档 child_process「Event: 'close'」）。
export const run: Run = (cmd, args, { timeoutMs, onLine, signal, log } = {}) =>
  new Promise((ok, no) => {
    const started = Date.now()
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const about = () => ({ cmd, pid: child.pid, ms: Date.now() - started })
    let answered = false
    let exited: number | null = null
    const end: NonNullable<RunResult['end']> = { signal: null, exitMs: null, outEndMs: null }
    let pipe: NodeJS.Timeout | undefined
    const settle = (finish: () => void) => {
      if (answered) return
      answered = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      finish()
    }
    const sofar = (code: number): RunResult => ({ code, end: { ...end }, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    const done = (code: number) => settle(() => ok(sofar(code)))
    const letGo = () => {
      clearTimeout(pipe)
      child.stdout.destroy()
      child.stderr.destroy()
      return exited === null && child.kill()
    }
    const giveUp = (code: string, message: string) => settle(() => { letGo(); no(Object.assign(new Error(message), { code, result: sofar(exited ?? -1) })) })
    const stop = () => giveUp('SS_COMMAND_STOPPED', `${cmd} 被要求停下`)
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => giveUp('SS_COMMAND_TIMEOUT', `${cmd} ${timeoutMs} 毫秒没有结束`), timeoutMs)

    const pipeHeld = () => {
      log?.warn('command.pipe_held', { ...about(), code: exited })
      letGo()
      done(exited ?? -1)
    }
    const heard = (list: Buffer[]) => (d: Buffer) => {
      list.push(d)
      if (exited !== null) { clearTimeout(pipe); pipe = setTimeout(pipeHeld, PIPE_WAIT) }
    }
    child.stdout.on('data', heard(out))
    child.stderr.on('data', heard(err))
    child.stdout.once('end', () => { end.outEndMs = Date.now() - started })
    if (onLine) {
      const decoder = new StringDecoder('utf8')
      let rest = ''
      child.stdout.on('data', (d: Buffer) => {
        const lines = (rest + decoder.write(d)).split(/\r?\n/)
        rest = lines.pop()!
        for (const line of lines) onLine(line.replace(/^\ufeff/, ''), child.pid)
      })
    }
    child.once('error', (e) => settle(() => { letGo(); no(e) }))
    child.once('exit', (code, by) => { exited = code ?? -1; end.exitMs = Date.now() - started; end.signal = by; pipe = setTimeout(pipeHeld, PIPE_WAIT) })
    child.once('close', (code) => { clearTimeout(pipe); done(code ?? -1) })
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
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

/** 日志里不留本机路径：命令的输出和报错，记之前都过一遍。 */
export const hidePaths = (text: string) => text.replaceAll('\0', '')
  .replace(/PATH (.*)/g, (_, p: string) => `PATH <${p.length} 字>`)
  .replace(/(?:\b[A-Za-z]:[\\/]|\\\\[^\\\s])[^"“”<>|*?\r\n]*/g, '<路径>')
/** 最后几行输出，给日志看。 */
export const tailOf = (lines: string[]) => lines.filter((l) => l.trim() !== '').slice(-6).map((l) => hidePaths(l).slice(0, 160))

export const linesOf = (text: string) => text.replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean)

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
/** PowerShell 用 -EncodedCommand 时，报错是一整段 XML（CLIXML），只取里面的错误文字。 */
export function plainStderr(text: string): string {
  if (!text.includes('#< CLIXML')) return text.trim()
  const parts = [...text.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map((m) => m[1]!)
  if (parts.length === 0) return text.trim()
  return parts.join('').replace(/_x([0-9A-F]{4})_|&(lt|gt|amp|quot|apos);/gi, (_, hex: string | undefined, name: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ENTITIES[name.toLowerCase()]!)).trim()
}
export const failed = (cmd: string, r: RunResult) =>
  Object.assign(new Error(`${cmd} 退出码 ${r.code}：${hidePaths(plainStderr(r.stderr)).slice(0, 400) || '没有输出'}`), { code: 'SS_COMMAND_FAILED' })
