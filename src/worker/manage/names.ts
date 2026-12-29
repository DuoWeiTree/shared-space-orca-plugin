// 新名字能不能用。面板也会先说，但以这里为准。
export type BadName = 'empty' | 'space' | 'slash' | 'dots' | 'control' | 'long'

/** 很多存储把每一段名字限制在 255 字节。 */
const MAX_NAME = 255
/** S3 整个路径的上限。 */
export const MAX_KEY = 1024

export function badNewName(name: string): BadName | null {
  if (name.trim() === '') return 'empty'
  if (name !== name.trim()) return 'space'
  if (/[/\\]/.test(name)) return 'slash'
  if (name === '.' || name === '..') return 'dots'
  if (/[\p{Cc}\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff\ufffe\uffff]/u.test(name)) return 'control'
  if (Buffer.byteLength(name) > MAX_NAME) return 'long'
  return null
}
