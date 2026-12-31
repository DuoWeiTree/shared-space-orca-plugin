// AI 用的命令，只有四个：ls、upload、download、status。覆盖、改名、移动、删除都不给。
import { failText } from '../../panel/copy.ts'
import { toFail } from '../connection.ts'
import { describeError, errorCode } from '../log.ts'
import { insidePath, storePath } from './paths.ts'
import type { Answer } from './server.ts'
import { createTransfers, notReady, type Deps } from './transfers.ts'

const PAGE = 1000
/** 最多列这么多页，免得一个文件夹把 AI 的上下文撑满。 */
const PAGES = 5
const USAGE = `用法：
  ls [文件夹]
  upload --to <共享空间的文件夹，最外层写 .> <本机完整路径>…
  download [--to <本机文件夹的完整路径>] <共享空间的文件或文件夹>
  status [编号]
改名、移动、删除、覆盖没有命令，请用户在面板里做`

/** 名字里有换行这类字符时写成 JSON，保证一行一项。 */
const plain = (name: string) => (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name) ? JSON.stringify(name).replace(/[\u007f\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) : name)

export function createCommands(d: Deps): (args: string[], signal: AbortSignal) => Promise<Answer> {
  const { connection, log } = d
  const transfers = createTransfers(d)

  const ls = async (args: string[]): Promise<Answer | null> => {
    if (args.length > 1 || args[0]?.startsWith('--')) return null
    const at = storePath(args[0] ?? '')
    if (at === null) return { is: 'failed', text: `共享空间里不能用这个路径：${args[0]}` }
    const active = connection.active()
    if (!active) return notReady(connection)
    let folder = at && `${at}/`
    try {
      const inside = await insidePath(args[0] ?? '', at, active)
      if (!inside.ok) return { is: 'failed', text: inside.why }
      folder = inside.path && `${inside.path}/`
      const lines: string[] = []
      let token: string | null = null
      let entries = 0
      for (let page = 0; page < PAGES && (page === 0 || token); page++) {
        const r = await active.s3.listPage({ prefix: active.base + folder, max: PAGE, quick: false, ...(token ? { token } : {}) })
        entries += r.folders.length + r.files.length
        for (const f of r.folders) lines.push(plain(f + '/'))
        for (const [name, size, mtime] of r.files) lines.push(`${plain(name)}\t${size}\t${new Date(mtime).toISOString().replace(/\.\d+Z$/, 'Z')}`)
        token = r.next
      }
      if (token) lines.push(`（内容太多，只列了前 ${entries} 项）`)
      return { is: 'done', text: lines.join('\n') }
    } catch (e) {
      log.error('agent.command_failed', { cmd: 'ls', folder, code: errorCode(e), error: describeError(e) })
      connection.report(e, active.rev)
      return { is: 'failed', text: `没列出来：${failText(toFail(e), active.conn.bucket).short}` }
    }
  }

  const all: Record<string, (args: string[], signal: AbortSignal) => Promise<Answer | null>> = { ls, upload: transfers.upload, download: transfers.download, status: transfers.status }
  return async ([cmd = '', ...args], signal) => {
    const started = Date.now()
    const answer = Object.hasOwn(all, cmd) ? await all[cmd]!(args, signal) : null
    // 每条命令都留一行：做了什么、多久、怎么样。
    log[answer?.is === 'done' || answer?.is === 'running' ? 'info' : 'warn']('agent.command', { cmd: cmd.slice(0, 40), args: args.slice(0, 20).map((a) => a.slice(0, 300)), is: answer?.is ?? 'usage', ms: Date.now() - started, ...(answer?.is === 'failed' ? { said: answer.text.slice(0, 300) } : {}) })
    return answer ?? { is: 'failed', text: USAGE }
  }
}
