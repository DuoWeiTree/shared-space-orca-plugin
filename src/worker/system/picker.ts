// 打开系统自带的选择窗口，拿到本机路径。返回 null 表示用户取消了。
import { describeError, errorCode, type Log } from '../log.ts'
import type { SystemDeps } from './downloads.ts'
import { pickWithPortal } from './portal.ts'
import { failed, linesOf, powershell } from './run.ts'

// 先放一个看不见的置顶窗口当「主人」，否则选择窗口可能被 Orca 挡在后面。
const windowsScript = (folder: boolean) => `
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); $owner.Hide(); $owner.Show(); $owner.Activate()
${folder
    ? `$d = New-Object Windows.Forms.FolderBrowserDialog; $d.Description = '选择文件夹'; $d.ShowNewFolderButton = $false`
    : `$d = New-Object Windows.Forms.OpenFileDialog; $d.Title = '选择文件'; $d.Multiselect = $true`}
if ($d.ShowDialog($owner) -eq 'OK') { ${folder ? '@($d.SelectedPath)' : '$d.FileNames'} | ForEach-Object { 'PATH ' + $_ } } else { 'CANCEL' }
$owner.Close()
'DONE'`

// Mac 没有实测过。
const macScript = (folder: boolean) => `activate
set chosen to choose ${folder ? 'folder with prompt "选择文件夹"' : 'file with prompt "选择文件"'} with multiple selections allowed
set out to ""
repeat with f in chosen
set out to out & POSIX path of f & linefeed
end repeat
return out`

export async function pick(folder: boolean, deps: SystemDeps & { log: Log }): Promise<string[] | null> {
  const { platform, env, run } = deps
  if (platform === 'win32') {
    const r = await run(...powershell(env, windowsScript(folder)))
    const lines = linesOf(r.stdout)
    if (r.code !== 0) throw failed('PowerShell', r)
    if (lines.at(-1) !== 'DONE') throw Object.assign(new Error('选择窗口没有给出结果'), { code: 'SS_PICKER_EMPTY' })
    return lines.includes('CANCEL') ? null : lines.filter((l) => l.startsWith('PATH ')).map((l) => l.slice(5))
  }
  if (platform === 'darwin') {
    const r = await run('osascript', ['-e', macScript(folder)])
    if (r.code !== 0 && r.stderr.includes('-128')) return null
    if (r.code !== 0) throw failed('osascript', r)
    return linesOf(r.stdout)
  }
  try {
    return await pickWithPortal(folder, env, deps.log)
  } catch (e) {
    if (errorCode(e) !== 'SS_NO_PORTAL') throw e
    deps.log.warn('picker.no_portal', { folder, error: describeError(e) })
  }
  const options: [string, string[]][] = [
    ['zenity', ['--file-selection', '--multiple', '--separator=\n', ...(folder ? ['--directory'] : [])]],
    ['kdialog', folder ? ['--getexistingdirectory'] : ['--getopenfilename', '.', '--multiple', '--separate-output']]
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
