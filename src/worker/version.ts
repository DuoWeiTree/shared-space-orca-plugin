// 装在这台电脑上的是哪个版本：从插件自己的清单里读，别处不另写一份。
import fs from 'node:fs'
import path from 'node:path'
import { describeError, errorCode, type Log } from './log.ts'

const MANIFEST = path.resolve(import.meta.dirname, '../../orca-plugin.json')

/** 读不到就是 null，面板显示「v?」；不猜，也不拿旧的顶上。 */
export function readVersion(log: Log, file = MANIFEST): string | null {
  try {
    const { version } = JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown }
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+/.test(version)) throw Object.assign(new Error('清单里没有像样的版本号'), { code: 'SS_BAD_VERSION' })
    return version
  } catch (e) {
    log.error('version.unreadable', { file, code: errorCode(e) ?? null, error: describeError(e) })
    return null
  }
}
