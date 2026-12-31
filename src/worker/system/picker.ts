// 打开系统自带的选择窗口，拿到本机路径。返回 null 表示用户取消了。
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { T } from '../../i18n/index.ts'
import { describeError, errorCode, type Log } from '../log.ts'
import type { SystemDeps } from './downloads.ts'
import { pickWithPortal } from './portal.ts'
import { failed, hidePaths, linesOf, plainStderr, powershell, tailOf, type Run, type RunResult } from './run.ts'

// 选择窗口会把别人的模块带进 PowerShell，开过窗口以后它的标准输出可能已经用不了，而且不报错。
// 所以结果写进文件：窗口一关就写，写完改名，之前不碰标准输出。标准输出和退出码只给日志看。
// 退出码：3 往标准输出写时出错，4 标准输出已经用不了，6 结果文件写不了。
// 先放一个看不见的置顶窗口当「主人」，否则选择窗口可能被 Orca 挡在后面。
export const windowsScript = (folder: boolean, file: string) => `
$out = '${file.replace(/['‘’‚‛]/g, '$&$&')}'; $nl = [string][char]10; $bad = 0
function Say($text) { try { [Console]::Out.WriteLine($text) } catch { $script:bad = 3 } }
Add-Type -AssemblyName System.Windows.Forms
Say 'STAGE loaded'
[Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); $owner.Hide(); $owner.Show(); $owner.Activate()
${folder
    ? `$d = New-Object Windows.Forms.FolderBrowserDialog; $d.Description = '${T.picker.folder}'; $d.ShowNewFolderButton = $false`
    : `$d = New-Object Windows.Forms.OpenFileDialog; $d.Title = '${T.picker.files}'; $d.Multiselect = $true`}
Say 'STAGE shown'
$r = $d.ShowDialog($owner)
try {
  $text = 'CANCEL'
  if ($r -eq 'OK') { $text = 'OK'; foreach ($p in ${folder ? '@($d.SelectedPath)' : '$d.FileNames'}) { if ($p) { $text += $nl + $p } } }
  [IO.File]::WriteAllText($out + '.tmp', $text + $nl + 'END', (New-Object Text.UTF8Encoding $false))
  [IO.File]::Move($out + '.tmp', $out)
} catch { try { [Console]::Error.WriteLine('写不了结果文件：' + $_) } catch { }; exit 6 }
Say ('STAGE ' + $r)
if ($bad -eq 0 -and [Console]::OpenStandardOutput() -eq [IO.Stream]::Null) { $bad = 4 }
Say 'DONE'
try { $owner.Close() } catch { }
exit $bad`

// Mac 没有实测过。
const macScript = (folder: boolean) => `activate
set chosen to choose ${folder ? `folder with prompt "${T.picker.folder}"` : `file with prompt "${T.picker.files}"`} with multiple selections allowed
set out to ""
repeat with f in chosen
set out to out & POSIX path of f & linefeed
end repeat
return out`

type PickDeps = SystemDeps & { log: Log; signal?: AbortSignal; /** 结果文件放在这里，只有 Windows 用。 */ dir: string }

/** 多久看一次结果文件出来没有。 */
const LOOK_EVERY = 100
/** 有了结果以后，给窗口进程多久自己退出。 */
const LEAVE_WAIT = 3_000
/** 结果文件一时读不了（比如正被安全软件扫描），最多再试这么久。 */
const READ_WAIT = 3_000

const wrong = (code: string, message: string, cause?: unknown) => Object.assign(new Error(message, { cause }), { code })
const CANT_WRITE = '写不了插件的数据文件夹'

/** 上次没来得及读完删掉的结果文件，里面有本机路径，启动时清掉。 */
export function sweepPicks(dir: string, log: Log): void {
  try {
    const left = fs.readdirSync(dir)
    for (const f of left) fs.rmSync(path.join(dir, f), { force: true })
    if (left.length > 0) log.warn('pick.swept', { count: left.length })
  } catch (e) {
    if (errorCode(e) !== 'ENOENT') log.warn('pick.sweep_failed', { error: quiet(e) })
  }
}
/** 出错信息里可能带着路径。 */
const quiet = (e: unknown) => { const d = describeError(e); return { ...d, message: hidePaths(d.message) } }

