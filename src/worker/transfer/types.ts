// 传输任务在磁盘上的样子。
import type { TransferFail, TransferKind } from '../../protocol.ts'

/** 任务记着用的是哪条连接；密钥只记编号，不在这里。 */
export type TaskConn = { ref: string; endpoint: string; bucket: string; accessKey: string; region: string }

export type FileState =
  | 'todo'
  | 'ask' // 有同名的，等人选
  | 'done'
  | 'failed'
  | 'skipped' // 人选了跳过

export type TaskFile = {
  /** 相对任务的名字，用 / 分隔；以 / 结尾的是空文件夹。 */
  rel: string
  key: string
  /** 上传：原文件。下载：准备放的位置（空文件夹就是那个文件夹）。 */
  local: string
  size: number
  mtime: number
  state: FileState
  fail?: TransferFail | null
  /** 重名时人选的办法。new 是还没遇到重名。 */
  mode?: 'new' | 'replace' | 'both' | 'skip'
  /** both：已经挑好新名字了。 */
  named?: boolean
  /** 存储里已有的那个，给人看。 */
  old?: { size: number; mtime: number }
  mark?: string
  upload?: { id: string; partSize: number; etags: (string | null)[] } | null
  /** 下载：已经落盘的字节数，和它属于哪一份内容。 */
  got?: number
  etag?: string | null
  /** 下载：正要改成的名字。改名改到一半被停掉时，靠它认出已经改好的那个。 */
  landing?: string
}

export type Phase =
  | 'reading' // 面板还在把内容交过来
  | 'plan' // 还没清点
  | 'ready' // 可以传，或正在传
  | 'done'
  | 'failed'
  | 'cleanup' // 已取消，还有分段没删干净；不给人看

export type Task = {
  id: string
  at: number
  dir: 'up' | 'down'
  kind: TransferKind
  name: string
  conn: TaskConn
  /** 上传：放进哪个文件夹（完整前缀）。下载：要取的完整名字，文件夹以 / 结尾。 */
  remote: string
  /** 上传：目标文件夹给人看的名字。 */
  label: string
  /** 上传：选中的本机路径。 */
  sources: { path: string; rel: string }[]
  /** 下载文件夹：在「下载」里建的那个文件夹。 */
  root: string | null
  /** 下载：存进哪个文件夹。没有就是系统的「下载」。 */
  into?: string
  /** 有同名的就整个不开始，不问人。 */
  strict?: true
  /** 拖进来的内容暂存在哪，传完要删。 */
  inbox: string | null
  phase: Phase
  files: TaskFile[]
  /** 没传的链接和特殊文件有几个。 */
  links: number
  fail: TransferFail | null
}
