// 拿一个真实的测试桶（Amazon S3、Cloudflare R2 等），把插件用到的存储操作都走一遍。
//
//   node dev/cloud-check.ts
//
// 地址、桶、密钥只从环境变量读：
//   SS_CHECK_ENDPOINT    地址，如 https://s3.<区域>.amazonaws.com 或 https://<账号>.r2.cloudflarestorage.com
//   SS_CHECK_BUCKET      测试桶的名字
//   SS_CHECK_ACCESS_KEY  访问密钥
//   SS_CHECK_SECRET_KEY  私有密钥
//   SS_CHECK_REGION      区域，可以不填
//   SS_CHECK_FOLDER      可以不填。密钥只能用某个文件夹时，填那个文件夹
//
// 也可以把它们写在仓库外面的一个文件里：node --env-file=<文件> dev/cloud-check.ts
//
// 只在桶里自己新建的、名字随机的文件夹里动，结束时只删自己建的。
// 上传加下载约 80 MB。退出码：0 全部通过；1 有没通过的；2 没开始（设置缺了，或文件夹不是空的）。
import { createHash, randomBytes } from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { failText } from '../src/panel/copy.ts'
import { normalizeInput } from '../src/worker/config.ts'
import { toFail } from '../src/worker/connection.ts'
import { describeError, errorCode, type Log } from '../src/worker/log.ts'
import { createRouter, readSystemProxy } from '../src/worker/net/route.ts'
import { createS3, S3Error, type S3, type S3Request } from '../src/worker/s3/client.ts'
import { objects, type Objects } from '../src/worker/s3/objects.ts'
import { blocksOf, textOf } from '../src/worker/s3/xml.ts'
import { run as runCommand } from '../src/worker/system/run.ts'
import { downloadFile } from '../src/worker/transfer/download.ts'
import type { Step } from '../src/worker/transfer/step.ts'
import type { TaskFile } from '../src/worker/transfer/types.ts'
import { PART, uploadFile } from '../src/worker/transfer/upload.ts'

const env = (name: string) => (process.env[`SS_CHECK_${name}`] ?? '').trim()
const secrets = [env('SECRET_KEY'), env('ACCESS_KEY')].filter(Boolean)
/** 所有输出都从这里走：密钥原样或转义过，都抹掉。 */
const say = (line = '') => {
  let out = line
  for (const s of secrets) for (const form of new Set([s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1)])) out = out.replaceAll(form, '[已隐藏]')
  process.stdout.write(out + '\n')
}
const quit = (line: string): never => { say(line); process.exit(2) }

const missing = ['ENDPOINT', 'BUCKET', 'ACCESS_KEY', 'SECRET_KEY'].filter((n) => !env(n))
if (missing.length) quit(`没有开始：缺少环境变量 ${missing.map((n) => `SS_CHECK_${n}`).join('、')}`)
const input = normalizeInput({ name: '', endpoint: env('ENDPOINT'), bucket: env('BUCKET'), accessKey: env('ACCESS_KEY'), secretKey: env('SECRET_KEY'), region: env('REGION'), startFolder: env('FOLDER') })
if (!input.ok) throw quit(`没有开始：设置写法不对（${input.fail.kind}）`)
const { conn } = input

// ---------- 记录每次访问 ----------
type Row = { ev: string; data: Record<string, unknown> }
const rows: Row[] = []
let traffic = 0
const record = (ev: string, data: Record<string, unknown> = {}) => {
  rows.push({ ev, data })
  if (ev.startsWith('s3.') && ev !== 's3.recovered') traffic += Number(data.sent ?? 0) + Number(data.received ?? data.bytes ?? 0)
}
const log: Log = { info: record, warn: record, error: record, hide() {} }
const count = (ev: string, op?: string) => rows.filter((r) => r.ev === ev && (!op || r.data.op === op)).length

/** 从第几条记录起，有没有收尾被拒过。 */
const rejected = (from: number) => rows.slice(from).some((r) => r.ev === 'mpu.parts_rejected')

