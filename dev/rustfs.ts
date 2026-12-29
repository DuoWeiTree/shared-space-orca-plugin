// 测试用的临时 RustFS：随机端口、随机密钥、用完连数据一起删。不碰任何现有的存储。
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { onLeave } from './leave.ts'
import { signRequest } from '../src/worker/s3/sign.ts'

const run = promisify(execFile)
const IMAGE = 'rustfs/rustfs:1.0.6'

export type Admin = { endpoint: string; accessKey: string; secretKey: string }
export type Rustfs = Admin & { name: string; stop(): Promise<void> }

/** 没有 docker 或镜像时返回原因，测试据此跳过。 */
export async function rustfsMissing(): Promise<string | false> {
  try {
    await run('docker', ['image', 'inspect', IMAGE])
    return false
  } catch (e) {
    return `没有 docker 或镜像 ${IMAGE}：${(e as { code?: unknown }).code}`
  }
}

/** data：把数据放在这个目录里，给系统盘放不下的大文件测试用。 */
export async function startRustfs(data?: string): Promise<Rustfs> {
  const accessKey = 'test' + randomBytes(6).toString('hex')
  const secretKey = randomBytes(18).toString('hex')
  const name = 'shared-space-test-' + randomBytes(6).toString('hex') // 先定名字再起，起到一半被中断也找得到
  const left = onLeave(() => execFileSync('docker', ['rm', '-f', '-v', name], { stdio: ['ignore', 'ignore', 'inherit'] }))
  const stop = async () => { await run('docker', ['rm', '-f', '-v', name]); left() }
  await run('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::9000', '--label', 'shared-space-test', '-e', 'RUSTFS_ACCESS_KEY', '-e', 'RUSTFS_SECRET_KEY', ...(data ? ['-v', `${data}:/data`, '--user', `${process.getuid!()}:${process.getgid!()}`] : []), IMAGE], {
    env: { ...process.env, RUSTFS_ACCESS_KEY: accessKey, RUSTFS_SECRET_KEY: secretKey }
  })
  try {
    const port = (await run('docker', ['port', name, '9000/tcp'])).stdout.trim().split(':').pop()
    const admin = { endpoint: `http://127.0.0.1:${port}`, accessKey, secretKey }
    for (let i = 0; ; i++) {
      const status = await call(admin, 'GET', '/').then((r) => r.status, () => 0)
      if (status === 200) break
      if (i > 150) throw new Error(`RustFS 没起来，最后一次状态 ${status}`)
      await new Promise((r) => setTimeout(r, 200))
    }
    return { ...admin, name, stop }
  } catch (e) {
    await stop()
    throw e
  }
}

export const encodeKey = (key: string) => encodeURIComponent(key).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()).replaceAll('%2F', '/')

/** 测试准备数据用的签名请求；正式代码走 createS3。 */
export async function call(who: Admin, method: string, target: string, body = ''): Promise<Response> {
  const url = new URL(who.endpoint + target)
  const payloadHash = createHash('sha256').update(body).digest('hex')
  const headers = signRequest({ method, url, headers: {}, payloadHash, accessKey: who.accessKey, secretKey: who.secretKey, region: 'us-east-1', now: new Date() })
  return fetch(url, { method, headers, ...(body ? { body } : {}) })
}

export async function makeBucket(who: Admin, bucket: string): Promise<void> {
  const r = await call(who, 'PUT', `/${bucket}`)
  if (!r.ok) throw new Error(`建桶失败 ${r.status} ${await r.text()}`)
}

export async function putAll(who: Admin, bucket: string, files: Iterable<[key: string, body: string]>): Promise<void> {
  const queue = [...files]
  await Promise.all(Array.from({ length: 16 }, async () => {
    for (let f = queue.pop(); f; f = queue.pop()) {
      const r = await call(who, 'PUT', `/${bucket}/${encodeKey(f[0])}`, f[1])
      if (!r.ok) throw new Error(`写入 ${f[0]} 失败 ${r.status} ${await r.text()}`)
      await r.arrayBuffer()
    }
  }))
}

