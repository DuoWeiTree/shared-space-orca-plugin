// Orca 底部状态栏的小图标。有它在，Orca 会让后台一直运行。
import { createBatch } from '../batch.ts'
import { T } from '../i18n/index.ts'
import type { ConnState, ManageView, TransferState } from '../protocol.ts'

export type StatusItem = { id: 'status'; text: string; tone: 'neutral' | 'accent' | 'warning' | 'danger'; tooltip: string }

const item = (text: string, tone: StatusItem['tone'], tip: string): StatusItem => ({ id: 'status', text, tone, tooltip: T.status.tip(tip).slice(0, 256) })

function connItem(s: ConnState): StatusItem {
  const name = s.conn?.name ?? ''
  const t = T.status
  switch (s.phase) {
    case 'connected': return item('', 'neutral', t.connected(name))
    case 'reconnecting': return item(t.reconnecting, 'warning', t.reconnectingTip(name))
    case 'failed': return item(t.failed, 'danger', t.failedTip(name))
    case 'connecting': return item('', 'neutral', t.connecting)
    case 'setup': return item('', 'neutral', t.setup)
  }
}

export function createStatusItem(): (conn: ConnState, transfers: Pick<TransferState, 'tasks' | 'conflicts'>, manage?: ManageView | null) => StatusItem {
  const batch = createBatch()
  return (conn, { tasks, conflicts }, manage = null) => {
    const t = T.status
    // 等重新填写密钥的，连接状态已经说清楚了。
    const { live, percent } = batch(tasks.filter((t) => t.status !== 'need-key'))
    if (conn.phase !== 'failed' && live.length === 0 && manage) {
      const deleting = manage.kind === 'delete'
      if (manage.phase === 'running') return item((deleting ? t.deleting : t.renaming)(manage.percent), 'accent', deleting ? t.deletingTip : t.renamingTip)
      if (manage.phase === 'stopped') return item(t.choose, 'warning', deleting ? t.deleteStopped : t.renameStopped)
    }
    if (live.length === 0 || conn.phase === 'failed') return connItem(conn)
    if (live.every((x) => x.status === 'offline')) return item(t.reconnecting, 'warning', t.waiting(live.length))
    if (live.every((x) => x.status === 'ask')) return item(t.choose, 'warning', t.conflicts(conflicts))
    return item(t.moving(percent), 'accent', conflicts > 0 ? t.movingAskTip(live.length, conflicts) : t.movingTip(live.length))
  }
}
