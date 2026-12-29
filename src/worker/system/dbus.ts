// 最小的 D-Bus 客户端：只够在 Linux 上叫出桌面自带的选择窗口。小端、只收发用得到的类型。
import net from 'node:net'

export type Variant = { sig: string; value: unknown }
export type Message = { type: number; serial: number; reply?: number; path?: string; iface?: string; member?: string; error?: string; sender?: string; body: unknown[] }

const ALIGN: Record<string, number> = { y: 1, b: 4, i: 4, u: 4, n: 2, q: 2, x: 8, t: 8, d: 8, s: 4, o: 4, g: 1, a: 4, v: 1, '(': 8, '{': 8, h: 4 }
const MAX_MESSAGE = 16 * 1024 * 1024

/** 类型串里从 at 开始的一个完整类型。 */
function oneType(sig: string, at: number): string {
  if (sig[at] === 'a') return 'a' + oneType(sig, at + 1)
  if (sig[at] !== '(' && sig[at] !== '{') return sig[at]!
  let end = at + 1
  while (sig[end] !== ')' && sig[end] !== '}') end += oneType(sig, end).length
  return sig.slice(at, end + 1)
}
function typesOf(sig: string): string[] {
  const out: string[] = []
  for (let at = 0; at < sig.length; at += out.at(-1)!.length) out.push(oneType(sig, at))
  return out
}

class Writer {
  bytes: number[] = []
  pad(n: number) { while (this.bytes.length % n) this.bytes.push(0) }
  u32(v: number) { this.pad(4); this.bytes.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255) }
  put(sig: string, v: unknown): void {
    switch (sig[0]) {
      case 'y': this.bytes.push(v as number); return
      case 'b': return this.u32(v ? 1 : 0)
      case 'u': case 'i': return this.u32(v as number)
      case 's': case 'o': { const b = Buffer.from(v as string); this.u32(b.length); this.bytes.push(...b, 0); return }
      case 'g': { const b = Buffer.from(v as string); this.bytes.push(b.length, ...b, 0); return }
      case 'v': { const x = v as Variant; this.put('g', x.sig); this.put(x.sig, x.value); return }
      case 'a': {
        const inner = sig.slice(1)
        this.u32(0)
        const mark = this.bytes.length - 4
        this.pad(ALIGN[inner[0]!]!)
        const start = this.bytes.length
        for (const x of v as unknown[]) this.put(inner, x)
        const size = this.bytes.length - start
        for (let i = 0; i < 4; i++) this.bytes[mark + i] = (size >>> (8 * i)) & 255
        return
      }
      case '(': case '{': {
        this.pad(8)
        for (const [i, t] of typesOf(sig.slice(1, -1)).entries()) this.put(t, (v as unknown[])[i])
        return
      }
      default: throw new Error(`D-Bus 类型 ${sig} 不会写`)
    }
  }
}

class Reader {
  at = 0
  readonly b: Buffer
  constructor(b: Buffer) { this.b = b }
  pad(n: number) { this.at = Math.ceil(this.at / n) * n }
  u32() { this.pad(4); const v = this.b.readUInt32LE(this.at); this.at += 4; return v }
  text(n: number) { const s = this.b.toString('utf8', this.at, this.at + n); this.at += n + 1; return s }
  get(sig: string): unknown {
    switch (sig[0]) {
      case 'y': return this.b.readUInt8(this.at++)
      case 'b': return this.u32() !== 0
      case 'u': case 'h': return this.u32()
      case 'i': return this.u32() | 0
      case 'n': case 'q': { this.pad(2); const v = this.b.readUInt16LE(this.at); this.at += 2; return v }
      case 'x': case 't': case 'd': { this.pad(8); const v = sig[0] === 'd' ? this.b.readDoubleLE(this.at) : this.b.readBigInt64LE(this.at); this.at += 8; return v }
      case 's': case 'o': return this.text(this.u32())
      case 'g': return this.text(this.b.readUInt8(this.at++))
      case 'v': { const t = this.get('g') as string; return { sig: t, value: this.get(t) } satisfies Variant }
      case 'a': {
        const size = this.u32()
        this.pad(ALIGN[sig[1]!]!)
        const end = this.at + size
        const out: unknown[] = []
        while (this.at < end) out.push(this.get(sig.slice(1)))
        return out
      }
      case '(': case '{': this.pad(8); return typesOf(sig.slice(1, -1)).map((t) => this.get(t))
      default: throw new Error(`D-Bus 类型 ${sig} 不认识`)
    }
  }
}

function encode(serial: number, m: { path: string; iface: string; member: string; dest: string; sig: string; body: unknown[] }): Buffer {
  const body = new Writer()
  for (const [i, t] of typesOf(m.sig).entries()) body.put(t, m.body[i])
  const fields: [number, Variant][] = [[1, { sig: 'o', value: m.path }], [2, { sig: 's', value: m.iface }], [3, { sig: 's', value: m.member }], [6, { sig: 's', value: m.dest }]]
  if (m.sig) fields.push([8, { sig: 'g', value: m.sig }])
  const head = new Writer()
  head.bytes.push(0x6c, 1, 0, 1) // 小端、方法调用、无标记、协议第 1 版
  head.u32(body.bytes.length)
  head.u32(serial)
  head.put('a(yv)', fields)
  head.pad(8)
  return Buffer.from([...head.bytes, ...body.bytes])
}

