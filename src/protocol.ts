// 面板和后台之间的约定，只在这里声明一次。
import type { Language } from './i18n/index.ts'

/** 共享空间的最外层，当目标文件夹的名字用。文件夹名里不会有斜杠；显示成什么字由看的那一边定。 */
export const ROOT = '/'

export type ConnInput = {
  endpoint: string
  bucket: string
  accessKey: string
  /** 空着表示沿用已保存的那把。 */
  secretKey: string
  region: string
  name: string
  startFolder: string
}

/** 保存下来的连接，可以给面板看；永远不含私有密钥。 */
export type SavedConn = Omit<ConnInput, 'secretKey'>

export type FailKind =
  | 'address' // 地址写法不对
  | 'dns' // 找不到这个地址
  | 'refused' // 地址在，但没有服务
  | 'timeout' // 等太久
  | 'network' // 连上后断开、没有网络等
  | 'proxy' // 代理本身有问题
  | 'tls' // 证书有问题
  | 'scheme' // http 和 https 写反
  | 'not-s3' // 能打开，但不是存储服务
  | 'auth' // 密钥不对
  | 'clock' // 本机时间不准
  | 'bucket' // 找不到存储桶
  | 'denied' // 没有权限
  | 'server' // 存储服务自己出错
  | 'no-secret' // 本机没有可用的私有密钥
  | 'local' // 本机存不下设置
  | 'unknown'

export type Fail = { kind: FailKind; code?: string }

export type Phase = 'setup' | 'connecting' | 'connected' | 'reconnecting' | 'failed'

/** 装着的插件版本，如 1.2.3；null 是后台没读到。 */
export type Version = string | null

/** taken：已有同名的，不是插件放的；not-empty：里面有别人放的东西；source：插件里缺文件；write、remove：写不进、删不掉。 */
export type SkillFail = { kind: 'taken' | 'not-empty' | 'source' | 'write' | 'remove'; code?: string }
export type SkillState = {
  /** 用户的选择；null 是还没选过，算没装。 */
  install: boolean | null
  /** 选择记在这个文件里。 */
  file: string
  saveFailed: boolean
  /** 会放进去或已经放进去的完整路径。 */
  places: { path: string; fail: SkillFail | null }[]
}

export type ConnState = {
  /** 每换一次连接加一；面板靠它丢掉旧连接晚到的回答。 */
  rev: number
  phase: Phase
  conn: SavedConn | null
  fail: Fail | null
  /** 第几次自动重连；0 表示没有在重连。 */
  attempt: number
  secretInMemoryOnly: boolean
}

/** 名字、字节数、修改时间（毫秒）。用数组是为了省消息体积。 */
export type FileEntry = [name: string, size: number, mtime: number]

export type ListPage = {
  rev: number
  path: string
  folders: string[]
  files: FileEntry[]
  next: string | null
  /** 断网时给的是上次取到的内容。 */
  stale: boolean
}

export type ListAnswer = { ok: true; page: ListPage } | { ok: false; rev: number; fail: Fail }

export type SortBy = 'name' | 'size' | 'time'
export type SortDir = 'asc' | 'desc'

/** 面板被关掉重开时要恢复的东西；只留在后台内存里，不含私有密钥。 */
export type UiState = {
  path: string
  sortBy: SortBy
  sortDir: SortDir
  filter: string
  draft: SavedConn | null
  /** 「密钥仅本次有效」的提示已经关掉。 */
  keyNoticeSeen: boolean
}

export type SaveAnswer =
  | { ok: true; state: ConnState; startFolderEmpty: boolean }
  | { ok: false; state: ConnState; fail: Fail; superseded: boolean }

/** 传输失败的原因：连接的各种失败，加上本机和文件自己的问题。 */
export type TransferFailKind =
  | FailKind
  | 'gone' // 存储里已经没有这个文件
  | 'source-gone' // 本机的原文件找不到了
  | 'source-busy' // 原文件正被别的程序占用
  | 'source-locked' // 没有权限读原文件
  | 'changing' // 原文件一直在变
  | 'no-space'
  | 'no-write' // 「下载」文件夹写不进去
  | 'too-long' // 名字太长
  | 'unread' // 面板没把内容交完
export type TransferFail = { kind: TransferFailKind; code?: string; /** no-space：还差多少字节。 */ short?: number }
export type TransferKind = 'file' | 'folder' | 'many'

export type TransferStatus =
  | 'reading' // 面板正在交内容，不能切走
  | 'checking' // 在清点、查重名
  | 'waiting' // 排队
  | 'running'
  | 'offline' // 连不上，等网络
  | 'need-key' // 等重新填写密钥
  | 'ask' // 只剩下要人决定的重名文件
  | 'done'
  | 'failed'

export type TransferView = {
  id: string
  dir: 'up' | 'down'
  kind: TransferKind
  name: string
  /** 存储里的位置（完整前缀），面板靠它判断要不要刷新列表。 */
  remote: string
  /** 上传：目标文件夹的名字，最外层是 ROOT。下载：存成的名字。 */
  target: string
  status: TransferStatus
  bytes: number
  total: number
  files: number
  filesDone: number
  filesFailed: number
  links: number
  fail: TransferFail | null
  /** 没成功的文件，最多 5 个。 */
  failed: { name: string; fail: TransferFail }[]
}

export type Conflict = {
  task: string
  file: number
  name: string
  /** 放进哪个文件夹，最外层是 ROOT。 */
  target: string
  old: { size: number; mtime: number }
  new: { size: number; mtime: number }
}

export type TransferState = {
  tasks: TransferView[]
  /** 正等人决定的重名文件：一共几个，先问哪个。 */
  conflicts: number
  conflict: Conflict | null
  /** 系统选择窗口开着。 */
  picking: boolean
}

