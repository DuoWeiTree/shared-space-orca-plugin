// 界面语言。面板和后台是两个进程，各自用 setLang 定自己的；取字一律写 T.xxx，换了语言下一次取就是新的。
import { en } from './en.ts'
import { zh } from './zh.ts'

/** 真正显示的语言。 */
export type Lang = 'zh' | 'en'
/** 设置里选的。auto 是跟随 Orca。 */
export type Language = 'auto' | Lang

export let T: typeof zh = zh
export function setLang(lang: Lang): void { T = lang === 'en' ? en : zh }

export const isLanguage = (x: unknown): x is Language => x === 'auto' || x === 'zh' || x === 'en'
/** zh 开头的都用中文，其余都用英文。 */
export const langOf = (locale: string): Lang => (/^zh\b/i.test(locale.replaceAll('_', '-')) ? 'zh' : 'en')
export const pickLang = (language: Language, locale: string): Lang => (language === 'auto' ? langOf(locale) : language)

/** 设置里那一行，两种语言下都写成双语，看不懂当前语言的人也找得到。 */
export const LANGUAGE_ROW: { label: string; options: [Language, string][] } = {
  label: '语言 / Language', options: [['auto', '跟随 Orca / Follow Orca'], ['zh', '中文'], ['en', 'English']]
}
