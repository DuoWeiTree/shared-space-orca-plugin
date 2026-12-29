// 收面板交过来的小文件。面板把所有文件连成一条流，切成块依次交；收齐核对后才算进入后台。
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { crc32 } from 'node:zlib'
import type { DropItem, TransferKind } from '../../protocol.ts'
import { describeError, type Log } from '../log.ts'
import type { Current, Engine } from './engine.ts'

/** 拖入一次合计最多这么多；再大就走系统选择窗口。 */
export const DROP_LIMIT = 20 * 1024 * 1024
const COUNT_LIMIT = 20_000

type Drop = {
  dir: string
  count: number
  bytes: number
  items: DropItem[]
  listed: number
  /** 下一块的序号，和已经收到的字节数。 */
  seq: number
  got: number
  crc: number
  /** 正在写第几个文件，写到哪了。 */
  at: number
  offset: number
  fd: number | null
  timer: ReturnType<typeof setTimeout> | undefined
  started: number
}
export type Inbox = {
  begin(o: { current: Current; to: string; label: string; name: string; kind: TransferKind; count: number; bytes: number }): string
  items(id: string, items: DropItem[]): void
  chunk(id: string, seq: number, data: string): void
  end(id: string, crc: number): void
  abort(id: string): void
  /** 删掉没有任务认领的暂存文件。 */
  sweep(): void
  stop(): void
}

const refuse = (code: string, message: string) => Object.assign(new Error(message), { code })
const isSize = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0

/** 名字只当作存储里的名字用，落盘时用编号，所以不会写到别处；但也不收走样的名字。 */
function checkItem({ rel, size, mtime }: DropItem): void {
  const parts = typeof rel === 'string' ? rel.replace(/\/$/, '').split('/') : ['']
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\0'))) throw refuse('SS_DROP_NAME', '文件名不对')
  if (!isSize(size) || !Number.isFinite(mtime) || (rel.endsWith('/') && size > 0)) throw refuse('SS_DROP_SIZE', '文件大小不对')
}

