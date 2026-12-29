// 同一份任务只能有一个后台在传。Orca 重新加载插件时，新旧两个后台可能同时活着一小会儿。
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describeError, type Log } from '../log.ts'

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM'
  }
}

/**
 * 拿到锁就调 onHeld。锁里记着进程号，主人定时碰一下文件。
 * 进程没了马上接管；进程号还在、但文件一直没人碰（多半是重启后号码被别人用了），等一阵再接管。
 */
export function holdLock(dir: string, o: { onHeld: () => void; log: Log; touchEvery?: number }): () => void {
  const every = o.touchEvery ?? 5_000
  const file = path.join(dir, 'lock')
  const mine = `${process.pid} ${randomBytes(6).toString('hex')}`
  let held = false
  let still = { mtime: 0, since: Date.now() }
  let timer: ReturnType<typeof setTimeout> | undefined

  const read = () => { try { return { text: fs.readFileSync(file, 'utf8'), mtime: fs.statSync(file).mtimeMs } } catch { return null } }
  const take = (): boolean => {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      try {
        fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 })
        return true
      } catch (e) {
        if ((e as { code?: string }).code !== 'EEXIST') throw e
      }
      const now = read()
      if (!now) return false
      if (now.mtime !== still.mtime) still = { mtime: now.mtime, since: Date.now() }
      const pid = Number(now.text.split(' ')[0])
      if (pid !== process.pid && alive(pid) && Date.now() - still.since < every * 3) return false
      // 同一个进程里的上一任一定会先放手，所以自己的进程号也按「等一阵」处理。
      if (pid === process.pid && Date.now() - still.since < every * 3) return false
      o.log.warn('lock.taken_over', { from: pid })
      const aside = `${file}.${process.pid}`
      fs.renameSync(file, aside)
      if (fs.readFileSync(aside, 'utf8') !== now.text) { // 别人抢先接管了，把它的锁放回去
        fs.renameSync(aside, file)
        return false
      }
      fs.rmSync(aside, { force: true })
      fs.writeFileSync(file, mine, { flag: 'wx', mode: 0o600 })
      return true
    } catch (e) {
      o.log.warn('lock.failed', { error: describeError(e) })
      return false
    }
  }
  const tick = () => {
    if (!held) {
      held = take()
      if (held) o.onHeld()
      else o.log.info('lock.waiting', { file })
    } else {
      try {
        const now = new Date()
        fs.utimesSync(file, now, now)
      } catch (e) {
        o.log.warn('lock.touch_failed', { error: describeError(e) })
      }
    }
    timer = setTimeout(tick, held ? every : Math.min(every, 1_000))
  }
  tick()
  return () => {
    clearTimeout(timer)
    if (held && read()?.text === mine) fs.rmSync(file, { force: true })
    held = false
  }
}