// ---------- 连接，走和插件一样的代码 ----------
const proxy = readSystemProxy({ platform: process.platform, env: process.env, run: async (cmd, args) => {
  const r = await runCommand(cmd, args, { timeoutMs: 5_000 })
  if (r.code !== 0) throw Object.assign(new Error(`${cmd} 退出码 ${r.code}`), { code: 'SS_PROXY_READ' })
  return r.stdout
} })
const lookup = async (host: string) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address)
const connect = (over: Partial<{ accessKey: string; secretKey: string; region: string; bucket: string }> = {}) =>
  createS3({ endpoint: conn.endpoint, bucket: conn.bucket, accessKey: conn.accessKey, secretKey: input.secretKey!, region: conn.region, router: createRouter({ lookup, proxy: () => proxy }), log, ...over })

const folder = `${conn.startFolder ? conn.startFolder + '/' : ''}orca-check-${randomBytes(8).toString('hex')}/`
/** 自己写过的名字，和自己开过头的分段上传。发请求前就记下，回答丢了也不会漏。 */
const mine = new Set<string>()
const begun = new Map<string, string>()

/** 还没有回答的请求。收拾之前要等它们都结束，不然会有晚到的文件。 */
const flying = new Set<Promise<unknown>>()

const raw = connect()
/** 改东西的请求都从这里过：不在自己文件夹里的，不发。 */
const s3: S3 = {
  ...raw,
  async call(op: string, q: S3Request) {
    const writes = q.method !== undefined && q.method !== 'GET' && q.method !== 'HEAD'
    if (writes && op !== 'delete.many') {
      if (!q.key || q.key.length <= folder.length || !q.key.startsWith(folder)) throw new Error('检查脚本想动自己文件夹外面的东西，已拦下')
      if (q.method !== 'DELETE') mine.add(q.key)
    }
    const going = raw.call(op, q)
    flying.add(going)
    const res = await going.finally(() => flying.delete(going))
    const id = op === 'mpu.begin' ? textOf(res.body.toString('utf8'), 'UploadId') : null
    if (id) begun.set(id, q.key!)
    return res
  }
}
const o: Objects = objects(s3, folder)

// ---------- 小工具 ----------
const stop = new AbortController()
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-cloud-check-'))
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }))
class Wrong extends Error {}
const must = (ok: unknown, why: string): void => { if (!ok) throw new Wrong(why) }
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const text = { mark: 'check', type: 'text/plain' }
const codeOf = (e: unknown) => (e instanceof S3Error ? `${e.kind}/${e.code}` : errorCode(e) ?? (e as Error).name)
/** 说好会失败的：返回是哪一类；没失败就是 ok。 */
const outcome = async (p: Promise<unknown>) => {
  try { await p; return 'ok' } catch (e) { if (e instanceof S3Error) return e.kind; throw e }
}
const read = async (key: string, from = 0, etag: string | null = null) => {
  const got: Buffer[] = []
  await o.get(key, { from, etag, onStart: () => {}, sink: (d) => { got.push(d) }, signal: stop.signal })
  return Buffer.concat(got)
}
const small = (key: string, body: string, onlyNew = true) => o.put(folder + key, Buffer.from(body), { ...text, onlyNew })
let files = 0
const step = (dir: 'up' | 'down', file: TaskFile, over: Partial<Step> = {}): Step => ({
  task: { id: `check${++files}`, at: 0, dir, kind: 'file', name: file.rel, conn: { ref: '', endpoint: '', bucket: '', accessKey: '', region: '' }, remote: '', label: '', sources: [], root: null, inbox: null, phase: 'ready', files: [file], links: 0, fail: null },
  i: 0, file, o, signal: stop.signal, log, platform: process.platform,
  save: (set) => { Object.assign(file, set) }, savePart: (n, e) => { file.upload!.etags[n] = e }, progress() {}, ...over
})
const upload = (key: string, body: Buffer): TaskFile => {
  const local = path.join(tmp, `up-${++files}`)
  fs.writeFileSync(local, body)
  const st = fs.statSync(local)
  return { rel: path.basename(key), key: folder + key, local, size: st.size, mtime: st.mtimeMs, state: 'todo', mode: 'new' }
}
/** 有的存储把前缀当成完整的名字，所以除了文件夹，自己写过的名字也逐个问。 */
const uploadsLeft = async () => {
  const found = new Map<string, string>()
  const ask = async (prefix: string) => {
    let at: Record<string, string> = {}
    for (;;) {
      const xml = (await raw.call('mpu.list', { query: { uploads: '', prefix, ...at }, good: (t) => /<ListMultipartUploadsResult[\s>]/.test(t) })).body.toString('utf8')
      for (const b of blocksOf(xml, 'Upload')) {
        const key = textOf(b, 'Key') ?? ''
        if (key.startsWith(folder)) found.set(textOf(b, 'UploadId') ?? '', key)
      }
      if (textOf(xml, 'IsTruncated') !== 'true') return
      at = { 'key-marker': textOf(xml, 'NextKeyMarker') ?? '', 'upload-id-marker': textOf(xml, 'NextUploadIdMarker') ?? '' }
    }
  }
  await ask(folder)
  for (const key of new Set(begun.values())) await ask(key)
  return found
}
const listAll = async () => { const names: string[] = []; for await (const p of o.walk(folder)) names.push(...p.map((f) => folder + f[0])); return names }

