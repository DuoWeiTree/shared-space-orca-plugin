// 开始传之前：清点有哪些文件、查重名、查磁盘空间。
import fs from 'node:fs'
import path from 'node:path'
import { describeError, errorCode, type Log } from '../log.ts'
import { each, type Objects } from '../s3/objects.ts'
import type { S3 } from '../s3/client.ts'
import { arrange, inside, localName, withNumber } from './local-name.ts'
import { reading, stopIfAborted, TransferError, writing } from './step.ts'
import type { Task, TaskFile } from './types.ts'

/** 剩这么多就不再往里写，免得把系统盘塞满。 */
const SPARE = 50 * 1024 * 1024
const ASK_EACH = 20
const AT_ONCE = 6

/** Mac 会把一个字拆成几个字符存，合起来别的系统才认得。 */
export const tidyName = (name: string, platform: string) => (platform === 'darwin' ? name.normalize('NFC') : name)

export async function planUpload(task: Task, d: { signal: AbortSignal; platform: string; log: Log }): Promise<{ files: TaskFile[]; links: number }> {
  const files: TaskFile[] = []
  const keys = new Set<string>()
  let links = 0
  const add = (rel: string, local: string, size: number, mtime: number) => {
    const key = task.remote + rel
    // 一次选了不同文件夹里的同名文件：第二个起自动换名，不让它们互相盖掉。
    files.push({ rel, key, local, size, mtime, state: 'todo', mode: keys.has(key) ? 'both' : 'new' })
    keys.add(key)
  }
  const walk = async (dir: string, rel: string): Promise<void> => {
    stopIfAborted(d.signal)
    const inner = await reading(() => fs.promises.readdir(dir, { withFileTypes: true }))
    if (inner.length === 0) add(rel, dir, 0, 0)
    for (const x of inner) {
      const local = path.join(dir, x.name)
      const next = rel + tidyName(x.name, d.platform)
      const st = await reading(() => fs.promises.lstat(local))
      if (st.isDirectory()) await walk(local, `${next}/`)
      else if (st.isFile()) add(next, local, st.size, st.mtimeMs)
      else {
        links++
        d.log.info('plan.skipped', { task: task.id, file: next, link: st.isSymbolicLink() })
      }
    }
  }
  for (const { path: local, rel } of task.sources) {
    if (rel.endsWith('/')) { add(rel, local, 0, 0); continue } // 拖进来的空文件夹
    const st = await reading(() => fs.promises.stat(local)) // 直接选中的链接，传它指向的内容
    if (st.isDirectory()) await walk(local, `${rel}/`)
    else if (st.isFile()) add(rel, local, st.size, st.mtimeMs)
    else links++
  }
  return { files, links }
}

/** 哪些位置已经有同名文件。返回序号和已有的那个。 */
export async function findConflicts(files: TaskFile[], remote: string, s3: S3, o: Objects): Promise<Map<number, { size: number; mtime: number }>> {
  const found = new Map<number, { size: number; mtime: number }>()
  const byDir = new Map<string, number[]>()
  const fresh = new Map<string, boolean>()
  for (const [i, f] of files.entries()) {
    if (f.mode !== 'new' || f.rel.endsWith('/')) continue
    const top = f.rel.includes('/') ? f.rel.slice(0, f.rel.indexOf('/') + 1) : ''
    if (top && !fresh.has(top)) { // 整个文件夹都还没有，就不用一层层查
      const page = await s3.listPage({ prefix: remote + top, max: 1, deep: true })
      fresh.set(top, page.files.length === 0)
    }
    if (fresh.get(top)) continue
    const dir = f.key.slice(0, f.key.lastIndexOf('/') + 1)
    byDir.set(dir, [...(byDir.get(dir) ?? []), i])
  }
  const jobs: (() => Promise<void>)[] = []
  for (const [dir, list] of byDir) {
    if (list.length <= ASK_EACH) {
      for (const i of list) jobs.push(async () => { const old = await o.stat(files[i]!.key); if (old) found.set(i, old) })
    } else {
      jobs.push(async () => {
        const wanted = new Map(list.map((i) => [files[i]!.key.slice(dir.length), i]))
        for (let token: string | undefined; ;) {
          const page = await s3.listPage({ prefix: dir, max: 1000, ...(token ? { token } : {}) })
          for (const [name, size, mtime] of page.files) if (wanted.has(name)) found.set(wanted.get(name)!, { size, mtime })
          if (!page.next) return
          token = page.next
        }
      })
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let j = jobs.shift(); j; j = jobs.shift()) await j() }))
  return found
}

/** 要传的东西里，哪些在目标文件夹里已经有同名的，文件或文件夹都算。 */
export async function findTaken(task: Task, o: Objects): Promise<string[]> {
  const names = [...new Set(task.sources.map((s) => s.rel))]
  const taken = new Set<string>()
  await each(names, AT_ONCE, async (name) => { if ((await o.stat(task.remote + name)) || (await o.any(`${task.remote}${name}/`))) taken.add(name) })
  return names.filter((n) => taken.has(n))
}

/** 下载到指定位置时会用的完整路径。 */
export const placeFor = (into: string, name: string, platform: string) => inside(into, [localName(name, platform)])

/** 建一个新的文件夹，同名就加编号，绝不混进已有的文件夹里。 */
async function makeRoot(dir: string, name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const root = inside(dir, [n === 1 ? name : withNumber(name, n)])
    try {
      await fs.promises.mkdir(root)
      return root
    } catch (e) {
      if (errorCode(e) !== 'EEXIST') throw e
    }
  }
}

export async function planDownload(task: Task, d: { o: Objects; /** 存进哪个文件夹 */ downloads: string; signal: AbortSignal; platform: string; log?: Log }): Promise<{ files: TaskFile[]; root: string | null }> {
  await writing(() => fs.promises.mkdir(d.downloads, { recursive: true }))
  if (task.kind === 'file') {
    const it = await d.o.stat(task.remote)
    if (!it) throw new TransferError({ kind: 'gone' })
    await checkRoom(d.downloads, it.size, d.log)
    const local = await writing(async () => inside(d.downloads, [localName(task.name, d.platform)]))
    return { root: null, files: [{ rel: task.name, key: task.remote, local, size: it.size, mtime: it.mtime, state: 'todo' }] }
  }
  const found: [string, number, number][] = []
  let any = false
  for await (const page of d.o.walk(task.remote)) {
    stopIfAborted(d.signal)
    any ||= page.length > 0
    for (const [rel, size, mtime] of page) if (rel !== '') found.push([rel, size, mtime]) // 空名字是这个文件夹自己
  }
  if (!any) throw new TransferError({ kind: 'gone' })
  await checkRoom(d.downloads, found.reduce((sum, f) => sum + f[1], 0), d.log)
  const places = arrange(found.map((f) => f[0]), d.platform)
  const root = task.root ?? await writing(() => makeRoot(d.downloads, localName(task.name, d.platform)))
  const files = await writing(async () => found.map(([rel, size, mtime], i): TaskFile => ({ rel, key: task.remote + rel, local: inside(root, places[i]!), size, mtime, state: 'todo' })))
  return { files, root }
}

export async function checkRoom(dir: string, need: number, log?: Log): Promise<void> {
  let free: number
  try {
    const st = await fs.promises.statfs(dir)
    free = st.bavail * st.bsize
  } catch (e) {
    log?.warn('room.unknown', { dir, error: describeError(e) }) // 查不到就照常写，写满时一样会报
    return
  }
  if (need > 0 && free < need + SPARE) throw new TransferError({ kind: 'no-space', short: need + SPARE - free })
}
