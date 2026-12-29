// 这一批任务：从开始有事做，到全部做完。先传完的也算进总数，百分比才不会往回跳。面板和状态栏共用。
import type { TransferView } from './protocol.ts'

export type Batch = { live: TransferView[]; all: TransferView[]; percent: number }

export const isLive = (t: TransferView) => t.status !== 'done' && t.status !== 'failed'

export function createBatch(): (tasks: TransferView[]) => Batch {
  const ids = new Set<string>()
  return (tasks) => {
    const live = tasks.filter(isLive)
    if (live.length === 0) ids.clear()
    for (const t of live) ids.add(t.id)
    const all = tasks.filter((t) => ids.has(t.id))
    const counted = all.filter((t) => t.status !== 'failed')
    const total = counted.reduce((n, t) => n + t.total, 0)
    const bytes = counted.reduce((n, t) => n + t.bytes, 0)
    return { live, all, percent: total > 0 ? Math.min(99, Math.floor((bytes / total) * 100)) : 0 }
  }
}
