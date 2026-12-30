// 桌面自带的选择窗口：私有的总线加一个假服务，不会在桌面上开窗口。
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Log } from '../src/worker/log.ts'
import { errorCode } from '../src/worker/log.ts'
import { pick } from '../src/worker/system/picker.ts'
import { pickWithPortal } from '../src/worker/system/portal.ts'

const log: Log = { info() {}, warn() {}, error() {}, hide() {} }
const has = (cmd: string, ...args: string[]) => spawnSync(cmd, args).status === 0
const skip = process.platform !== 'linux' || !has('dbus-daemon', '--version') || !has('python3', '-c', 'import gi') ? '没有 dbus-daemon 或 python3-gi' : false
const kids: ChildProcess[] = []
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bus-'))
after(() => { kids.forEach((k) => k.kill()); fs.rmSync(dir, { recursive: true, force: true }) })
// 不带服务目录：否则它会去启动系统里真的选择服务。
const config = path.join(dir, 'bus.conf')
fs.writeFileSync(config, `<busconfig><type>session</type><listen>unix:tmpdir=${dir}</listen><auth>EXTERNAL</auth><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`)
const lineFrom = (p: ChildProcess, start: string) => new Promise<string>((ok, no) => {
  let all = ''
  p.stdout!.on('data', (d) => { all += d; const hit = all.split('\n').slice(0, -1).find((l) => l.startsWith(start)); if (hit) ok(hit) })
  p.once('close', () => no(new Error(`没等到 ${start}`)))
})
async function desk(version?: number, code = 0, ...paths: string[]) {
  const bus = spawn('dbus-daemon', [`--config-file=${config}`, '--nofork', '--nopidfile', '--print-address'], { stdio: ['ignore', 'pipe', 'ignore'] })
  kids.push(bus)
  const env = { DBUS_SESSION_BUS_ADDRESS: await lineFrom(bus, 'unix:') }
  if (version === undefined) return { env, bus }
  const svc = spawn('python3', [fileURLToPath(new URL('./portal-fake.py', import.meta.url)), String(version), String(code), ...paths], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
  kids.push(svc)
  const call = lineFrom(svc, 'CALL')
  call.catch(() => {})
  await lineFrom(svc, 'READY')
  return { env, call, bus }
}

test('选文件、选文件夹：中文、空格、百分号的路径都对；取消是空', { skip }, async () => {
  const paths = ['/tmp/一个 文件%20.txt', '/home/x/a#b?.mp4', ...Array.from({ length: 300 }, (_, i) => `/tmp/很长的名字很长的名字/${i}`)]
  const d = await desk(4, 0, ...paths)
  assert.deepEqual(await pickWithPortal(false, d.env, log), paths)
  assert.match(await d.call!, /选择文件 .*'multiple', True/)
  const f = await desk(3, 0, '/tmp/夹')
  assert.deepEqual(await pickWithPortal(true, f.env, log), ['/tmp/夹'])
  assert.match(await f.call!, /选择文件夹 .*'directory', True/)
  const c = await desk(4, 1)
  assert.equal(await pickWithPortal(false, c.env, log), null)
  const broken = await desk(4, 2)
  await assert.rejects(pickWithPortal(false, broken.env, log), (e) => errorCode(e) === 'SS_PICKER_CLOSED')
})

test('没有服务、太旧、没有总线：换别的办法', { skip }, async () => {
  const seen: string[] = []
  const deps = (env: Record<string, string>) => ({ platform: 'linux', env, log, dir: '', run: async (cmd: string) => { seen.push(cmd); return { code: 0, stdout: '/z\n', stderr: '' } } })
  const [none, old] = await Promise.all([desk(), desk(2, 0, '/p')])
  assert.deepEqual(await pick(false, deps(none.env)), ['/z'])
  assert.deepEqual(await pick(true, deps(old.env)), ['/z'])
  assert.deepEqual(await pick(false, deps(old.env)), ['/p'], '旧版能选文件')
  assert.deepEqual(await pick(false, deps({ XDG_RUNTIME_DIR: path.join(dir, 'none') })), ['/z'])
  assert.deepEqual(await pick(false, deps({})), ['/z'])
  assert.deepEqual(seen, ['zenity', 'zenity', 'zenity', 'zenity'])
})
