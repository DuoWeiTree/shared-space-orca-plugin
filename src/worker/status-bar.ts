// Orca 底部状态栏的小图标。有它在，Orca 会让后台一直运行。
import { createBatch } from '../batch.ts'
import type { ConnState, ManageView, TransferState } from '../protocol.ts'

export type StatusItem = { id: 'status'; text: string; tone: 'neutral' | 'accent' | 'warning' | 'danger'; tooltip: string }

const item = (text: string, tone: StatusItem['tone'], tip: string): StatusItem => ({ id: 'status', text, tone, tooltip: `共享空间：${tip}`.slice(0, 256) })

function connItem(s: ConnState): StatusItem {
  const name = s.conn?.name ? `「${s.conn.name}」` : ''
  switch (s.phase) {
    case 'connected': return item('', 'neutral', `已连接${name}`)
    case 'reconnecting': return item('重连中', 'warning', `${name}连不上，正在自动重连`)
    case 'failed': return item('要处理', 'danger', `${name}连不上，打开面板看原因`)
    case 'connecting': return item('', 'neutral', '正在连接')
    case 'setup': return item('', 'neutral', '还没连接')
  }
}

export function createStatusItem(): (conn: ConnState, transfers: Pick<TransferState, 'tasks' | 'conflicts'>, manage?: ManageView | null) => StatusItem {
  const batch = createBatch()
  return (conn, { tasks, conflicts }, manage = null) => {
    // 等重新填写密钥的，连接状态已经说清楚了。
    const { live, percent } = batch(tasks.filter((t) => t.status !== 'need-key'))
    if (conn.phase !== 'failed' && live.length === 0 && manage) {
      const what = manage.kind === 'delete' ? '删除' : '改名'
      if (manage.phase === 'running') return item(`${what} ${manage.percent}%`, 'accent', `正在${what}`)
      if (manage.phase === 'stopped') return item('等你选', 'warning', `${what}停在半路，打开面板选怎么处理`)
    }
    if (live.length === 0 || conn.phase === 'failed') return connItem(conn)
    if (live.every((t) => t.status === 'offline')) return item('重连中', 'warning', `连不上，${live.length} 项等着接着传`)
    if (live.every((t) => t.status === 'ask')) return item('等你选', 'warning', `有 ${conflicts} 个同名文件，打开面板选怎么处理`)
    return item(`传输 ${percent}%`, 'accent', `正在传 ${live.length} 项${conflicts > 0 ? `，另有 ${conflicts} 个同名文件等你选` : ''}`)
  }
}
