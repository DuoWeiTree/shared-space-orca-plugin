import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRouter, isIntranet, parseWindowsProxy, readSystemProxy, type ProxySettings } from '../src/worker/net/route.ts'

const proxy = (over: Partial<ProxySettings> = {}): ProxySettings => ({
  http: 'http://127.0.0.1:7000', https: 'http://127.0.0.1:7001', bypass: [], from: 'test', ...over
})
const router = (addresses: string[] | Error, p: ProxySettings) =>
  createRouter({
    lookup: async () => { if (addresses instanceof Error) throw addresses; return addresses },
    proxy: async () => p
  })

test('内网网段的边界', () => {
  for (const ip of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '100.127.255.255', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1'])
    assert.equal(isIntranet(ip), true, ip)
  for (const ip of ['9.255.255.255', '11.0.0.1', '172.15.255.255', '172.32.0.1', '192.167.1.1', '192.169.0.1', '100.63.255.255', '100.128.0.1', '198.18.0.1', '203.0.113.5', '2001:db8::1', '::ffff:203.0.113.5'])
    assert.equal(isIntranet(ip), false, ip)
})

test('域名解析到内网就不走代理；公网走代理', async () => {
  assert.equal((await router(['192.168.8.8'], proxy()).route(new URL('http://files.example.test'))).proxy, null)
  assert.equal((await router(['203.0.113.5'], proxy()).route(new URL('http://files.example.test'))).proxy?.port, '7000')
  assert.equal((await router(['203.0.113.5'], proxy()).route(new URL('https://files.example.test'))).proxy?.port, '7001')
})

test('直接写 IP 的地址不用解析', async () => {
  const r = router(new Error('不该解析'), proxy())
  assert.equal((await r.route(new URL('http://192.168.1.9:9000'))).proxy, null)
  assert.equal((await r.route(new URL('http://[fd00::1]:9000'))).proxy, null)
})

test('没设代理就直连，也不去解析', async () => {
  const r = await router(new Error('不该解析'), proxy({ http: undefined, https: undefined })).route(new URL('https://a.test'))
  assert.equal(r.proxy, null)
})

test('本机解析不了但有代理时，交给代理去解析', async () => {
  const r = await router(Object.assign(new Error('x'), { code: 'ENOTFOUND' }), proxy()).route(new URL('https://a.test'))
  assert.equal(r.proxy?.port, '7001')
  assert.match(r.why, /ENOTFOUND/)
})

test('例外名单', async () => {
  const r = router(['203.0.113.5'], proxy({ bypass: ['.example.test', '*.corp.test', 'exact.test', '203.0.113.*'] }))
  for (const host of ['a.example.test', 'example.test', 'x.corp.test', 'exact.test', 'x.exact.test', '203.0.113.9'])
    assert.equal((await r.route(new URL(`https://${host}`))).proxy, null, host)
  for (const host of ['notexample.test', 'notexact.test', 'other.test'])
    assert.notEqual((await r.route(new URL(`https://${host}`))).proxy, null, host)
})

test('环境变量优先，大小写都认', async () => {
  const run = async () => { throw new Error('不该执行命令') }
  const p = await readSystemProxy({ platform: 'linux', env: { HTTPS_PROXY: 'http://p.test:1', http_proxy: 'p.test:2', NO_PROXY: 'a.test, .b.test' }, run })
  assert.equal(p.https, 'http://p.test:1')
  assert.equal(p.http, 'http://p.test:2')
  assert.deepEqual(p.bypass, ['a.test', '.b.test'])
})

test('只有 socks 代理时不采用，并说明', async () => {
  const p = await readSystemProxy({ platform: 'linux', env: { ALL_PROXY: 'socks5://p.test:1' }, run: async () => "'none'" })
  assert.equal(p.https, undefined)
  assert.match(p.note ?? '', /socks/i)
})

test('Windows：一个地址、分协议、没启用、自动脚本', () => {
  const reg = (enable: number, server: string, extra = '') =>
    `    ProxyEnable    REG_DWORD    0x${enable}\r\n    ProxyServer    REG_SZ    ${server}\r\n${extra}`
  assert.equal(parseWindowsProxy(reg(1, 'p.test:8080')).https, 'http://p.test:8080')
  const split = parseWindowsProxy(reg(1, 'http=a.test:1;https=b.test:2', '    ProxyOverride    REG_SZ    *.corp.test;<local>\r\n'))
  assert.deepEqual([split.http, split.https, split.bypass], ['http://a.test:1', 'http://b.test:2', ['*.corp.test', '<local>']])
  assert.equal(parseWindowsProxy(reg(0, 'p.test:8080')).https, undefined)
  assert.match(parseWindowsProxy(reg(0, '', '    AutoConfigURL    REG_SZ    http://x.test/p.pac\r\n')).note ?? '', /PAC/)
})

test('GNOME 手动代理', async () => {
  const values: Record<string, string> = {
    'org.gnome.system.proxy mode': "'manual'", 'org.gnome.system.proxy ignore-hosts': "['localhost', '10.0.0.0/8']",
    'org.gnome.system.proxy.http host': "'p.test'", 'org.gnome.system.proxy.http port': '81',
    'org.gnome.system.proxy.https host': "''", 'org.gnome.system.proxy.https port': '0'
  }
  const p = await readSystemProxy({ platform: 'linux', env: {}, run: async (_c, a) => values[a.slice(1).join(' ')] ?? '' })
  assert.deepEqual([p.http, p.https, p.bypass], ['http://p.test:81', undefined, ['localhost', '10.0.0.0/8']])
})

test('macOS 手动代理', async () => {
  const out = '<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n  }\n  HTTPSEnable : 1\n  HTTPSPort : 82\n  HTTPSProxy : p.test\n  HTTPEnable : 0\n}'
  const p = await readSystemProxy({ platform: 'darwin', env: {}, run: async () => out })
  assert.deepEqual([p.http, p.https, p.bypass], [undefined, 'http://p.test:82', ['*.local', '169.254/16']])
})

test('读系统设置的命令坏了：直连，并留下原因', async () => {
  const p = await readSystemProxy({ platform: 'win32', env: {}, run: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }) } })
  assert.equal(p.https, undefined)
  assert.match(p.note ?? '', /ENOENT/)
})
