// 命令里写的路径。本机路径只收完整的；存储里的路径不许有会跑到别处的写法。
import path from 'node:path'
import { localName } from '../transfer/local-name.ts'

export type LocalPath = { ok: true; path: string } | { ok: false; why: string }

const HOW: Record<string, string> = { win32: '要写完整路径，比如 C:\\资料\\a.txt 或 /c/资料/a.txt', other: '要写完整路径，从 / 开始，不能用 ~ 或相对路径' }

function windows(raw: string): string | null {
  const bash = /^(?:\/cygdrive)?\/([a-z])(\/.*)?$/i.exec(raw)
  const text = bash ? `${bash[1]}:${bash[2] ?? '/'}` : raw
  const drive = /^[a-z]:[\\/]/i.test(text)
  if (!drive && !/^[\\/]{2}[^\\/?.][^\\/]*[\\/]+[^\\/]+/.test(text)) return null
  const full = path.win32.resolve(text)
  const { root } = path.win32.parse(full)
  const parts = full.slice(root.length).split('\\').filter(Boolean)
  // 冒号会写进文件的隐藏部分，con、nul 之类是设备：Windows 上本来就没有这样的文件。
  if (parts.some((p) => /[<>:"|?*\u0000-\u001f]/.test(p) || localName(p, 'win32').startsWith('_') !== p.startsWith('_'))) return null
  return drive ? full[0]!.toUpperCase() + full.slice(1) : full.replace(/\\$/, '')
}

export function localPath(raw: string, platform: string): LocalPath {
  const full = platform === 'win32' ? windows(raw) : raw.startsWith('/') ? path.posix.resolve(raw) : null
  return full === null ? { ok: false, why: `${HOW[platform] ?? HOW.other}：${raw}` } : { ok: true, path: full }
}

/** 返回不带首尾斜杠的路径，最外层是空的。null 是不能用。 */
export function storePath(raw: string): string | null {
  const tidy = raw.replace(/^\.(\/|$)/, '').replace(/^\/+|\/+$/g, '')
  if (tidy === '') return ''
  if (Buffer.byteLength(tidy) > 1024 || tidy.split('/').some((s) => s === '' || s === '.' || s === '..')) return null
  return tidy
}
