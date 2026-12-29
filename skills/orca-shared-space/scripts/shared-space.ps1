# Hands a command to the Shared Space plugin running inside Orca.
# Exit codes: 0 done, 1 failed or needs the user, 3 plugin not running, 4 still transferring.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 scripts that have no BOM.
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
try { [Console]::OutputEncoding = $utf8 } catch { [Console]::Error.WriteLine("Output may be garbled: $($_.Exception.Message)") }
$base = $env:SHARED_SPACE_ORCA_HOME
if (-not $base) { $base = Join-Path $HOME '.shared-space-orca' }
$link = Join-Path (Join-Path $base 'agent') 'link'
$off = 'Shared Space is not running. Ask the user to open Orca and enable the Shared Space plugin.'
function Stop-With([int]$code, [string]$text) { [Console]::Error.WriteLine($text); exit $code }
if (-not (Test-Path -LiteralPath $link)) { Stop-With 3 $off }
$conf = [IO.File]::ReadAllText($link)
$url = [regex]::Match($conf, 'url = "(.+)"').Groups[1].Value
$pass = [regex]::Match($conf, 'Authorization: (.+)"').Groups[1].Value
$body = $utf8.GetBytes([string]::Join([string][char]0, [string[]]$args))
$status = 0
try {
  $req = [Net.HttpWebRequest]::Create($url)
  $req.Method = 'POST'
  $req.Proxy = $null
  $req.Timeout = 90000
  $req.ContentType = 'application/octet-stream'
  $req.Headers['Authorization'] = $pass
  $out = $req.GetRequestStream(); $out.Write($body, 0, $body.Length); $out.Close()
  $res = $req.GetResponse()
} catch {
  $e = $_.Exception
  while ($e -and -not ($e -is [Net.WebException])) { $e = $e.InnerException }
  if ($e -and $e.Status -eq [Net.WebExceptionStatus]::Timeout) { Stop-With 1 'No answer for a long time. A transfer may have started: check with status before trying again.' }
  if (-not $e -or -not $e.Response) { Stop-With 3 "$off ($($_.Exception.GetBaseException().Message))" }
  $res = $e.Response
}
$status = [int]$res.StatusCode
$text = (New-Object IO.StreamReader($res.GetResponseStream(), $utf8)).ReadToEnd()
if ($status -eq 202) { [Console]::Out.WriteLine($text); exit 4 }
if ($status -eq 503) { Stop-With 3 $text }
if ($status -ne 200) { Stop-With 1 $text }
if ($text -eq '') { [Console]::Error.WriteLine([regex]::Unescape('\uff08\u7a7a\u7684\uff0c\u6216\u6ca1\u6709\u8fd9\u4e2a\u6587\u4ef6\u5939\uff09')) } else { [Console]::Out.WriteLine($text) }
exit 0
