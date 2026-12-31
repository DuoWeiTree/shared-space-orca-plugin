// 界面语言的设置，单独记在 language.json。面板打开时会报上 Orca 的语言，记住它，面板没开着时状态栏也说对话。
import fs from 'node:fs'
import path from 'node:path'
import { isLanguage, pickLang, setLang, type Language } from '../i18n/index.ts'
import { describeError, errorCode, type Log } from './log.ts'

/** 这台电脑自己的语言。Linux 上 Bun 不看环境变量，所以先看。 */
export function systemLocale(env: Record<string, string | undefined>, platform: string): string {
  const said = platform === 'win32' ? '' : env.LC_ALL || env.LC_MESSAGES || env.LANG
  return said || Intl.DateTimeFormat().resolvedOptions().locale
}

export function createLanguage(o: { dir: string; log: Log; system: () => string; onChange: () => void }) {
  const { log } = o
  const file = path.join(o.dir, 'language.json')
  let language: Language = 'auto'
  /** 上次面板报来的 Orca 语言。 */
  let locale: string | null = null

  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { language?: unknown; locale?: unknown } | null
    if (isLanguage(raw?.language)) language = raw.language
    if (typeof raw?.locale === 'string') locale = raw.locale
  } catch (e) {
    if (errorCode(e) !== 'ENOENT') log.warn('language.unreadable', { file, error: describeError(e) })
  }
  // 以前的版本只有中文。装过旧版、升级后还没开过面板的，先照旧用中文，不突然变成英文。
  const upgraded = locale === null && !fs.existsSync(file) && fs.existsSync(path.join(o.dir, 'config.json'))
  const first = upgraded ? 'zh-CN' : o.system()

  const apply = (why: string) => {
    const lang = pickLang(language, locale ?? first)
    setLang(lang)
    log.info('language.now', { why, language, locale, ...(locale === null ? { first, upgraded } : {}), lang })
  }
  apply('start')

  const save = (): boolean => {
    try {
      fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
      const temp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temp, JSON.stringify({ language, locale }, null, 2), { mode: 0o600 })
      fs.renameSync(temp, file)
      return true
    } catch (e) {
      log.error('language.not_saved', { file, language, error: describeError(e) })
      return false
    }
  }
  const change = (next: { language?: unknown; locale?: unknown }, why: string): boolean => {
    const to = isLanguage(next.language) ? next.language : language
    const at = typeof next.locale === 'string' && next.locale !== '' ? next.locale.slice(0, 40) : locale
    if (to === language && at === locale) return true
    language = to
    locale = at
    apply(why)
    const saved = save()
    o.onChange()
    return saved
  }
  return {
    get: () => language,
    /** 面板说 Orca 现在用什么语言。 */
    report: (now: unknown) => { change({ locale: now }, 'panel') },
    /** 人选的。没记下来就返回 false，这次照样生效。 */
    set: (next: unknown, now: unknown) => change({ language: next, locale: now }, 'chosen')
  }
}
