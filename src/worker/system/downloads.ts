// 找系统真正的「下载」文件夹。Windows 上用户可能挪过位置，所以问系统，不自己拼。
import fs from 'node:fs'
import path from 'node:path'
import { errorCode, type Log } from '../log.ts'
import { failed, linesOf, powershell, type Run } from './run.ts'

export type SystemDeps = { platform: string; env: Record<string, string | undefined>; run: Run; log?: Log }

export async function findDownloads(deps: SystemDeps & { home: string }): Promise<{ dir: string; via: string }> {
  const { platform, env, home, run } = deps
  if (platform === 'win32') {
    const [cmd, args] = powershell(env, `'PATH ' + (New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path`)
    const r = await run(cmd, args, { timeoutMs: 20_000, ...(deps.log ? { log: deps.log } : {}) })
    const dir = linesOf(r.stdout).find((l) => l.startsWith('PATH '))?.slice(5).trim()
    if (r.code !== 0 || !dir) throw failed('PowerShell', r)
    return { dir, via: 'Windows 已知文件夹' }
  }
  const usual = path.join(home, 'Downloads')
  if (platform === 'darwin') return { dir: usual, via: 'Mac 固定位置（没有实测）' }

  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, '.config')
  const file = path.join(base, 'user-dirs.dirs')
  try {
    const raw = [...fs.readFileSync(file, 'utf8').matchAll(/^\s*XDG_DOWNLOAD_DIR="((?:[^"\\]|\\.)*)"/gm)].at(-1)?.[1]?.replace(/\\(.)/g, '$1')
    const dir = raw?.startsWith('$HOME') ? path.join(home, raw.slice(5)) : raw
    // 设成主目录本身表示「停用」，不能把文件直接倒进主目录。
    if (dir && path.isAbsolute(dir) && path.resolve(dir) !== path.resolve(home)) return { dir, via: file }
    return { dir: usual, via: `${file} 里没有可用的设置` }
  } catch (e) {
    return { dir: usual, via: `读不到 ${file}（${errorCode(e) ?? String(e)}）` }
  }
}