// ---------- 检查项 ----------
/** 前面那项没做成时，后面的自己备一份，不跟着失败。 */
const ready = new Set<string>()
const plainFile = async () => {
  if (ready.has('普通.txt')) return '普通.txt'
  if (!(await o.stat(folder + '普通-另备.txt'))) await small('普通-另备.txt', '第一份')
  return '普通-另备.txt'
}
/** 另备的一次写完，不走分段：分段正是可能出毛病的地方。 */
const bigFile = async () => {
  if (ready.has('大.bin')) return folder + '大.bin'
  const key = folder + '大-另备.bin'
  if (!(await o.stat(key))) await o.put(key, big, { ...text, onlyNew: true })
  return key
}
const PAGES = Array.from({ length: 25 }, (_, i) => `页/${String(i).padStart(2, '0')}.txt`)
const pageFiles = async () => {
  const have = new Set(await listAll())
  const lack = [...PAGES, '页/里层/a.txt'].filter((n) => !have.has(folder + n))
  await Promise.all([0, 1, 2, 3, 4].map(async (w) => { for (let i = w; i < lack.length; i += 5) await small(lack[i]!, 'a') }))
}
const BIG = 2 * PART + 2 * 1024 * 1024 + 7
const big = randomBytes(BIG)
const checks: [name: string, run: () => Promise<string | void>][] = [
  ['连接检查', async () => { await raw.listPage({ prefix: conn.startFolder ? conn.startFolder + '/' : '', max: 1, quick: true }); return raw.r2 ? '认出是 R2' : '' }],

  ['普通上传和下载', async () => {
    await uploadFile(step('up', upload('普通.txt', Buffer.from('第一份'))))
    must((await read(folder + '普通.txt')).toString() === '第一份', '下载的内容和上传的不一样')
    must((await o.mark(folder + '普通.txt'))?.length === 24, '自己加的记号没有存下来')
    const empty = upload('空文件', Buffer.alloc(0))
    await uploadFile(step('up', empty))
    must((await o.stat(empty.key))?.size === 0, '空文件没有存成')
    ready.add('普通.txt')
  }],

  ['翻页列表', async () => {
    const names = PAGES
    await pageFiles()
    const seen: string[] = []
    const dirs: string[] = []
    let [token, pages]: [string | undefined, number] = [undefined, 0]
    do {
      const p = await raw.listPage({ prefix: folder + '页/', max: 10, ...(token ? { token } : {}) })
      seen.push(...p.files.map((f) => '页/' + f[0]))
      dirs.push(...p.folders)
      token = p.next ?? undefined
      must(++pages < 20, '一直有下一页')
    } while (token)
    must(seen.join() === names.join(), `应有 ${names.length} 个文件，列出 ${seen.length} 个，或顺序不对`)
    must(dirs.join() === '里层', '文件夹没有单独列出来')
    must(pages >= 3, `应分成 3 页，实际 ${pages} 页`)
    return `${pages} 页`
  }],

  ['不存在才写入：已有的不盖掉', async () => {
    const plain = await plainFile()
    must((await outcome(small(plain, '第二份'))) === 'exists', '已有同名文件，还是写了')
    // 绕过插件自己的「先查一次」，直接问存储认不认这个请求头。
    const key = folder + plain
    const how = await outcome(s3.call('put', { method: 'PUT', key, body: Buffer.from('第三份'), headers: { 'if-none-match': '*' }, quiet: [412] }))
    must((await read(key)).toString() === '第一份', `存储不认「不存在才写入」，盖掉了原来的（${how}）`)
    must(how === 'exists', `存储的回答不对：${how}`)
  }],

  ['不存在才写入：三个同时写', async () => {
    const all = await Promise.all([1, 2, 3].map((n) => outcome(small('同时.txt', `第 ${n} 个`))))
    const won = all.indexOf('ok')
    must(all.filter((x) => x === 'ok').length === 1, `应该只有一个写成：${all.join('、')}`)
    must((await read(folder + '同时.txt')).toString() === `第 ${won + 1} 个`, '说写成的那个，内容不是它的')
    return all.join('、')
  }],

  ['分段上传：断开后接着传', async () => {
    const f = upload('大.bin', big)
    const cut = new AbortController()
    const s = step('up', f, { signal: AbortSignal.any([stop.signal, cut.signal]) })
    await uploadFile({ ...s, savePart: (n, e) => { s.savePart(n, e); cut.abort() } }).catch((e: unknown) => { if (!cut.signal.aborted || stop.signal.aborted) throw e })
    const have = f.upload?.etags.filter(Boolean).length ?? 0
    must(have > 0 && have < 3, `没能在中途断开，已传 ${have} 段`)
    const before = count('s3.ok', 'mpu.part')
    const from = rows.length
    await uploadFile({ ...s, signal: stop.signal })
    const sent = count('s3.ok', 'mpu.part') - before
    must(sent === 3 - have || rejected(from), `应该只补 ${3 - have} 段，实际传了 ${sent} 段`)
    must((await o.stat(f.key))?.size === BIG, '拼好的文件大小不对')
    ready.add('大.bin')
    return `断开前 ${have} 段，补了 ${sent} 段`
  }],

  ['分段上传：两个同时收尾', async () => {
    const key = folder + '同时收尾.txt'
    const one = async (body: string) => { const id = await o.begin(key, text); return { id, tag: await o.part(key, id, 1, Buffer.from(body), {}) } }
    const both = [await one('甲'), await one('乙')]
    const all = await Promise.all(both.map((u) => outcome(o.complete(key, u.id, [u.tag], { onlyNew: true }))))
    must(all.filter((x) => x === 'ok').length === 1, `应该只有一个写成：${all.join('、')}`)
    must((await read(key)).toString() === '甲乙'[all.indexOf('ok')], '说写成的那个，内容不是它的')
    // 没写成的那个，有的存储会留着，有的当成已取消；都要能干净地撤掉。
    for (const u of both) await o.abort(key, u.id)
    return all.join('、')
  }],

  ['下载：断开后接着下', async () => {
    const f: TaskFile = { rel: '大.bin', key: await bigFile(), local: path.join(tmp, 'down.bin'), size: BIG, mtime: 0, state: 'todo' }
    const cut = new AbortController()
    const s = step('down', f)
    await downloadFile({ ...s, signal: AbortSignal.any([stop.signal, cut.signal]), progress: (b) => { if (b > BIG / 3) cut.abort() } }).catch((e: unknown) => { if (!cut.signal.aborted || stop.signal.aborted) throw e })
    const from = f.got ?? 0
    must(from > 0 && from < BIG, `没能在中途断开，已收 ${from} 字节`)
    must(sha(fs.readFileSync(await downloadFile(s))) === sha(big), '接起来的内容和原来的不一样')
    must(count('download.resumed') === 1 && count('download.restart') === 0, '没有接着下，而是从头下了')
    must((await outcome(read(f.key, 5, '"0123456789abcdef0123456789abcdef"'))) === 'exists', '内容换过以后，存储仍然让接着下')
    return `从 ${Math.round(from / 1024 / 1024)} MB 处接上`
  }],

  ['特殊名字', async () => {
    const names = ['中文 😀.txt', 'a b+c&d=e%20#f?.txt', `引号'"(1)!*~.txt`, '<尖>&amp;.txt', '结尾有空格 ', '很/深/的/一层.txt', `长${'名'.repeat(80)}.txt`]
    for (const n of names) await small(`名/${n}`, n)
    const listed = (await listAll()).filter((k) => k.startsWith(folder + '名/')).map((k) => k.slice(folder.length + 2))
    for (const n of names) {
      must(listed.includes(n), `列表里找不到「${n}」`)
      must((await read(`${folder}名/${n}`)).toString() === n, `「${n}」的内容不对`)
      const { size, etag } = (await o.stat(`${folder}名/${n}`))!
      await o.copy(`${folder}名/${n}`, `${folder}名2/${n}`, { size, etag, mark: 'check' })
    }
    const failed = await o.remove(names.map((n) => `${folder}名/${n}`))
    must(failed.size === 0, `没删掉：${[...failed].map(([k, e]) => `${k.slice(folder.length)}（${e.code}）`).join('、')}`)
    const left = (await listAll()).map((k) => k.slice(folder.length))
    must(!left.some((k) => k.startsWith('名/')) && names.every((n) => left.includes(`名2/${n}`)), '删除动到了别的，或没删干净')
  }],

  ['同一个字的两种写法', async () => {
    // R2 把它们当成同一个名字，别家当成两个。哪一种都行，不能弄丢文件。
    const [two, one] = [folder + '写法/e\u0301.txt', folder + '写法/\u00e9.txt']
    await o.put(two, Buffer.from('原来的'), { ...text, onlyNew: true })
    const src = (await o.stat(two))!
    must(src, '刚写的文件查不到')
    const how = await outcome(o.copy(two, one, { ...src, mark: 'check' }))
    must((await read(two)).toString() === '原来的', '原来的那份变了')
    must(how === 'ok' || how === 'exists' || how === 'changed', `没见过的结果：${how}`)
    const n = (await listAll()).filter((k) => k.startsWith(folder + '写法/')).length
    must(n === (how === 'ok' ? 2 : 1), `结果是 ${how}，却有 ${n} 个文件`)
    return how === 'ok' ? '当成两个文件' : '当成同一个文件，改名会被拦下，不丢东西'
  }],

  ['复制', async () => {
    const from = folder + '复制/源.txt'
    await s3.call('put', { method: 'PUT', key: from, body: Buffer.from('源'), headers: { 'content-type': 'text/x-check', 'x-amz-meta-who': 'check' } })
    const src = (await o.stat(from))!
    const tag = await o.copy(from, folder + '复制/新.txt', { ...src, mark: 'check' })
    must(tag === (await o.stat(folder + '复制/新.txt'))?.etag, '复制返回的 ETag 和列表里的不一样')
    const { headers } = await s3.call('head', { method: 'HEAD', key: folder + '复制/新.txt' })
    must(headers['content-type'] === 'text/x-check' && headers['x-amz-meta-who'] === 'check', '文件类型等信息没有跟着过去')
    const other = folder + (await plainFile())
    must((await outcome(o.copy(other, folder + '复制/新.txt', { ...(await o.stat(other))!, mark: 'check' }))) === 'exists', '目标已有，还是盖掉了')
    must((await outcome(o.copy(from, folder + '复制/不该有.txt', { ...src, etag: '0123456789abcdef0123456789abcdef', mark: 'check' }))) === 'changed', '源文件换过，还是复制了')
    must((await o.stat(folder + '复制/不该有.txt')) === null, '不该有的文件出现了')
  }],

  ['复制：三个同时抢一个名字', async () => {
    const to = folder + '抢/目标.txt'
    const from = [1, 2, 3].map((n) => `${folder}抢/${n}.txt`)
    for (const [i, k] of from.entries()) await o.put(k, Buffer.from(String(i)), { ...text, mark: `check${i}`, onlyNew: true })
    const src = await Promise.all(from.map(async (k) => (await o.stat(k))!))
    const all = await Promise.all(from.map((k, i) => outcome(o.copy(k, to, { ...src[i]!, mark: 'check' }))))
    must(all.filter((x) => x === 'ok').length === 1, `应该只有一个复制成：${all.join('、')}`)
    must((await read(to)).toString() === String(all.indexOf('ok')), '说复制成的那个，内容不是它的')
    return all.join('、')
  }],

  ['分段复制', async () => {
    const from = await bigFile()
    const src = (await o.stat(from))!
    const start = rows.length
    const how = { ...src, mark: 'check', limit: 1, partSize: PART }
    await o.copy(from, folder + '大2.bin', how)
    must(count('s3.ok', 'mpu.copy') === 3 || rejected(start), '没有分成 3 段')
    const now = (await o.stat(folder + '大2.bin'))!
    must(now.size === BIG, '大小不对')
    // 分法一样，ETag 就一样；加密方式不同的桶不一样，那就整个取回来比。
    const same = now.etag === src.etag || sha(await read(folder + '大2.bin')) === sha(big)
    must(same, '内容不一样')
    must((await outcome(o.copy(from, folder + '大3.bin', { ...how, etag: '0123456789abcdef0123456789abcdef' }))) === 'changed', '源文件换过，还是复制了')
    must((await outcome(o.copy(from, folder + '大2.bin', { ...how, mark: 'other' }))) === 'exists', '目标已有，还是盖掉了')
  }],

  ['批量删除', async () => {
    await pageFiles()
    const names = PAGES.map((n) => folder + n)
    const before = count('s3.ok', 'delete.many')
    const failed = await o.remove([...names, folder + '页/本来就没有'])
    must(failed.size === 0, `没删掉 ${failed.size} 个：${[...failed.values()][0]?.code}`)
    const left = (await listAll()).filter((k) => k.startsWith(folder + '页/'))
    must(left.join() === folder + '页/里层/a.txt', '没删干净，或多删了')
    must(count('s3.ok', 'delete.many') > before, '存储不认批量删除，退回了一个一个删')
  }],

  ['错误的密钥和桶名', async () => {
    const hint = async (over: Parameters<typeof connect>[0]) => {
      const wrong = connect(over)
      try { await wrong.listPage({ prefix: folder, max: 1, quick: true }); return { kind: 'ok', said: '连上了' } } catch (e) {
        if (!(e instanceof S3Error)) throw e
        const bad = toFail(e)
        return { kind: bad.kind as string, said: `${failText(bad, '（测试桶）').title}（${e.code}）` }
      } finally { wrong.close() }
    }
    const flip = (s: string) => s.slice(0, -1) + (s.endsWith('a') ? 'b' : 'a')
    const got = {
      私有密钥错: await hint({ secretKey: flip(input.secretKey!) }),
      访问密钥错: await hint({ accessKey: flip(conn.accessKey) }),
      访问密钥没填全: await hint({ accessKey: conn.accessKey.slice(0, 4) }),
      桶名错: await hint({ bucket: `no-such-${randomBytes(8).toString('hex')}` })
    }
    const said = Object.entries(got).map(([k, v]) => `${k}：${v.said}`).join('；')
    for (const k of ['私有密钥错', '访问密钥错', '访问密钥没填全'] as const) must(got[k].kind === 'auth', `「${k}」给的提示不对。${said}`)
    must(got.桶名错.kind === 'bucket' || got.桶名错.kind === 'denied', `「桶名错」给的提示不对。${said}`) // 密钥只能用一个桶时，说的是没权限
    return said
  }],

  ['错误的区域', async () => {
    const wrong = connect({ region: conn.region === 'eu-west-3' ? 'eu-north-1' : 'eu-west-3' })
    try { await wrong.listPage({ prefix: folder, max: 1, quick: true }) } finally { wrong.close() }
    return count('s3.region') ? '自动换成对的，连上了' : '存储不在意区域，连上了'
  }]
]

