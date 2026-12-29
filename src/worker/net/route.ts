// 每个地址走不走代理：解析出来是内网就直连，其他用系统里设的固定代理，没设就直连。
import net from 'node:net'
import { errorCode } from '../log.ts'

export type ProxySettings = {
  http?: string
  https?: string
  bypass: string[]
  /** 从哪里读到的，写进日志。 */
  from: string
  /** 有设置但没采用时说明原因。 */
  note?: string
}
export type Route = { proxy: URL | null; why: string }
export type Router = { route(url: URL): Promise<Route>; reset(): void }

const intranet = new net.BlockList()
for (const [ip, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]] as const)
  intranet.addSubnet(ip, bits, 'ipv4')
intranet.addAddress('::1', 'ipv6')
intranet.addSubnet('fc00::', 7, 'ipv6')
intranet.addSubnet('fe80::', 10, 'ipv6')

export function isIntranet(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1]
  const addr = mapped ?? ip
  const family = net.isIP(addr)
  return family !== 0 && intranet.check(addr, family === 4 ? 'ipv4' : 'ipv6')
}

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '')

/** `a.test` 和 `.a.test` 都包括子域名（和 curl 一致）；`*` 可以放在任何位置。 */
function bypassed(host: string, list: string[]): boolean {
  return list.some((raw) => {
    const rule = raw.trim().toLowerCase().replace(/:\d+$/, '')
    if (!rule) return false
    if (rule === '<local>') return !host.includes('.')
    if (rule === '*') return true
    if (rule.includes('*')) {
      return new RegExp('^' + rule.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(host)
    }
    const bare = rule.replace(/^\./, '')
    return host === bare || host.endsWith('.' + bare)
  })
}

const ROUTE_TTL = 60_000

export function createRouter(deps: { lookup: (host: string) => Promise<string[]>; proxy: () => Promise<ProxySettings> }): Router {
  const cache = new Map<string, { at: number; route: Route }>()
  const decide = async (url: URL): Promise<Route> => {
    const settings = await deps.proxy()
    const address = url.protocol === 'https:' ? settings.https : settings.http
    if (!address) return { proxy: null, why: `没有代理（${settings.from}）` }
    const host = hostOf(url).toLowerCase()
    if (host === 'localhost' || bypassed(host, settings.bypass)) return { proxy: null, why: '在例外名单里' }
    let ips = [host]
    if (net.isIP(host) === 0) {
      try {
        ips = await deps.lookup(host)
      } catch (e) {
        return { proxy: new URL(address), why: `本机解析失败 ${errorCode(e) ?? ''}，交给代理（${settings.from}）` }
      }
    }
    const inside = ips.find(isIntranet)
    return inside ? { proxy: null, why: `内网 ${inside}` } : { proxy: new URL(address), why: `外网，用代理（${settings.from}）` }
  }
  return {
    async route(url) {
      const hit = cache.get(url.origin)
      if (hit && Date.now() - hit.at < ROUTE_TTL) return hit.route
      const route = await decide(url)
      cache.set(url.origin, { at: Date.now(), route })
      return route
    },
    reset: () => cache.clear()
  }
}

// ---------- 读系统设置 ----------

type Run = (cmd: string, args: string[]) => Promise<string>

/** 只支持 http 代理；写成别的协议时返回原因。 */
function httpProxy(raw: string | undefined): { url?: string; note?: string } {
  if (!raw?.trim()) return {}
  const text = raw.trim().includes('://') ? raw.trim() : `http://${raw.trim()}`
  if (!URL.canParse(text)) return { note: '代理地址写法不对，没有采用' }
  const u = new URL(text)
  if (u.protocol !== 'http:') return { note: `不支持 ${u.protocol.replace(':', '')} 代理，没有采用` }
  return { url: text.replace(/\/$/, '') }
}

function build(from: string, httpRaw: string | undefined, httpsRaw: string | undefined, bypass: string[], extra?: string): ProxySettings {
  const a = httpProxy(httpRaw)
  const b = httpProxy(httpsRaw)
  const note = extra ?? a.note ?? b.note
  return { http: a.url, https: b.url, bypass, from, ...(note ? { note } : {}) }
}

const PAC_NOTE = '系统用的是自动配置脚本（PAC），第一版不支持，改为直连'

export function parseWindowsProxy(text: string): ProxySettings {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, 'mi').exec(text)?.[1]
  const from = 'Windows 设置'
  const pac = value('AutoConfigURL') ? PAC_NOTE : undefined
  if (Number(value('ProxyEnable') ?? 0) !== 1) return { bypass: [], from, ...(pac ? { note: pac } : {}) }
  const server = value('ProxyServer') ?? ''
  const bypass = (value('ProxyOverride') ?? '').split(';').filter(Boolean)
  if (!server.includes('=')) return build(from, server, server, bypass)
  const each = new Map(server.split(';').map((p) => [p.split('=')[0]?.trim().toLowerCase() ?? '', p.split('=').slice(1).join('=')]))
  const socks = each.has('socks') && !each.has('http') && !each.has('https') ? '不支持 socks 代理，没有采用' : undefined
  return build(from, each.get('http'), each.get('https'), bypass, socks)
}

