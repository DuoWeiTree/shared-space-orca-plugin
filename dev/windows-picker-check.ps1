# 在 Windows 上单独检查「选择窗口」这一段，不用开 Orca。Windows 自带的 PowerShell 5.1 就能跑：
#   powershell -ExecutionPolicy Bypass -File .\windows-picker-check.ps1            选文件：依次试 0.2.0 的写法、带记录的 0.2.0 写法、新写法（结果写进文件）
#   powershell -ExecutionPolicy Bypass -File .\windows-picker-check.ps1 -Folder    改成选文件夹
#   …… -Try noowner,fullenv      另外两种试法：不要「主人」窗口、带上全部环境变量
# 要在那台电脑的桌面上跑；从远程命令行跑看不到窗口。
# 只做这些：开窗口，记下每一步的时间，看窗口进程有没有退出，对选中的东西看大小和时间、打开、读开头 8 个字节。
# 「带记录」那次会让窗口进程把每一步写进一个临时文件，看完就删：输出丢了的时候，靠它知道脚本走到了哪里、窗口带进来哪些模块。
# 新写法的结果也放在临时文件夹里，读完就删。
# 不上传，不显示文件内容，不改任何设置。只会结束它自己开的那个窗口进程。
param(
  [switch]$Folder,
  [string]$Try = 'old,probe,new',
  [int]$ChooseSeconds = 180,
  [int]$LeaveSeconds = 15
)
$ErrorActionPreference = 'Stop'
$Tries = @($Try -split '[,\s]+' | Where-Object { $_ })
foreach ($name in $Tries) { if ('old', 'probe', 'new', 'noowner', 'fullenv' -notcontains $name) { throw "没有「$name」这种试法，可以用 old、probe、new、noowner、fullenv" } }

# ---------- 窗口脚本。tests/picker-check.test.ts 会核对它们和插件里的一致 ----------
$Prefix = "`$ErrorActionPreference='Stop'; `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "
$Old = @'

Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); $owner.Hide(); $owner.Show(); $owner.Activate()
__DIALOG__
if ($d.ShowDialog($owner) -eq 'OK') { __PATHS__ | ForEach-Object { 'PATH ' + $_ } } else { 'CANCEL' }
$owner.Close()
'DONE'
'@
$New = @'

$out = '__OUT__'; $nl = [string][char]10; $bad = 0
function Say($text) { try { [Console]::Out.WriteLine($text) } catch { $script:bad = 3 } }
Add-Type -AssemblyName System.Windows.Forms
Say 'STAGE loaded'
[Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); $owner.Hide(); $owner.Show(); $owner.Activate()
__DIALOG__
Say 'STAGE shown'
$r = $d.ShowDialog($owner)
try {
  $text = 'CANCEL'
  if ($r -eq 'OK') { $text = 'OK'; foreach ($p in __PATHS__) { if ($p) { $text += $nl + $p } } }
  [IO.File]::WriteAllText($out + '.tmp', $text + $nl + 'END', (New-Object Text.UTF8Encoding $false))
  [IO.File]::Move($out + '.tmp', $out)
} catch { try { [Console]::Error.WriteLine('写不了结果文件：' + $_) } catch { }; exit 6 }
Say ('STAGE ' + $r)
if ($bad -eq 0 -and [Console]::OpenStandardOutput() -eq [IO.Stream]::Null) { $bad = 4 }
Say 'DONE'
try { $owner.Close() } catch { }
exit $bad
'@
$NoOwner = ($New -replace '(?m)^(\$owner|try \{ \$owner).*\n', '').Replace('ShowDialog($owner)', 'ShowDialog()')
# 和 0.2.0 一样，窗口关掉之前不往标准输出写任何东西；另外把每一步记到临时文件。
$Probe = @'

