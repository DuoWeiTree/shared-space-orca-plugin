// Linux 桌面自带的选择窗口（xdg-desktop-portal）。没有或太旧时抛 SS_NO_PORTAL，由调用方换别的办法。
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { T } from '../../i18n/index.ts'
import type { Log } from '../log.ts'
import { describeError } from '../log.ts'
import { connectBus, type Bus, type Variant } from './dbus.ts'

const DEST = 'org.freedesktop.portal.Desktop'
const PATH = '/org/freedesktop/portal/desktop'
const CHOOSER = 'org.freedesktop.portal.FileChooser'
const REQUEST = 'org.freedesktop.portal.Request'

const missing = (why: string, cause?: unknown) => Object.assign(new Error(`桌面自带的选择窗口用不了：${why}`, { cause }), { code: 'SS_NO_PORTAL' })

export async function pickWithPortal(folder: boolean, env: Record<string, string | undefined>, log: Log, signal?: AbortSignal): Promise<string[] | null> {
  const address = env.DBUS_SESSION_BUS_ADDRESS || (env.XDG_RUNTIME_DIR ? `unix:path=${env.XDG_RUNTIME_DIR}/bus` : '')
  if (!address) throw missing('没有会话总线')
  let bus: Bus
  try {
    bus = await connectBus(address, process.getuid!())
  } catch (e) {
    throw missing('连不上会话总线', e)
  }
  const stop = () => bus.close()
  signal?.addEventListener('abort', stop, { once: true })
  try {
    let version: number
    try {
      const [v] = await bus.call(DEST, PATH, 'org.freedesktop.DBus.Properties', 'Get', 'ss', [CHOOSER, 'version'])
      version = (v as Variant).value as number
    } catch (e) {
      throw missing('没有这个服务', e)
    }
    log.info('portal.found', { version, folder })
    if (folder && version < 3) throw missing(`第 ${version} 版还不能选文件夹`)

    const token = `ss_${randomBytes(8).toString('hex')}`
    // 新版会用这个事先约好的位置回话；先订阅再打开，免得回得太快漏掉。
    const handles = new Set([`${PATH}/request/${bus.name.slice(1).replaceAll('.', '_')}/${token}`])
    const answers = new Map<string, unknown[]>()
    let wake: () => void = () => {}
    bus.onSignal((m) => { if (m.iface === REQUEST && m.member === 'Response' && m.path) { answers.set(m.path, m.body); wake() } })
    await bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'AddMatch', 's', [`type='signal',sender='${DEST}',interface='${REQUEST}',member='Response'`])
    const options: [string, Variant][] = [
      ['handle_token', { sig: 's', value: token }], ['multiple', { sig: 'b', value: true }], ['modal', { sig: 'b', value: false }],
      ...(folder ? [['directory', { sig: 'b', value: true }] as [string, Variant]] : [])
    ]
    let handle: unknown
    try {
      [handle] = await bus.call(DEST, PATH, CHOOSER, 'OpenFile', 'ssa{sv}', ['', folder ? T.picker.folder : T.picker.files, options])
    } catch (e) {
      throw missing('打不开窗口', e)
    }
    handles.add(handle as string)
    let lost = false
    void bus.closed.then(() => { lost = true; wake() })
    for (;;) {
      const answer = [...handles].map((h) => answers.get(h)).find(Boolean)
      if (answer) {
        const [code, results] = answer as [number, [string, Variant][]]
        if (code === 1) return null
        if (code !== 0) throw Object.assign(new Error(`选择窗口意外关闭（${code}）`), { code: 'SS_PICKER_CLOSED' })
        const uris = (results.find(([k]) => k === 'uris')?.[1].value ?? []) as string[]
        return uris.flatMap((u) => {
          try { return [fileURLToPath(u)] } catch (e) { log.warn('portal.not_a_file', { error: describeError(e) }); return [] }
        })
      }
      if (lost) throw Object.assign(new Error('选择窗口的服务断开了'), { code: 'SS_PICKER_CLOSED' })
      await new Promise<void>((ok) => { wake = ok })
    }
  } finally {
    signal?.removeEventListener('abort', stop)
    bus.close()
  }
}
