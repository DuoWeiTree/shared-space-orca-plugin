// 命令里写的路径。本机路径只收完整的；存储里的路径不许有会跑到别处的写法。
import path from 'node:path'
import type { Active } from '../connection.ts'
import { objects } from '../s3/objects.ts'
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

/**
 * 面板复制出来的路径从存储桶名开始，后面接起始文件夹；命令要的是面板里看到的那一段。认出来就去掉前面的。
 * 里面刚好也有一个和桶同名的文件夹时分不清，不猜，请 AI 写明；开头写 ./ 就是指里面那个。
 */
export async function insidePath(raw: string, tidy: string, a: Active): Promise<LocalPath> {
  const { bucket } = a.conn
  const head = `${bucket}/${a.base}`
  if (/^\.\//.test(raw) || !`${tidy}/`.startsWith(head)) return { ok: true, path: tidy }
  const rest = `${tidy}/`.slice(head.length).replace(/\/$/, '')
  if (await objects(a.s3).any(`${a.base}${bucket}/`)) return { ok: false, why: `「${bucket}」是存储桶的名字，里面也有一个同名的文件夹，分不清是哪个。从面板复制的路径，改写成 ./${rest}；要的是里面那个文件夹，改写成 ./${tidy}` }
  return { ok: true, path: rest }
}
