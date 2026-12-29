// 拖进来的东西：先只数个数和大小，合计不超过 20 MB 才读内容、分块交给后台。
import type { DropItem, TransferKind } from '../protocol.ts'
import type { Request } from './rpc.ts'

export const DROP_LIMIT = 20 * 1024 * 1024
const COUNT_LIMIT = 20_000
/** 编码后正好不超过一条消息 64 KiB 的上限。 */
const BLOCK = 47 * 1024
const LIST_LIMIT = 45_000

export type Found = { rel: string; file: File | null }
export type Dropped = {
  /** 拖进来的最外层：有没有文件、有没有文件夹。 */
  files: number
  folders: number
  name: string
  found: Found[]
  bytes: number
  /** 太大或太多，不读内容。这时 found 和 bytes 只数了一部分。 */
  big: boolean
}

/** 展开拖进来的文件夹。一超过上限就停，不白数。 */
export async function look(entries: FileSystemEntry[]): Promise<Dropped> {
  const d: Dropped = { files: 0, folders: 0, name: entries[0]?.name ?? '', found: [], bytes: 0, big: false }
  for (const e of entries) e.isDirectory ? d.folders++ : d.files++
  const walk = async (e: FileSystemEntry, rel: string): Promise<void> => {
    if (d.big) return
    if (e.isDirectory) {
      const reader = (e as FileSystemDirectoryEntry).createReader()
      let any = false
      for (;;) { // 一次最多给 100 个，要一直读到空
        const some = await new Promise<FileSystemEntry[]>((ok, no) => reader.readEntries(ok, no))
        if (some.length === 0) break
        any = true
        for (const x of some) await walk(x, `${rel}/${x.name}`)
      }
      if (!any) d.found.push({ rel: `${rel}/`, file: null })
    } else {
      const file = await new Promise<File>((ok, no) => (e as FileSystemFileEntry).file(ok, no))
      d.found.push({ rel, file })
      d.bytes += file.size
    }
    if (d.bytes > DROP_LIMIT || d.found.length > COUNT_LIMIT) d.big = true
  }
  for (const e of entries) await walk(e, e.name)
  return d
}

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; return c >>> 0 })
export function crc32(data: Uint8Array, before = 0): number {
  let c = ~before
  for (const b of data) c = TABLE[(c ^ b) & 255]! ^ (c >>> 8)
  return ~c >>> 0
}
export function base64(data: Uint8Array): string {
  let s = ''
  for (let at = 0; at < data.length; at += 8192) s += String.fromCharCode(...data.subarray(at, at + 8192))
  return btoa(s)
}

/** 把所有文件连成一条流，切成一样大的块。 */
async function* blocks(found: Found[]): AsyncGenerator<Uint8Array> {
  let block = new Uint8Array(BLOCK)
  let used = 0
  for (const { file } of found) {
    for (let at = 0; file && at < file.size;) {
      const take = Math.min(BLOCK - used, file.size - at)
      const piece = new Uint8Array(await file.slice(at, at + take).arrayBuffer())
      if (piece.length !== take) throw new Error('文件变短了')
      block.set(piece, used)
      at += take
      used += take
      if (used === BLOCK) { yield block; block = new Uint8Array(BLOCK); used = 0 }
    }
  }
  if (used > 0) yield block.subarray(0, used)
}
function* lists(found: Found[]): Generator<DropItem[]> {
  let list: DropItem[] = []
  let size = 0
  for (const { rel, file } of found) {
    const item = { rel, size: file?.size ?? 0, mtime: file?.lastModified ?? 0 }
    const add = new TextEncoder().encode(JSON.stringify(item)).length + 1
    if (size + add > LIST_LIMIT) { yield list; list = []; size = 0 }
    list.push(item)
    size += add
  }
  if (list.length > 0) yield list
}

/** 交给后台。交完才返回；半路出错就告诉后台不交了，再把错误抛出去。 */
export async function handOver(d: Dropped, to: { rev: number; path: string }, request: Request): Promise<void> {
  const kind: TransferKind = d.files + d.folders > 1 ? 'many' : d.folders ? 'folder' : 'file'
  const { id } = await request('drop.begin', { ...to, name: d.name, kind, count: d.found.length, bytes: d.bytes })
  const bulk = { bulk: true }
  try {
    for (const items of lists(d.found)) await request('drop.items', { id, items }, bulk)
    let seq = 0
    let crc = 0
    for await (const b of blocks(d.found)) {
      crc = crc32(b, crc)
      await request('drop.chunk', { id, seq: seq++, data: base64(b) }, bulk)
    }
    await request('drop.end', { id, crc }, bulk)
  } catch (e) {
    await request('drop.abort', { id }).catch(() => undefined) // 后台自己也会等不到就作废
    throw e
  }
}
