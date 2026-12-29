// 先记下每个文件的样子，动手前重新列一遍，只删还是原样的那些。
import { S3Error } from '../s3/client.ts'
import { each, type Objects, type Stamp } from '../s3/objects.ts'
import { aborted, stopIfAborted } from '../transfer/step.ts'

/** folder 的 key 以 / 结尾。 */
export type Target = { key: string; folder: boolean }
export const same = (a: Stamp, b: Stamp) => a.size === b.size && a.mtime === b.mtime && a.etag === b.etag
/** 以 / 结尾的是文件夹自己，不算文件。 */
export const isFile = (key: string) => !key.endsWith('/')

const ASK_EACH = 20
const AT_ONCE = 6
export const TOO_MANY = 200_000

/** 这些东西现在的样子，一批一批给。 */
async function* pages(o: Objects, targets: Target[], signal?: AbortSignal): AsyncGenerator<Map<string, Stamp>> {
  const opt = signal ? { signal } : {}
  const files = targets.filter((t) => !t.folder).map((t) => t.key)
  if (files.length > 0 && files.length <= ASK_EACH) {
    const page = new Map<string, Stamp>()
    await each(files, AT_ONCE, async (key) => { const s = await o.stat(key, signal); if (s) page.set(key, s) })
    yield page
  } else if (files.length > 0) {
    // 选了很多时，按所在的文件夹列，比一个个查快得多。
    const wanted = new Set(files)
    for (const dir of new Set(files.map((k) => k.slice(0, k.lastIndexOf('/') + 1)))) {
      for await (const page of o.walk(dir, { flat: true, ...opt })) {
        yield new Map(page.map(([rest, size, mtime, etag]): [string, Stamp] => [dir + rest, { size, mtime, etag }]).filter(([k]) => wanted.has(k)))
      }
    }
  }
  for (const { key } of targets.filter((t) => t.folder)) {
    for await (const page of o.walk(key, opt)) yield new Map(page.map(([rest, size, mtime, etag]) => [key + rest, { size, mtime, etag }]))
  }
}

export async function survey(o: Objects, targets: Target[], d: { signal?: AbortSignal; onCount?: (files: number, bytes: number) => void } = {}): Promise<Map<string, Stamp>> {
  const all = new Map<string, Stamp>()
  let files = 0
  let bytes = 0
  for await (const page of pages(o, targets, d.signal)) {
    if (d.signal) stopIfAborted(d.signal)
    for (const [key, stamp] of page) {
      all.set(key, stamp)
      if (isFile(key)) files++
      bytes += stamp.size
    }
    if (all.size > TOO_MANY) throw Object.assign(new Error('文件太多'), { code: 'SS_TOO_MANY' })
    d.onCount?.(files, bytes)
  }
  return all
}

export type Swept = {
  /** 该删、现在还在的，和原因。 */
  left: Map<string, S3Error>
  /** 记下以后被人改过的，没有动。 */
  changed: string[]
  /** 记下以后新放进来的，没有动。 */
  fresh: string[]
}

/** 只删 counted 里有、而且还是原样的。signal：删完手上这一批就停。 */
export async function sweep(o: Objects, targets: Target[], counted: ReadonlyMap<string, Stamp>, d: { signal?: AbortSignal; onDone?: (n: number) => void } = {}): Promise<Swept> {
  const failed = new Map<string, S3Error>()
  const changed = new Set<string>()
  const fresh = new Set<string>()
  const own = new Set(targets.filter((t) => t.folder).map((t) => t.key))
  /** 文件夹自己最后删：中途停下时，文件夹还在。 */
  const last: string[] = []
  let refused: S3Error | null = null
  const drop = async (keys: string[]) => {
    if (keys.length === 0) return
    if (d.signal?.aborted) throw aborted()
    const bad = await o.remove(keys)
    for (const [k, e] of bad) failed.set(k, e)
    d.onDone?.(keys.filter((k) => isFile(k) && !bad.has(k)).length)
    // 整批都被拒绝，后面的也不会有别的结果。
    const [first] = bad.values()
    if (bad.size === keys.length && first?.kind === 'denied') refused = first
  }
  for await (const page of pages(o, targets, d.signal)) {
    const go: string[] = []
    for (const [key, stamp] of page) {
      const was = counted.get(key)
      if (!was) fresh.add(key)
      else if (!same(was, stamp)) changed.add(key)
      else (own.has(key) ? last : go).push(key)
    }
    await drop(go)
    if (refused) break
  }
  if (!refused) await drop(last)

  // 不全信回答：再列一遍，还在的就是没删掉。
  const left = new Map<string, S3Error>()
  for await (const page of pages(o, targets)) {
    for (const [key, stamp] of page) {
      const was = counted.get(key)
      if (!was) fresh.add(key)
      else if (!same(was, stamp)) changed.add(key)
      else left.set(key, failed.get(key) ?? refused ?? new S3Error('unknown', 'STILL_THERE'))
    }
  }
  return { left, changed: [...changed].filter((k) => !left.has(k)), fresh: [...fresh] }
}