export function createInbox({ dir, engine, log, patience = 20_000 }: { dir: string; engine: Engine; log: Log; /** 这么久没有下一块，就当面板已经不在了。 */ patience?: number }): Inbox {
  const drops = new Map<string, Drop>()

  const close = (d: Drop) => {
    clearTimeout(d.timer)
    if (d.fd !== null) fs.closeSync(d.fd)
    d.fd = null
  }
  const giveUp = (id: string, why: string) => {
    const d = drops.get(id)
    if (!d) return
    close(d)
    drops.delete(id)
    log.warn('drop.unread', { task: id, why, got: d.got, bytes: d.bytes, listed: d.listed, count: d.count, ms: Date.now() - d.started })
    engine.unread(id)
  }
  const watch = (id: string, d: Drop) => {
    clearTimeout(d.timer)
    d.timer = setTimeout(() => giveUp(id, 'silent'), patience)
  }
  /** 出一点错，整批作废：不能让人以为传全了。 */
  const during = (id: string, run: (d: Drop) => void) => {
    const d = drops.get(id)
    if (d && !engine.isReading(id)) { // 在面板里点了取消
      close(d)
      drops.delete(id)
      fs.rmSync(d.dir, { recursive: true, force: true })
    }
    if (!d || !engine.isReading(id)) throw refuse('SS_DROP_GONE', '这一批已经不收了')
    try {
      run(d)
      watch(id, d)
    } catch (e) {
      log.error('drop.failed', { task: id, error: describeError(e) })
      giveUp(id, 'error')
      throw e
    }
  }
  const fileOf = (d: Drop, i: number) => path.join(d.dir, String(i))
  /** 把写满的文件收尾，换到下一个；空文件和空文件夹在这里建好。 */
  const advance = (d: Drop) => {
    while (d.at < d.items.length && d.offset === d.items[d.at]!.size) {
      const { rel, mtime } = d.items[d.at]!
      const file = fileOf(d, d.at)
      if (rel.endsWith('/')) fs.mkdirSync(file, { mode: 0o700 })
      else {
        fs.closeSync(d.fd ?? fs.openSync(file, 'wx', 0o600))
        d.fd = null
        fs.utimesSync(file, mtime / 1000, mtime / 1000) // 重名时要给人看原来的修改时间
      }
      d.at++
      d.offset = 0
    }
  }

  return {
    begin({ count, bytes, name, kind, ...where }) {
      if (!isSize(bytes) || bytes > DROP_LIMIT) throw refuse('SS_DROP_TOO_BIG', '超过 20 MB')
      if (!isSize(count) || count < 1 || count > COUNT_LIMIT) throw refuse('SS_DROP_TOO_MANY', '文件太多')
      const place = path.join(dir, randomBytes(8).toString('hex'))
      fs.mkdirSync(place, { recursive: true, mode: 0o700 })
      const id = engine.addReading({ ...where, name: String(name).slice(0, 1024), kind, inbox: place, total: bytes })
      const d: Drop = { dir: place, count, bytes, items: [], listed: 0, seq: 0, got: 0, crc: 0, at: 0, offset: 0, fd: null, timer: undefined, started: Date.now() }
      drops.set(id, d)
      watch(id, d)
      return id
    },
    items: (id, items) => during(id, (d) => {
      for (const x of items) {
        checkItem(x)
        d.items.push(x)
        d.listed += x.size
      }
      if (d.items.length > d.count || d.listed > d.bytes) throw refuse('SS_DROP_LIST', '清单和说好的对不上')
    }),
    chunk: (id, seq, data) => during(id, (d) => {
      if (seq !== d.seq) throw refuse('SS_DROP_ORDER', `要第 ${d.seq} 块，来的是第 ${seq} 块`)
      if (d.items.length !== d.count || d.listed !== d.bytes) throw refuse('SS_DROP_LIST', '清单还没交完')
      let rest = Buffer.from(data, 'base64')
      if (rest.length === 0 || d.got + rest.length > d.bytes) throw refuse('SS_DROP_SIZE', '内容和清单对不上')
      d.crc = crc32(rest, d.crc)
      d.seq++
      d.got += rest.length
      while (rest.length > 0) {
        advance(d)
        const take = Math.min(rest.length, d.items[d.at]!.size - d.offset)
        d.fd ??= fs.openSync(fileOf(d, d.at), 'wx', 0o600)
        for (let done = 0; done < take;) done += fs.writeSync(d.fd, rest, done, take - done)
        d.offset += take
        rest = rest.subarray(take)
      }
      advance(d)
      engine.reading(id, d.got)
    }),
    end: (id, crc) => during(id, (d) => {
      advance(d)
      if (d.at !== d.count || d.got !== d.bytes || d.listed !== d.bytes) throw refuse('SS_DROP_SHORT', '没有收齐')
      if ((crc >>> 0) !== d.crc) throw refuse('SS_DROP_CRC', '内容核对不上')
      close(d)
      drops.delete(id)
      log.info('drop.received', { task: id, count: d.count, bytes: d.bytes, chunks: d.seq, ms: Date.now() - d.started })
      engine.received(id, d.items.map(({ rel }, i) => ({ rel, path: fileOf(d, i) })))
    }),
    abort: (id) => giveUp(id, 'panel'),
    sweep() {
      const wanted = engine.inboxes()
      let names: string[] = []
      try { names = fs.readdirSync(dir) } catch (e) { if ((e as { code?: string }).code !== 'ENOENT') log.warn('inbox.unreadable', { error: describeError(e) }) }
      for (const n of names) {
        if (wanted.has(path.join(dir, n))) continue
        log.info('inbox.swept', { name: n })
        fs.rmSync(path.join(dir, n), { recursive: true, force: true })
      }
    },
    stop() {
      for (const d of drops.values()) close(d)
      drops.clear()
    }
  }
}
