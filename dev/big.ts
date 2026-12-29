// 要真写几个 GB 的测试放在哪：只用 SS_BIG_DIR 指定的文件夹，不往系统的临时文件夹里写。
import fs from 'node:fs'
import path from 'node:path'
import { onLeave } from './leave.ts'

/** 不能跑就返回原因。needGB 是最多会占用的空间，已经留了余量。 */
export function bigSkip(root: string | undefined, needGB: number): string | false {
  if (!root) return '没有给 SS_BIG_DIR（空间够的文件夹）'
  const s = fs.statfsSync(root)
  const left = (s.bavail * s.bsize) / 2 ** 30
  return left < needGB ? `${root} 空间不够：要 ${needGB} GB，只剩 ${left.toFixed(1)} GB` : false
}

/** 建一个文件夹，进程怎么退出都会删掉。 */
export function bigDir(root: string): string {
  const dir = fs.mkdtempSync(path.join(root, 'ss-big-'))
  onLeave(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  return dir
}