function parseMac(text: string): ProxySettings {
  const value = (name: string) => new RegExp(`^\\s*${name} : (.*)$`, 'm').exec(text)?.[1]?.trim()
  const one = (p: string) => (value(`${p}Enable`) === '1' ? `${value(`${p}Proxy`)}:${value(`${p}Port`)}` : undefined)
  const list = /ExceptionsList : <array> \{([^}]*)\}/.exec(text)?.[1] ?? ''
  const pac = value('ProxyAutoConfigEnable') === '1' ? PAC_NOTE : undefined
  return build('macOS 设置', one('HTTP'), one('HTTPS'), [...list.matchAll(/\d+ : (.+)/g)].map((m) => m[1]!.trim()), pac)
}

async function readGnome(run: Run): Promise<ProxySettings> {
  const get = async (schema: string, key: string) => (await run('gsettings', ['get', schema, key])).trim().replace(/^'|'$/g, '')
  const base = 'org.gnome.system.proxy'
  const from = '桌面设置'
  const mode = await get(base, 'mode')
  if (mode !== 'manual') return { bypass: [], from, ...(mode === 'auto' ? { note: PAC_NOTE } : {}) }
  const one = async (p: string) => {
    const host = await get(`${base}.${p}`, 'host')
    return host ? `${host}:${await get(`${base}.${p}`, 'port')}` : undefined
  }
  const [h, s, ignore] = await Promise.all([one('http'), one('https'), get(base, 'ignore-hosts')])
  return build(from, h, s, [...ignore.matchAll(/'([^']*)'/g)].map((m) => m[1]!))
}

export async function readSystemProxy(deps: { platform: string; env: Record<string, string | undefined>; run: Run }): Promise<ProxySettings> {
  const { platform, env, run } = deps
  const pick = (name: string) => env[name.toLowerCase()] || env[name.toUpperCase()]
  const all = pick('all_proxy')
  let envNote: string | undefined
  if (pick('http_proxy') || pick('https_proxy') || all) {
    const found = build('环境变量', pick('http_proxy') || all, pick('https_proxy') || all, (pick('no_proxy') ?? '').split(',').map((s) => s.trim()).filter(Boolean))
    if (found.http || found.https) return found
    envNote = found.note
  }
  const system = async (): Promise<ProxySettings> => {
    if (platform === 'win32') return parseWindowsProxy(await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']))
    if (platform === 'darwin') return parseMac(await run('scutil', ['--proxy']))
    return readGnome(run)
  }
  try {
    const s = await system()
    return envNote && !s.http && !s.https ? { ...s, note: envNote } : s
  } catch (e) {
    return { bypass: [], from: '系统设置', note: `读不到系统代理设置（${errorCode(e) ?? String(e)}），改为直连` }
  }
}
