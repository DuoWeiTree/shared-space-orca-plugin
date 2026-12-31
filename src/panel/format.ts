// 名字、大小、时间、路径的写法。
import { T } from '../i18n/index.ts'
import { ROOT } from '../protocol.ts'

export type Kind = 'folder' | 'image' | 'video' | 'pdf' | 'doc' | 'sheet' | 'slide' | 'audio' | 'zip'

const KINDS: [Kind, string][] = [
  ['image', 'png jpg jpeg webp gif svg bmp heic tif tiff psd ai'], ['video', 'mp4 mov mkv webm avi m4v wmv'], ['pdf', 'pdf'],
  ['sheet', 'xlsx xls xlsm csv et numbers'], ['slide', 'pptx ppt key dps'], ['audio', 'mp3 wav m4a flac aac ogg'], ['zip', 'zip rar 7z tar gz tgz']
]
const BY_EXT = new Map(KINDS.flatMap(([kind, list]) => list.split(' ').map((ext) => [ext, kind] as const)))
export const kindOf = (name: string): Kind => BY_EXT.get(name.split('.').pop()!.toLowerCase()) ?? 'doc'

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function formatTime(ms: number, now = new Date()): string {
  if (!ms) return ''
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  const daysAgo = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) / 86_400_000)
  if (daysAgo === 0 || daysAgo === 1) return T.time[daysAgo ? 'yesterday' : 'today'](`${two(d.getHours())}:${two(d.getMinutes())}`)
  return d.getFullYear() === now.getFullYear() ? T.time.day(d.getMonth() + 1, d.getDate()) : T.time.full(d.getFullYear(), d.getMonth() + 1, d.getDate())
}

export const count = (n: number) => n.toLocaleString('en-US')

// 路径一律以 / 结尾，最上层是空字符串。这样名字为空的怪文件夹（连着两个斜杠）也进得去。
export const childPath = (path: string, name: string) => `${path}${name}/`
export const crumbsOf = (path: string): string[] => (path === '' ? [] : path.slice(0, -1).split('/'))
export const parentPath = (path: string) => path.slice(0, path.slice(0, -1).lastIndexOf('/') + 1)
export const shownName = (name: string) => (name === '' ? T.noName : name)
/** 上传到哪个文件夹。后台给的最外层是 ROOT，不是写好的字。 */
export const placeName = (label: string) => (label === ROOT ? T.allFiles : shownName(label))

/** 存储桶名/路径/文件名 */
export const copyPathOf = (conn: { bucket: string; startFolder: string }, path: string, name: string) =>
  `${conn.bucket}/${conn.startFolder ? `${conn.startFolder}/` : ''}${path}${name}`
