// 每个任务一本流水账：一行一条 JSON，只往后追加。后台随时被杀，重开后从头念一遍就知道传到哪了。
import fs from 'node:fs'
import path from 'node:path'
import { describeError, type Log } from '../log.ts'
import type { Task, TaskFile } from './types.ts'

export type Entry =
  | { e: 'task'; v: 1; task: Task }
  | { e: 'set'; set: Partial<Task> }
  | { e: 'file'; i: number; set: Partial<TaskFile> }
  | { e: 'part'; i: number; n: number; etag: string }

export type Journal = {
  load(): Task[]
  create(task: Task): void
  /** 改内存里的任务，同时记账。sync：断电也不能丢的才用。 */
  write(task: Task, entry: Exclude<Entry, { e: 'task' }>, sync?: boolean): void
  remove(task: Task): void
  close(): void
}

function apply(task: Task, x: Entry): void {
  if (x.e === 'set') Object.assign(task, x.set)
  else if (x.e === 'file') Object.assign(task.files[x.i]!, x.set)
  else if (x.e === 'part') task.files[x.i]!.upload!.etags[x.n] = x.etag
}

export function openJournal(dir: string, log: Log): Journal {
  const open = new Map<string, number>()
  const fileOf = (id: string) => path.join(dir, `${id}.jsonl`)
  const line = (x: Entry) => JSON.stringify(x) + '\n'

  const create = (task: Task) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = `${fileOf(task.id)}.tmp`
    fs.writeFileSync(temp, line({ e: 'task', v: 1, task }), { mode: 0o600, flush: true })
    fs.renameSync(temp, fileOf(task.id))
  }
  const read = (file: string): Task => {
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    const first = JSON.parse(lines[0]!) as Entry
    if (first.e !== 'task' || first.v !== 1 || typeof first.task?.id !== 'string' || !Array.isArray(first.task.files)) throw new Error('开头不认识')
    const { task } = first
    for (const [n, text] of lines.entries()) {
      if (n === 0 || text === '') continue
      try {
        apply(task, JSON.parse(text) as Entry)
      } catch (e) {
        // 最后一行写到一半就被杀是正常的，丢掉它只会多传一小段。
        log.warn('journal.line_dropped', { file: path.basename(file), line: n + 1, of: lines.length, error: describeError(e) })
        break
      }
    }
    return task
  }

  return {
    load() {
      let names: string[]
      try {
        names = fs.readdirSync(dir)
      } catch (e) {
        if ((e as { code?: string }).code !== 'ENOENT') log.error('journal.unreadable', { dir, error: describeError(e) })
        return []
      }
      const tasks: Task[] = []
      for (const name of names) {
        const file = path.join(dir, name)
        if (name.endsWith('.tmp')) fs.rmSync(file, { force: true })
        if (!name.endsWith('.jsonl')) continue
        try {
          const task = read(file)
          create(task) // 顺手把流水合成一行
          tasks.push(task)
        } catch (e) {
          log.error('journal.broken', { file: name, kept: `${name}.broken`, error: describeError(e) })
          try { fs.renameSync(file, `${file}.broken`) } catch (x) { log.warn('journal.keep_failed', { error: describeError(x) }) }
        }
      }
      return tasks.sort((a, b) => a.at - b.at)
    },
    create,
    write(task, entry, sync = false) {
      apply(task, entry)
      let fd = open.get(task.id)
      if (fd === undefined) open.set(task.id, fd = fs.openSync(fileOf(task.id), 'a', 0o600))
      fs.writeSync(fd, line(entry))
      if (sync) fs.fdatasyncSync(fd)
    },
    remove(task) {
      const fd = open.get(task.id)
      if (fd !== undefined) fs.closeSync(fd)
      open.delete(task.id)
      fs.rmSync(fileOf(task.id), { force: true })
    },
    close() {
      for (const fd of open.values()) fs.closeSync(fd)
      open.clear()
    }
  }
}