async function pickOnWindows(folder: boolean, { env, log, signal, dir, run }: PickDeps): Promise<string[] | null> {
  const started = Date.now()
  const file = path.join(dir, `${randomUUID()}.txt`)
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
    await fs.promises.writeFile(`${file}.check`, '', { flag: 'wx', mode: 0o600 })
    await fs.promises.rm(`${file}.check`)
  } catch (e) {
    throw wrong('SS_PICKER_DIR', CANT_WRITE, quiet(e))
  }

  const leave = new AbortController()
  const [cmd, args] = powershell(env, windowsScript(folder, file))
  let over = false
  const ended = run(cmd, args, {
    log, signal: signal ? AbortSignal.any([signal, leave.signal]) : leave.signal,
    onLine: (line, pid) => { if (line.startsWith('STAGE ')) log.info('pick.stage', { stage: line.slice(6), pid, ms: Date.now() - started }) }
  }).then((r) => ({ r, e: null }), (e: unknown) => ({ r: (e as { result?: RunResult }).result ?? null, e })).finally(() => { over = true })

  /** 文件不在就是 null。 */
  const read = async (): Promise<string | null> => {
    for (const until = Date.now() + READ_WAIT; ;) {
      try {
        return await fs.promises.readFile(file, 'utf8')
      } catch (e) {
        if (errorCode(e) === 'ENOENT') return null
        if (Date.now() > until || signal?.aborted) throw wrong('SS_PICKER_READ', '结果文件读不了', quiet(e))
        log.warn('pick.read_again', { error: quiet(e) })
        await sleep(LOOK_EVERY)
      }
    }
  }
  const drop = async () => {
    for (const f of [file, `${file}.tmp`]) await fs.promises.rm(f, { force: true, maxRetries: 5 }).catch((e: unknown) => log.warn('pick.left', { error: quiet(e) }))
  }
  /** 窗口进程的结局。标准输出是不是坏的，从这里看。 */
  const report = ({ r, e }: Awaited<typeof ended>, text: string | null) => {
    const lines = linesOf(r?.stdout ?? '')
    const known = (l: string) => l === 'DONE' || l.startsWith('STAGE ')
    const done = lines.includes('DONE')
    log[text === null ? 'error' : 'info']('pick.output', {
      from: text === null ? null : 'file',
      stdout: r?.code === 3 ? 'write-failed' : r?.code === 4 ? 'handle-gone' : done ? 'ok' : e || r?.end?.signal ? 'unknown' : 'lost',
      code: r?.code ?? null, signal: null, exitMs: null, outEndMs: null, ...r?.end,
      stages: lines.filter((l) => l.startsWith('STAGE ')).map((l) => l.slice(6)), done, outBytes: Buffer.byteLength(r?.stdout ?? ''),
      strange: lines.filter((l) => !known(l)).length, tail: tailOf(lines), stderr: hidePaths(plainStderr(r?.stderr ?? '')).slice(0, 400), ...(e ? { error: quiet(e) } : {})
    })
  }

  let text: string | null = null
  try {
    // 先记下进程完没完再看文件：反过来的话，正好在两步之间写好的结果会被漏掉。
    for (let last = false; text === null && !last && !signal?.aborted;) {
      last = over
      text = await read()
      if (text === null && !last) await sleep(LOOK_EVERY)
    }
  } catch (e) {
    leave.abort()
    report(await ended, null)
    throw e
  } finally {
    await drop()
  }

  if (text === null) {
    const end = await ended
    if (signal?.aborted) await sleep(LOOK_EVERY) // 进程被结束要一点时间，这之前它可能还在写
    await drop()
    report(end, null)
    if (signal?.aborted) throw wrong('SS_COMMAND_STOPPED', '选择窗口被关掉了')
    if (end.e) throw end.e
    const r = end.r!
    if (r.code === 6) throw wrong('SS_PICKER_DIR', `${CANT_WRITE}：${hidePaths(plainStderr(r.stderr)).slice(0, 400)}`)
    if (r.code !== 0) throw failed('PowerShell', r)
    throw wrong('SS_PICKER_EMPTY', '选择窗口的进程结束了，却没有留下结果文件')
  }
  // 结果已经有了，进程走不走都不耽误上传；它的结局另外记一条。
  const timer = setTimeout(() => { log.warn('pick.lingering', { ms: Date.now() - started }); leave.abort() }, LEAVE_WAIT)
  void ended.then(async (end) => { clearTimeout(timer); report(end, text); await drop() })

  const lines = text.split('\n')
  const [answer, ...paths] = lines.slice(0, -1)
  if (lines.at(-1) !== 'END' || (answer !== 'OK' && answer !== 'CANCEL')) throw wrong('SS_PICKER_BAD', `结果文件的内容不对（${lines.length} 行）`)
  log.info('pick.result', { from: 'file', answer, paths: paths.length, ms: Date.now() - started })
  if (answer === 'CANCEL') return null
  // 「此电脑」、手机这类位置没有本机路径，不能当成取消。
  if (paths.length === 0) throw wrong('SS_PICKER_NO_PATH', '点了确定，但没有给出本机路径')
  return paths
}

export async function pick(folder: boolean, deps: PickDeps): Promise<string[] | null> {
  const { platform, env, log, signal } = deps
  const run: Run = (cmd, args, more) => deps.run(cmd, args, { log, ...(signal ? { signal } : {}), ...more })
  if (platform === 'win32') return pickOnWindows(folder, deps)
  if (platform === 'darwin') {
    const r = await run('osascript', ['-e', macScript(folder)])
    if (r.code !== 0 && r.stderr.includes('-128')) return null
    if (r.code !== 0) throw failed('osascript', r)
    return linesOf(r.stdout)
  }
  try {
    return await pickWithPortal(folder, env, log, signal)
  } catch (e) {
    if (errorCode(e) !== 'SS_NO_PORTAL') throw e
    log.warn('picker.no_portal', { folder, error: describeError(e) })
  }
  const title = folder ? T.picker.folder : T.picker.files
  const options: [string, string[]][] = [
    ['zenity', ['--file-selection', `--title=${title}`, '--multiple', '--separator=\n', ...(folder ? ['--directory'] : [])]],
    ['kdialog', ['--title', title, ...(folder ? ['--getexistingdirectory'] : ['--getopenfilename', '.', '--multiple', '--separate-output'])]]
  ]
  for (const [cmd, args] of options) {
    try {
      const r = await run(cmd, args)
      if (r.code === 1) return null
      if (r.code !== 0) throw failed(cmd, r)
      return linesOf(r.stdout)
    } catch (e) {
      if (errorCode(e) !== 'ENOENT') throw e
    }
  }
  throw Object.assign(new Error('这台电脑没有桌面自带的选择服务，也没有 zenity 或 kdialog，打不开选择窗口'), { code: 'SS_NO_PICKER' })
}