function Note($text) { [IO.File]::AppendAllText('__DIARY__', "$text`r`n", [Text.Encoding]::UTF8) }
function OutHandle {
  $s = [Console]::OpenStandardOutput()
  if ($s -eq [IO.Stream]::Null) { return '用不了' }
  try { $s.GetType().GetField('_handle', [Reflection.BindingFlags]'Instance, NonPublic').GetValue($s).DangerousGetHandle().ToInt64() } catch { '看不到编号' }
}
Note "开窗口之前：标准输出 $(OutHandle)"
Add-Type -AssemblyName System.Windows.Forms
[Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object Windows.Forms.Form
$owner.TopMost = $true; $owner.ShowInTaskbar = $false; $owner.Opacity = 0; $owner.StartPosition = 'CenterScreen'
$owner.Show(); $owner.Hide(); $owner.Show(); $owner.Activate()
__DIALOG__
Note "窗口要显示了：标准输出 $(OutHandle)"
$r = $d.ShowDialog($owner)
Note "窗口关了，按钮 $r：标准输出 $(OutHandle)"
if ($r -eq 'OK') { Note "选到 $(@(__PATHS__).Count) 个" }
if ($r -eq 'OK') { __PATHS__ | ForEach-Object { 'PATH ' + $_ } } else { 'CANCEL' }
Note "写完路径：输出是不是空的 $([object]::ReferenceEquals([Console]::Out, [IO.TextWriter]::Null))"
$owner.Close()
'DONE'
Note '脚本走到了最后一行'
try { (Get-Process -Id $PID).Modules | Where-Object { $_.FileName -notlike "$env:SystemRoot\*" } | ForEach-Object { Note "模块 $($_.FileName)（$($_.FileVersionInfo.CompanyName)）" } } catch { Note "看不到模块：$_" }
'@
$FileDialog = '$d = New-Object Windows.Forms.OpenFileDialog; $d.Title = ''选择文件''; $d.Multiselect = $true'
$FolderDialog = '$d = New-Object Windows.Forms.FolderBrowserDialog; $d.Description = ''选择文件夹''; $d.ShowNewFolderButton = $false'
function Get-Script([string]$template, [string]$file) {
  $file = $file -replace "['‘’‚‛]", '$0$0'
  if ($Folder) { $dialog = $FolderDialog; $paths = '@($d.SelectedPath)' } else { $dialog = $FileDialog; $paths = '$d.FileNames' }
  $Prefix + $template.Replace('__DIALOG__', $dialog).Replace('__PATHS__', $paths).Replace('__DIARY__', $file).Replace('__OUT__', $file)
}

# Orca 1.4.324 只把这些环境变量交给插件的后台（另有语言、代理和证书几项，和窗口无关）。
$Kept = 'PATH', 'HOME', 'USERPROFILE', 'USER', 'USERNAME', 'LANG', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC',
  'PATHEXT', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA'

# ---------- 照插件的方式起进程：没有命令行窗口、SW_HIDE、没有输入、输出走管道（libuv 的 windowsHide） ----------
Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public class SsChild {
  [StructLayout(LayoutKind.Sequential)] struct SA { public int size; public IntPtr sd; public int inherit; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SI {
    public int cb; public string r1; public string desktop; public string title;
    public int x, y, w, h, cx, cy, fill, flags; public short show; public short r2; public IntPtr r3;
    public IntPtr stdin, stdout, stderr; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32", SetLastError = true)] static extern bool CreatePipe(out IntPtr r, out IntPtr w, ref SA sa, int size);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, int mask, int flags);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, int share, ref SA sa, int how, int flags, IntPtr t);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr a, IntPtr b, bool inherit, uint flags, IntPtr env, string dir, ref SI si, out PI pi);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32")] static extern int WaitForSingleObject(IntPtr h, int ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);

  public int Pid;
  public ConcurrentQueue<string[]> Events = new ConcurrentQueue<string[]>();
  public Stopwatch Clock = Stopwatch.StartNew();
  IntPtr process;

  static void Check(bool ok, string what) { int e = Marshal.GetLastWin32Error(); if (!ok) throw new Win32Exception(e, what + " 失败：" + new Win32Exception(e).Message); }

  public static SsChild Start(string cmd, string env) {
    SA sa = new SA(); sa.size = Marshal.SizeOf(typeof(SA)); sa.inherit = 1;
    IntPtr outR, outW, errR, errW;
    Check(CreatePipe(out outR, out outW, ref sa, 0), "CreatePipe");
    Check(CreatePipe(out errR, out errW, ref sa, 0), "CreatePipe");
    SetHandleInformation(outR, 1, 0); SetHandleInformation(errR, 1, 0);
    IntPtr nul = CreateFileW("NUL", 0xC0000000, 3, ref sa, 3, 0, IntPtr.Zero);
    SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI));
    si.flags = 0x100 | 0x1; si.show = 0; // STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW，SW_HIDE
    si.stdin = nul; si.stdout = outW; si.stderr = errW;
    PI pi; IntPtr block = env == null ? IntPtr.Zero : Marshal.StringToHGlobalUni(env);
    SsChild c = new SsChild();
    bool ok = CreateProcessW(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, true, 0x08000000 | 0x400, block, null, ref si, out pi); // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
    int error = Marshal.GetLastWin32Error();
    CloseHandle(outW); CloseHandle(errW); CloseHandle(nul);
    if (block != IntPtr.Zero) Marshal.FreeHGlobal(block);
    if (!ok) throw new Win32Exception(error, "起不来 PowerShell（错误 " + error + "）：" + new Win32Exception(error).Message);
    CloseHandle(pi.thread);
    c.process = pi.process; c.Pid = pi.pid;
    c.Listen(outR, "out"); c.Listen(errR, "err");
    return c;
  }
  void Say(string kind, string text) { Events.Enqueue(new string[] { Clock.ElapsedMilliseconds.ToString(), kind, text }); }
  void Listen(IntPtr h, string kind) {
    Thread t = new Thread(delegate() {
      string rest = "";
      try {
        using (FileStream s = new FileStream(new SafeFileHandle(h, true), FileAccess.Read, 1, false)) {
          byte[] b = new byte[4096]; char[] ch = new char[4100]; Decoder d = new UTF8Encoding(false).GetDecoder(); int n;
          while ((n = s.Read(b, 0, b.Length)) > 0) {
            rest += new string(ch, 0, d.GetChars(b, 0, n, ch, 0));
            int at;
            while ((at = rest.IndexOf('\n')) >= 0) { Say(kind, rest.Substring(0, at).TrimEnd('\r').TrimStart('\uFEFF')); rest = rest.Substring(at + 1); }
          }
        }
      } catch (Exception e) { Say("readfail", kind + " " + e.Message); }
      if (rest != "") Say(kind + "-rest", rest);
      Say("closed", kind);
    });
    t.IsBackground = true; t.Start();
  }
  /// 还没退出是 -1
  public long ExitCode() { if (WaitForSingleObject(process, 0) != 0) return -1; uint code; GetExitCodeProcess(process, out code); return code; }
  public bool Kill() { return TerminateProcess(process, 1); }
}
'@