// ---------- 收拾 ----------
const cleanUp = async (): Promise<string> => {
  while (flying.size) await Promise.allSettled([...flying])
  let [removed, failed, parts, left] = [0, new Map<string, S3Error>(), new Map<string, string>(), [] as string[]]
  // 掐断的请求，存储那边可能还会做完，所以没干净就等一下再来一轮。
  for (let round = 1; round <= 4; round++) {
    if (round > 1) await new Promise((r) => setTimeout(r, 1_500))
    for (const [id, key] of await uploadsLeft()) await o.abort(key, id)
    const there = (await listAll()).filter((k) => mine.has(k))
    failed = await o.remove(there)
    removed += there.length - failed.size
    if (stop.signal.aborted) await new Promise((r) => setTimeout(r, 1_000))
    ;[left, parts] = [await listAll(), await uploadsLeft()]
    if (left.every((k) => !mine.has(k)) && parts.size === 0) break
  }
  const strange = left.filter((k) => !mine.has(k))
  must(strange.length === 0, `文件夹里有 ${strange.length} 个不是这次建的，没有动`)
  must(failed.size === 0 && left.length === 0 && parts.size === 0, `没收拾干净：剩 ${left.length} 个文件、${parts.size} 个没传完的分段${failed.size ? `（${[...failed.values()][0]!.code}）` : ''}`)
  return `删了 ${removed} 个文件，再列一遍是空的，也没有没传完的分段`
}

