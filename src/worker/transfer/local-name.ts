// 存储里的名字变成本机能用的名字。存储里什么名字都可能有，这里保证文件只会落在选定的文件夹里。
import path from 'node:path'

const MAX_BYTES = 240 // 系统上限是 255，留出「 (12)」的位置

/** 会让名字显示成别的样子的字符，例如把 exe 倒着显示成 gpj。 */
const DISGUISE = '\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069'
const COMMON = new RegExp(`[\\\\/\\u0000-\\u001f\\u007f${DISGUISE}]`, 'g')
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\.|$)/i

/** 后缀太长多半不是后缀，不值得保。 */
function split(name: string): [stem: string, ext: string] {
  const dot = name.lastIndexOf('.')
  return dot > 0 && name.length - dot <= 20 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
}

function shorten(name: string): string {
  if (Buffer.byteLength(name) <= MAX_BYTES) return name
  const [stem, ext] = split(name)
  let room = MAX_BYTES - Buffer.byteLength(ext)
  let out = ''
  for (const c of stem) { // 按整个字符截，不把一个字或表情切成两半
    room -= Buffer.byteLength(c)
    if (room < 0) break
    out += c
  }
  return out + ext
}

export function localName(raw: string, platform: string): string {
  let name = raw.toWellFormed().replace(COMMON, '_')
  if (platform === 'darwin') name = name.replaceAll(':', '_')
  if (platform === 'win32') name = name.replace(/[<>:"|?*]/g, '_')
  if (/^\.*$/.test(name)) name = '_'.repeat(Math.max(1, name.length)) // 空的、.、..
  name = shorten(name)
  if (platform === 'win32') {
    name = name.replace(/[. ]+$/, (tail) => '_'.repeat(tail.length))
    if (RESERVED.test(name)) name = `_${name}`
  }
  return name
}

/** a.txt → a (2).txt */
export function withNumber(name: string, n: number): string {
  const [stem, ext] = split(name)
  return `${stem} (${n})${ext}`
}

/** 这些系统上，A.txt 和 a.txt 是同一个文件。 */
const foldFor = (platform: string) => (platform === 'win32' || platform === 'darwin' ? (s: string) => s.normalize('NFC').toLowerCase() : (s: string) => s)

/**
 * 给一个文件夹里的全部文件安排本机位置。以 / 结尾的是空文件夹。
 * 改过字符以后撞名的、只差大小写的、文件和文件夹同名的，都各自编号，谁也不盖掉谁。
 */
export function arrange(keys: string[], platform: string): string[][] {
  const fold = foldFor(platform)
  type Node = { taken: Set<string>; dirs: Map<string, { name: string; node: Node }> }
  const make = (): Node => ({ taken: new Set(), dirs: new Map() })
  const root = make()
  const claim = (node: Node, raw: string) => {
    const base = localName(raw, platform)
    let name = base
    for (let n = 2; node.taken.has(fold(name)); n++) name = withNumber(base, n)
    node.taken.add(fold(name))
    return name
  }
  return keys.map((key) => {
    const parts = key.split('/')
    const file = parts.pop()!
    let node = root
    const out: string[] = []
    for (const raw of parts) {
      let dir = node.dirs.get(raw)
      if (!dir) {
        dir = { name: claim(node, raw), node: make() }
        node.dirs.set(raw, dir)
      }
      out.push(dir.name)
      node = dir.node
    }
    if (file !== '') out.push(claim(node, file))
    return out
  })
}

/** 拼出完整路径，并再核对一次没有跑到外面去。 */
export function inside(root: string, parts: string[]): string {
  const full = path.resolve(root, ...parts)
  const base = path.resolve(root)
  if (full !== base && !full.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) {
    throw Object.assign(new Error('这个名字会写到文件夹外面'), { code: 'SS_OUTSIDE' })
  }
  return full
}