function Show([string]$text, [string]$color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Explain($e) { # 不只留一句话：把里层的错误和错误码也带上
  $all = @(); $x = $e
  while ($x) { $all += ('{0} 0x{1:X8} {2}' -f $x.GetType().Name, $x.HResult, $x.Message); $x = $x.InnerException }
  $all -join ' ← '
}

# ---------- 和插件一样看大小和时间、只读打开（允许别的程序同时读写和删除）、读开头 ----------
function Test-File([string]$path) {
  $clock = [Diagnostics.Stopwatch]::StartNew(); $step = '看大小和时间'
  try {
    $a = New-Object IO.FileInfo $path
    $a.Refresh()
    if (-not $a.Exists) { throw (New-Object IO.FileNotFoundException '按这个路径找不到文件') }
    $marks = @()
    if (([int]$a.Attributes) -band 0x1000) { $marks += '离线' }
    if (([int]$a.Attributes) -band 0x400000) { $marks += '云盘文件，内容还没下到本机' }
    Show ("    大小 {0} 字节，改动时间 {1:o}，属性 0x{2:X} {3}" -f $a.Length, $a.LastWriteTimeUtc, [int]$a.Attributes, ($marks -join '、'))
    $step = '打开'
    $s = New-Object IO.FileStream $path, ([IO.FileMode]::Open), ([IO.FileAccess]::Read), ([IO.FileShare]'ReadWrite, Delete')
    try { $step = '读开头'; $n = $s.Read((New-Object byte[] 8), 0, 8) } finally { $s.Dispose() }
    $b = New-Object IO.FileInfo $path
    $same = $a.Length -eq $b.Length -and $a.LastWriteTimeUtc -eq $b.LastWriteTimeUtc
    Show ("    能打开，读到 {0} 个字节，用了 {1} 毫秒；读完再看，大小和时间{2}" -f $n, $clock.ElapsedMilliseconds, $(if ($same) { '没变' } else { '变了：插件会说「原文件一直在变」' })) $(if ($same) { 'Green' } else { 'Yellow' })
  } catch { Show ("    「{0}」这一步失败，用了 {1} 毫秒：{2}" -f $step, $clock.ElapsedMilliseconds, (Explain $_.Exception)) 'Red' }
}
function Test-Chosen([string]$path) {
  Show "  选中：$path"
  if (-not [IO.Directory]::Exists($path)) { return Test-File $path }
  try {
    $files = @([IO.Directory]::GetFiles($path)); $dirs = @([IO.Directory]::GetDirectories($path))
    Show ("    是文件夹，第一层有 {0} 个文件、{1} 个文件夹{2}" -f $files.Count, $dirs.Count, $(if ($files.Count) { '。拿第一个文件试：' + [IO.Path]::GetFileName($files[0]) } else { '' }))
    if ($files.Count) { Test-File $files[0] }
  } catch { Show ("    打不开这个文件夹：{0}" -f (Explain $_.Exception)) 'Red' }
}

# 进程不肯退出时，看看是谁在里面：Windows 目录以外的模块，多半是云盘、输入法、压缩软件之类加进来的。
function Show-Stuck([int]$id) {
  try {
    $p = Get-Process -Id $id
    Show ("  线程：" + ((@($p.Threads) | Group-Object { "$($_.ThreadState)/$(if ($_.ThreadState -eq 'Wait') { $_.WaitReason })" } | ForEach-Object { "$($_.Name) × $($_.Count)" }) -join '，'))
    $other = @($p.Modules | Where-Object { $_.FileName -notlike "$env:SystemRoot\*" })
    Show "  Windows 目录以外的模块：$($other.Count) 个"
    $other | ForEach-Object { Show ("    {0}（{1}）" -f $_.FileName, $_.FileVersionInfo.CompanyName) }
  } catch { Show ("  看不到进程的情况：" + (Explain $_.Exception)) 'Yellow' }
}
function Show-Children([int]$id) {
  try {
    $kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$id")
    Show ("  它带起来、还在跑的进程：" + $(if ($kids.Count) { ($kids | ForEach-Object { "$($_.Name)（$($_.ProcessId)）" }) -join '，' } else { '没有' }))
  } catch { Show ("  查不到它带起来的进程：" + (Explain $_.Exception)) 'Yellow' }
}

function Invoke-Try([string]$name) {
  $title = @{ old = '0.2.0 的写法'; probe = '0.2.0 的写法，带记录'; new = '新写法'; noowner = '新写法，不要「主人」窗口'; fullenv = '0.2.0 的写法，带上全部环境变量' }[$name]
  $template = @{ old = $Old; probe = $Probe; new = $New; noowner = $NoOwner; fullenv = $Old }[$name]
  Show ''
  Show "===== $title =====" 'Cyan'
  Show ("请在弹出的窗口里选一个{0}，点确定。最多等 {1} 秒。" -f $(if ($Folder) { '文件夹' } else { '文件' }), $ChooseSeconds)
  $block = $null
  if ($name -ne 'fullenv') {
    $vars = @(Get-ChildItem Env: | Where-Object { $Kept -contains $_.Name } | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" })
    $block = ($vars -join "`0") + "`0"
  }
  $byFile = $name -eq 'new' -or $name -eq 'noowner'
  $temp = [IO.Path]::Combine([IO.Path]::GetTempPath(), "ss-picker-$([Guid]::NewGuid().ToString('N')).txt")
  $code = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes((Get-Script $template $temp)))
  $exe = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  try { $c = [SsChild]::Start("$exe -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -EncodedCommand $code", $block) }
  catch { Show ('起不来：' + (Explain $_.Exception)) 'Red'; return }
  Show "  0 毫秒  起了进程 $($c.Pid)"

  $paths = @(); $done = $null; $exit = $null; $exitAt = $null; $closedAt = $null; $cancel = $false; $stderr = @(); $open = 2; $lines = @(); $outClosed = $null; $fileAt = $null; $answer = $null
  while ($true) {
    $e = $null
    while ($c.Events.TryDequeue([ref]$e)) {
      $at = [long]$e[0]
      switch ($e[1]) {
        { $_ -eq 'out' -or $_ -eq 'out-rest' } {
          $odd = $e[2] -and $e[2] -cnotmatch '^(PATH .*|STAGE .*|CANCEL|DONE)$'
          Show ("  {0} 毫秒  {1}{2}" -f $at, $e[2], $(if ($e[1] -eq 'out-rest') { '（后面没有换行）' })) $(if ($odd) { 'Yellow' } else { 'Gray' })
          if ($odd) { Show ('      不是脚本写的。前几个字的编码：' + ((@($e[2].ToCharArray()) | Select-Object -First 24 | ForEach-Object { '{0:X4}' -f [int]$_ }) -join ' ')) 'Yellow' }
          if ($e[2]) { $lines += $e[2] }
          if ($e[2].StartsWith('PATH ')) { $paths += $e[2].Substring(5) }
          if ($e[2] -eq 'CANCEL') { $cancel = $true }
          if ($e[2] -ceq 'DONE') { $done = $at }
        }
        { $_ -eq 'err' -or $_ -eq 'err-rest' } { $stderr += $e[2] }
        'closed' {
          $open--; Show ("  {0} 毫秒  {1}关上了" -f $at, $(if ($e[2] -eq 'out') { '标准输出' } else { '报错输出' }))
          if ($e[2] -eq 'out') { $outClosed = $at }
          if ($open -eq 0) { $closedAt = $at }
        }
        'readfail' { Show ("  {0} 毫秒  读输出出错：{1}" -f $at, $e[2]) 'Red' }
      }
    }
    $now = $c.Clock.ElapsedMilliseconds
    if ($null -eq $exit) { $x = $c.ExitCode(); if ($x -ge 0) { $exit = $x; $exitAt = $now; Show "  $now 毫秒  进程退出，退出码 $x" } }
    if ($byFile -and $null -eq $fileAt -and [IO.File]::Exists($temp)) {
      try {
        $got = @([IO.File]::ReadAllText($temp, [Text.Encoding]::UTF8).Split([char]10))
        $fileAt = $now
        if ($got.Count -ge 2 -and $got[-1] -ceq 'END') { $answer = $got[0]; $paths = @($got | Select-Object -Skip 1 -First ($got.Count - 2)) }
        Show ("  {0} 毫秒  结果文件出来了：{1}，{2} 个路径" -f $now, $(if ($answer) { $answer } else { "内容不对（$($got.Count) 行）" }), $paths.Count) 'Green'
        if ($answer -ceq 'CANCEL') { $cancel = $true }
      } catch { Show ("  {0} 毫秒  结果文件暂时读不了，再试：{1}" -f $now, (Explain $_.Exception)) 'Yellow' }
    }
    if ($null -ne $exit -and $open -eq 0 -and $c.Events.IsEmpty) { break }
    $since = $null
    if ($null -ne $fileAt) { $since = $fileAt } elseif ($null -ne $done) { $since = $done } elseif ($null -ne $exitAt) { $since = $exitAt }
    if ($null -ne $since -and $now - $since -gt $LeaveSeconds * 1000) { break }
    if ($null -eq $since -and $now -gt $ChooseSeconds * 1000) { break }
    Start-Sleep -Milliseconds 20
  }

  $finished = $null -ne $exit -and $open -eq 0
  if ($stderr.Count) { Show ('  报错输出：' + ($stderr -join ' ')) 'Red' }
  if ($byFile) {
    $state = '还不知道，进程没有退出'
    if ($null -ne $exit) { $state = @{ '0' = '好的'; '1' = '不知道，脚本半路出错了'; '3' = '坏了，写的时候出错'; '4' = '坏了，句柄已经用不了'; '6' = '没有记，因为结果文件写不了' }["$exit"] }
    if ($exit -eq 0 -and $null -eq $done) { $state = $(if ($answer) { '丢了：脚本说写了，这边没有收到 DONE' } else { '不知道，脚本没有走到最后' }) }
    if (-not $state) { $state = "不知道，退出码 $exit" }
    Show "  标准输出：$state"
  }
  $joined = @($lines | Where-Object { $_ -cne 'DONE' -and $_ -cmatch 'DONE' }).Count -gt 0
  if ($byFile -and $answer) {
    Show ("  结论：从文件拿到了结果，新写法能用。{0}" -f $(if ($null -eq $exit) { "窗口进程 $LeaveSeconds 秒还没退出，插件会把它收掉，不影响上传。" } else { "窗口进程的退出码是 $exit，不影响结果。" })) 'Green'
  } elseif ($byFile -and $null -ne $fileAt) { Show '  结论：有结果文件，但内容不对。' 'Red' }
  elseif ($byFile -and $exit -eq 6) { Show '  结论：窗口进程写不了结果文件，原因在上面的报错输出里。' 'Red' }
  elseif ($byFile -and $null -ne $exit) { Show ("  结论：进程结束了，却没有结果文件，退出码 {0}（0x{0:X}）。看上面停在哪一个 STAGE。" -f $exit) 'Red' }
  elseif ($finished -and $null -ne $done -and $lines[-1] -ceq 'DONE') {
    $late = [Math]::Max($exitAt, $closedAt) - $done
    Show "  结论：给出结果后 $late 毫秒全部收尾，最后一行是 DONE。这一次 0.2.0 能拿到结果。" 'Green'
  } elseif ($finished -and $null -ne $done) {
    Show "  结论：DONE 后面多出了别的输出（上面黄色的）。0.2.0 会当成没有结果；新写法不受影响。" 'Yellow'
  } elseif ($finished -and $joined) {
    Show '  结论：DONE 和别的输出粘在了一行（上面黄色的）。0.2.0 认不出来；新写法从文件拿结果，不受影响。' 'Red'
  } elseif ($finished -and $exit -eq 0 -and $lines.Count -eq 0) {
    Show '  结论：正常退出，却一个字都没有输出：标准输出在开窗口期间没了。和 0.2.0 日志里的现象一致。' 'Red'
  } elseif ($finished -and $exit -eq 0) { Show '  结论：正常退出，但输出只有前半截（见上面），没有 DONE。' 'Red' }
  elseif ($finished) { Show ("  结论：窗口进程出错退出，退出码 {0}（0x{0:X}）。" -f $exit) 'Red' }
  elseif ($null -ne $exit) {
    Show "  结论：进程退了，但输出还被别的进程拿着，$LeaveSeconds 秒没关上。0.2.0 会一直等，看起来就是「选完没有反应」；新写法不受影响。" 'Yellow'
  } elseif ($null -ne $done) {
    Show "  结论：结果已经给出，但进程 $LeaveSeconds 秒还不退出。0.2.0 会一直等，看起来就是「选完没有反应」；新写法不受影响。" 'Yellow'
  } elseif ($paths.Count) { Show '  结论：路径给出来了，但卡在后面的收尾，没有 DONE。0.2.0 会一直等；新写法不受影响。' 'Yellow' }
  else { Show "  结论：$ChooseSeconds 秒没有结果。如果你已经点了确定，就是窗口自己卡住了，新写法也拿不到结果。" 'Yellow' }
  if (-not $finished) {
    if ($null -eq $exit) { Show-Stuck $c.Pid }
    Show-Children $c.Pid
    if ($null -eq $exit) { Show ("  结束这个窗口进程：" + $(if ($c.Kill()) { '好了' } else { '没有成功' })) }
  }
  if ($null -ne $outClosed -and $null -ne $exitAt -and $exitAt - $outClosed -gt 500) { Show "  注意：标准输出比进程早关了 $($exitAt - $outClosed) 毫秒，像是半路被关掉的。" 'Yellow' }
  if ($name -eq 'probe') {
    try {
      if ([IO.File]::Exists($temp)) {
        Show '  窗口进程自己记的：'
        [IO.File]::ReadAllLines($temp) | ForEach-Object { Show "    $_" }
        [IO.File]::Delete($temp)
        Show '  怎么看：前后的标准输出编号不一样，是被换掉了；「用不了」，是被关掉了；有「走到了最后一行」而上面没有 DONE，就是输出丢了，新写法不靠它，不受影响。'
      } else { Show '  窗口进程一个字都没有记下来：可能写临时文件被拦，或者一开始就没有跑起来。' 'Yellow' }
    } catch { Show ('  读不了或删不掉临时记录 ' + $temp + '：' + (Explain $_.Exception)) 'Yellow' }
  }
  if ($byFile) {
    foreach ($f in $temp, "$temp.tmp") { try { [IO.File]::Delete($f) } catch { Show ('  删不掉结果文件 ' + $f + '：' + (Explain $_.Exception)) 'Yellow' } }
  }
  if ($cancel) { Show '  你点了取消，没有东西可以检查。' }
  elseif (($answer -ceq 'OK' -or (-not $byFile -and $null -ne $done)) -and @($paths | Where-Object { $_ }).Count -eq 0) { Show '  点了确定，但没有给出本机路径，插件传不了。' 'Yellow' }
  $paths | Where-Object { $_ } | Select-Object -First 3 | ForEach-Object { Test-Chosen $_ }
}

Show ("Windows {0}，PowerShell {1}，{2}，语言模式 {3}，会话 {4}" -f [Environment]::OSVersion.Version, $PSVersionTable.PSVersion, $(if ([Environment]::Is64BitProcess) { '64 位' } else { '32 位' }), $ExecutionContext.SessionState.LanguageMode, [Diagnostics.Process]::GetCurrentProcess().SessionId)
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { Show '现在不在桌面上，窗口不会出现。请在那台电脑的桌面上打开 PowerShell 再跑。' 'Red'; exit 1 }
foreach ($name in $Tries) { Invoke-Try $name }
Show ''
Show '跑完了。请把上面的文字全部复制下来。里面有选中的路径，不想给人看到的先改掉。' 'Cyan'