/** 凑够一条就返回它和用掉的长度；没凑够返回 null。 */
function decode(b: Buffer): { message: Message; used: number } | null {
  if (b.length < 16) return null
  if (b[0] !== 0x6c) throw new Error('D-Bus 消息不是小端')
  const bodySize = b.readUInt32LE(4)
  const headEnd = Math.ceil((16 + b.readUInt32LE(12)) / 8) * 8
  if (headEnd + bodySize > MAX_MESSAGE) throw new Error('D-Bus 消息太长')
  if (b.length < headEnd + bodySize) return null
  const r = new Reader(b)
  r.at = 12
  const fields = new Map((r.get('a(yv)') as [number, Variant][]).map(([k, v]) => [k, v.value]))
  const inner = new Reader(b.subarray(headEnd, headEnd + bodySize))
  const body = typesOf((fields.get(8) as string) ?? '').map((t) => inner.get(t))
  const text = (k: number) => fields.get(k) as string | undefined
  return { used: headEnd + bodySize, message: { type: b[1]!, serial: b.readUInt32LE(8), reply: fields.get(5) as number | undefined, path: text(1), iface: text(2), member: text(3), error: text(4), sender: text(7), body } }
}

export type Bus = {
  name: string
  call(dest: string, path: string, iface: string, member: string, sig?: string, body?: unknown[], waitMs?: number): Promise<unknown[]>
  onSignal(listener: (m: Message) => void): void
  /** 连接断了就完成。 */
  closed: Promise<void>
  close(): void
}

const oops = (code: string, message: string, cause?: unknown) => Object.assign(new Error(message, { cause }), { code })

/** 地址形如 unix:path=/run/user/1000/bus,guid=…；可能有好几个，用分号隔开。 */
function socketPath(address: string): string {
  for (const one of address.split(';')) {
    const at = /^unix:(?:.*,)?(path|abstract)=([^,]+)/.exec(one)
    if (at) return (at[1] === 'abstract' ? '\0' : '') + at[2]!.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
  }
  throw oops('SS_NO_BUS', '不认识的 D-Bus 地址')
}

export async function connectBus(address: string, uid: number): Promise<Bus> {
  const socket = net.connect(socketPath(address))
  let buffer: Buffer = Buffer.alloc(0)
  let ready = false
  let serial = 0
  const waiting = new Map<number, { ok: (body: unknown[]) => void; no: (e: unknown) => void }>()
  const listeners: ((m: Message) => void)[] = []
  let reason: unknown = null
  let shut: () => void
  const closed = new Promise<void>((ok) => { shut = ok })
  const die = (e: unknown) => {
    reason ??= e ?? oops('SS_BUS_CLOSED', 'D-Bus 连接断了')
    for (const w of waiting.values()) w.no(reason)
    waiting.clear()
    socket.destroy()
    shut()
  }
  await new Promise<void>((ok, no) => {
    const timer = setTimeout(() => { const e = oops('SS_BUS_TIMEOUT', 'D-Bus 没有回应'); die(e); no(e) }, 5_000)
    socket.on('error', (e) => { clearTimeout(timer); die(e); no(e) })
    socket.on('close', () => { clearTimeout(timer); die(null); no(reason) })
    socket.on('connect', () => socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(uid)).toString('hex')}\r\n`))
    socket.on('data', (d: Buffer) => {
      buffer = Buffer.concat([buffer, d])
      try {
        if (!ready) {
          const end = buffer.indexOf('\r\n')
          if (end < 0) return
          if (!buffer.subarray(0, end).toString().startsWith('OK ')) throw oops('SS_BUS_AUTH', 'D-Bus 不让连')
          buffer = buffer.subarray(end + 2)
          ready = true
          clearTimeout(timer)
          socket.write('BEGIN\r\n')
          ok()
        }
        for (let got = decode(buffer); got; got = decode(buffer)) {
          buffer = buffer.subarray(got.used)
          const m = got.message
          if (m.type === 4) for (const l of listeners) l(m)
          const w = m.reply === undefined ? undefined : waiting.get(m.reply)
          if (!w || (m.type !== 2 && m.type !== 3)) continue
          waiting.delete(m.reply!)
          if (m.type === 2) w.ok(m.body)
          else w.no(oops(m.error ?? 'SS_BUS_ERROR', `D-Bus 报错 ${m.error}：${String(m.body[0] ?? '')}`))
        }
      } catch (e) {
        die(e)
        no(e)
      }
    })
  })
  const call: Bus['call'] = (dest, path, iface, member, sig = '', body = [], waitMs = 25_000) => new Promise((ok, no) => {
    if (reason) return no(reason)
    const id = ++serial
    const timer = setTimeout(() => { waiting.delete(id); no(oops('SS_BUS_TIMEOUT', `${member} 没有回应`)) }, waitMs)
    waiting.set(id, { ok: (b) => { clearTimeout(timer); ok(b) }, no: (e) => { clearTimeout(timer); no(e) } })
    socket.write(encode(id, { path, iface, member, dest, sig, body }))
  })
  try {
    const [name] = await call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'Hello')
    return { name: name as string, call, closed, onSignal: (l) => { listeners.push(l) }, close: () => die(null) }
  } catch (e) {
    die(e)
    throw e
  }
}