/** 建一把只能看某个前缀的密钥。 */
export async function limitedKey(who: Admin, bucket: string, prefix: string): Promise<Admin> {
  const accessKey = 'lim' + randomBytes(6).toString('hex')
  const secretKey = randomBytes(18).toString('hex')
  const admin = async (target: string, body: unknown) => {
    const r = await call(who, 'PUT', `/rustfs/admin/v3/${target}`, body ? JSON.stringify(body) : '')
    if (!r.ok) throw new Error(`${target.split('?')[0]} 失败 ${r.status} ${await r.text()}`)
  }
  await admin(`add-user?accessKey=${accessKey}`, { secretKey, status: 'enabled' })
  await admin(`add-canned-policy?name=${accessKey}`, {
    Version: '2012-10-17',
    Statement: [
      { Effect: 'Allow', Action: ['s3:ListBucket'], Resource: [`arn:aws:s3:::${bucket}`], Condition: { StringLike: { 's3:prefix': [`${prefix}*`] } } },
      { Effect: 'Allow', Action: ['s3:GetObject'], Resource: [`arn:aws:s3:::${bucket}/${prefix}*`] }
    ]
  })
  await admin(`set-user-or-group-policy?isGroup=false&policyName=${accessKey}&userOrGroup=${accessKey}`, null)
  return { endpoint: who.endpoint, accessKey, secretKey }
}

/** 放在存储前面的开关：off 之后已有的连接断掉、新的连不上，等同断网。 */
export async function cable(endpoint: string): Promise<{ endpoint: string; off(): Promise<void>; on(): Promise<void> }> {
  const { port } = new URL(endpoint)
  const live = new Set<net.Socket>()
  const make = () => net.createServer((a) => {
    const b = net.connect(Number(port), '127.0.0.1')
    for (const s of [a, b]) { live.add(s); s.on('error', () => {}); s.on('close', () => { live.delete(s); a.destroy(); b.destroy() }) }
    a.pipe(b).pipe(a)
  })
  let server = make()
  const listen = (at: number) => new Promise<void>((ok, no) => { server.once('error', no); server.listen(at, '127.0.0.1', () => ok()) })
  await listen(0)
  const at = (server.address() as AddressInfo).port
  return {
    endpoint: `http://127.0.0.1:${at}`,
    off: () => new Promise((ok) => { server.close(() => ok()); for (const s of live) s.destroy() }),
    on: () => { server = make(); return listen(at) }
  }
}

/** 某个文件还没拼起来的分段上传有几个。RustFS 只认完整的名字，不能按前缀列。 */
export async function uploadsLeft(who: Admin, bucket: string, key: string): Promise<number> {
  const r = await call(who, 'GET', `/${bucket}?prefix=${encodeURIComponent(key)}&uploads=`)
  if (!r.ok) throw new Error(`列分段上传失败 ${r.status} ${await r.text()}`)
  return (await r.text()).match(/<Upload>/g)?.length ?? 0
}

/** 放在存储前面的一道门：hook 返回状态码就由它回答，返回 null 就原样转给存储。after 在存储回答以后、交回去之前叫。 */
export async function gate(endpoint: string, hook: (q: http.IncomingMessage, body: Buffer) => Promise<[number, string] | null> | [number, string] | null, after?: (q: http.IncomingMessage) => Promise<void> | void): Promise<{ endpoint: string; close(): void }> {
  const { port } = new URL(endpoint)
  const server = http.createServer(async (q, r) => {
    const parts: Buffer[] = []
    try { for await (const d of q) parts.push(d as Buffer) } catch { return } // 对方传到一半断开了，没人等回答
    const body = Buffer.concat(parts)
    const said = await hook(q, body)
    if (said) return void r.writeHead(said[0]).end(said[1])
    const to = http.request({ host: '127.0.0.1', port, method: q.method, path: q.url, headers: q.headers }, async (a) => {
      await after?.(q)
      r.writeHead(a.statusCode!, a.headers)
      a.pipe(r)
    })
    to.on('error', () => r.destroy())
    to.end(body)
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()))
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close() } }
}