/** 以 / 结尾的是空文件夹。 */
export type DropItem = { rel: string; size: number; mtime: number }

/** 改名和删除的事由。连接的各种失败，加上它们自己的。 */
export type ManageFailKind =
  | FailKind
  | 'exists' // 目标名字已经有了
  | 'gone' // 要动的东西已经不在
  | 'changed' // 正在被别人改
  | 'mismatch' // 复制过去的对不上
  | 'odd-name' // 名字特殊，碰了可能动到别的文件
  | 'bad-name' // 新名字不能用；code 说是哪一种
  | 'too-many'
  | 'in-transfer' // 有没传完的要用到它
  | 'in-manage' // 正在改名或删除
  | 'interrupted' // 后台被停过
  | 'not-ready'
export type ManageFail = { kind: ManageFailKind; code?: string; /** 卡在哪个文件。 */ name?: string; count?: number }
export type Named = { name: string; folder: boolean }
export type ManageResult = {
  done: number
  /** 该删没删掉的。 */
  left: number
  leftNames: { name: string; fail: ManageFail }[]
  /** 后来新放进去的、改过的，没有动。 */
  moved: number
  cancelled: boolean
  /** 改名撤回了。 */
  undone: boolean
}
export type ManageView = {
  id: string
  kind: 'delete' | 'rename'
  phase: 'counting' | 'confirm' | 'running' | 'stopped' | 'ended'
  step: 'count' | 'delete' | 'copy' | 'sweep' | 'undo'
  rev: number
  /** 这些东西所在的文件夹，和面板用的路径一样。 */
  path: string
  /** 最多三个，够说清楚就行。 */
  items: Named[]
  count: number
  to: string | null
  files: number
  bytes: number
  done: number
  percent: number
  fail: ManageFail | null
  result: ManageResult | null
}
/** 做完了，或什么都没动就做不成：说一句就行的。 */
export type ManageNote = { kind: 'deleted' | 'renamed' | 'undone' | 'failed'; op: 'delete' | 'rename'; rev: number; path: string; items: Named[]; count: number; to: string | null; files: number; fail: ManageFail | null }
export type ManageAnswer = { ok: true } | { ok: false; fail: ManageFail }

declare module 'orca' {
  interface PluginRequests {
    /** 面板打开时顺便说一声 Orca 现在用什么语言，状态栏和选择窗口跟着用。 */
    'conn.get': { input: { locale: string }; output: { language: Language; languageSaved: boolean; version: Version; state: ConnState; ui: UiState; transfers: TransferState; manage: ManageView | null; skill: SkillState } }
    /** 换界面语言，马上生效。saved 是有没有记下来。 */
    'language.set': { input: { language: Language; locale: string }; output: { saved: boolean } }
    /** 装上或移除 AI 技能，马上生效。 */
    'skill.set': { input: { install: boolean }; output: SkillState }
    'conn.save': { input: ConnInput; output: SaveAnswer }
    'conn.retry': { output: ConnState }
    'conn.disconnect': { output: { state: ConnState; secretLeft: boolean } }
    'files.list': { input: { rev: number; path: string; token: string | null }; output: ListAnswer }
    /** 马上返回；窗口的结果从 transfer.changed 和 transfer.note 来。 */
    'transfer.pick': { input: { rev: number; path: string; folder: boolean; /** 上一个窗口还没关：关掉它，重新开一个。 */ again?: boolean }; output: null }
    'transfer.download': { input: { rev: number; path: string; items: { name: string; folder: boolean }[] }; output: null }
    'transfer.cancel': { input: { id: string | null }; output: null }
    'transfer.retry': { input: { id: string }; output: { ok: boolean } }
    /** 从清单里拿掉；不给 id 就是全部已完成的。 */
    'transfer.clear': { input: { id: string | null }; output: null }
    'transfer.resolve': { input: { task: string; file: number; action: 'replace' | 'both' | 'skip'; all: boolean }; output: null }
    'drop.begin': { input: { rev: number; path: string; name: string; kind: TransferKind; count: number; bytes: number }; output: { id: string } }
    'drop.items': { input: { id: string; items: DropItem[] }; output: null }
    'drop.chunk': { input: { id: string; seq: number; data: string }; output: null }
    'drop.end': { input: { id: string; crc: number }; output: null }
    'drop.abort': { input: { id: string }; output: null }
    'manage.mkdir': { input: { rev: number; path: string; name: string }; output: ManageAnswer }
    /** 回答只说能不能开始；做得怎样从 manage.changed 来。 */
    'manage.rename': { input: { rev: number; path: string; item: Named; to: string }; output: ManageAnswer }
    /** 开始数。数完等人确认。 */
    'manage.count': { input: { rev: number; path: string; items: Named[] }; output: ManageAnswer }
    'manage.act': { input: { id: string; act: 'confirm' | 'cancel' | 'resume' | 'undo' | 'dismiss' }; output: ManageAnswer }
    'ui.save': { input: UiState; output: null }
  }
  interface PluginPanelEvents {
    /** 带着版本：后台换了新版重新启动时，开着的面板也跟着变。 */
    'conn.changed': ConnState & { version: Version }
    'transfer.changed': TransferState
    'skill.changed': SkillState
    'language.changed': { language: Language; saved: boolean }
    'manage.changed': ManageView | null
    'manage.note': ManageNote
    /** 选择窗口打不开之类，说一句就行的事。cant-write：插件的数据文件夹写不了；no-path：点了确定但没有本机路径；not-started：选好了但没能开始传。 */
    'transfer.note': { kind: 'no-picker' | 'pick-failed' | 'cant-write' | 'no-path' | 'not-started' | 'picked' | 'in-manage'; count: number }
  }
}