/** 收尾时存储说分段对不上：原话、编号、两边各有哪些，都打出来。自己恢复了也要打，下次才查得出原因。 */
const showRejected = (from: number) => {
  for (const { data: d } of rows.slice(from).filter((r) => r.ev === 'mpu.parts_rejected')) {
    say(`          收尾被拒：${d.code} 状态 ${d.status ?? '无'}，请求编号 ${d.requestId ?? '无'}，原话「${d.message ?? '无'}」`)
    say(`            记下的（编号:大小:标记）  ${(d.recorded as string[]).join('  ') || '无'}`)
    say(`            存储里的                  ${d.stored ? (d.stored as string[]).join('  ') || '无' : `列不出来：${JSON.stringify(d.unlisted)}`}`)
    if (d.wrong) say(`            缺的或对不上的            ${(d.wrong as number[]).join('、') || '没有'}`)
  }
}

let bad = 0
const attempt = async (name: string, run: () => Promise<string | void>) => {
  const started = performance.now()
  const from = rows.length
  const took = () => `${Math.round(performance.now() - started)} 毫秒`.padStart(9)
  try {
    const note = await run()
    say(`通过    ${took()}  ${name}${note ? `：${note}` : ''}${rejected(from) ? '（收尾被拒过，自己恢复了）' : ''}`)
    showRejected(from)
    return true
  } catch (e) {
    if (codeOf(e) === 'SS_ABORTED') { say(`停下    ${took()}  ${name}`); return false }
    bad++
    say(`没通过  ${took()}  ${name}：${e instanceof Wrong ? e.message : codeOf(e)}`)
    if (!(e instanceof Wrong)) say(`          ${JSON.stringify(describeError(e))}`)
    for (const r of rows.slice(from).filter((r) => r.ev === 's3.failed' || r.ev === 's3.answer').slice(-4)) {
      const { op, host, status, code, ms, requestId, message } = r.data
      say(`          ${op} ${host} 状态 ${status ?? '无'} ${code} ${ms} 毫秒${requestId ? ` 请求编号 ${requestId}` : ''}${message ? ` 原话「${message}」` : ''}`)
    }
    showRejected(from)
    return false
  }
}

process.on('SIGINT', () => {
  if (stop.signal.aborted) { say(`没收拾完就停了，请到桶里看一下 ${folder}`); process.exit(130) }
  say('停下来，先把自己建的删掉。再按一次会立刻退出。')
  stop.abort()
})

const began = performance.now()
say(`地址 ${new URL(conn.endpoint).host}，桶 ${conn.bucket}，区域 ${conn.region || '没填'}`)
say(`只在这个文件夹里动：${folder}`)
let code = 1
try {
  const [connecting, ...rest] = checks
  if (!(await attempt(...connecting!))) quit('连不上，后面的没有做。')
  const started = await attempt('开始前是空的', async () => {
    must((await listAll()).length === 0, '文件夹不是空的')
    must((await uploadsLeft()).size === 0, '文件夹里有没传完的分段')
  })
  if (!started) quit('没有开始，桶里什么都没动。')
  for (const c of rest) { if (stop.signal.aborted) break; await attempt(...c) }
  if (!(await attempt('收拾干净', cleanUp))) say(`请到桶里看一下这个文件夹，里面都是检查脚本建的：${folder}`)
  const again = count('s3.recovered')
  say(`${bad ? `${bad} 项没通过` : stop.signal.aborted ? '中途停下，没有做完' : '全部通过'}。用了 ${Math.round((performance.now() - began) / 1000)} 秒，传输 ${Math.round(traffic / 1e6)} MB，重试后成功 ${again} 次。`)
  if (again) for (const r of rows.filter((r) => r.ev === 's3.failed')) say(`          重试过：${r.data.op} 状态 ${r.data.status ?? '无'} ${r.data.code} ${r.data.ms} 毫秒`)
  code = bad || stop.signal.aborted ? 1 : 0
} finally {
  raw.close()
}
process.exit(code)
