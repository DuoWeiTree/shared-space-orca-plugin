// 每种失败怎么跟用户说。只说人话，不出现状态码和术语；错误码在日志里。
import type { Fail, FailKind, ManageFail, ManageFailKind, SkillFail, TransferFail, TransferFailKind } from '../protocol.ts'
import { count, formatSize } from './format.ts'
import type { IconName } from './icons.ts'

export type FailText = {
  /** 顶部小胶囊 */ badge: string
  title: string
  desc: string
  /** 填写设置时的一句话，不带句号 */ short: string
  tone: 'warn' | 'danger'
  icon: IconName
}

const w = (badge: string, title: string, desc: string, short: string): FailText => ({ badge, title, desc, short, tone: 'warn', icon: 'wifiOffLg' })
const d = (badge: string, title: string, desc: string, short: string, icon: IconName = 'alertLg'): FailText => ({ badge, title, desc, short, tone: 'danger', icon })

export function failText(fail: Fail, bucket: string): FailText {
  const table: Record<FailKind, FailText> = {
    address: d('地址不对', '地址写法不对', '地址要以 http:// 或 https:// 开头，后面只填到域名或端口。', '地址写法不对，要以 http:// 或 https:// 开头，只填到域名或端口'),
    dns: w('连不上', '找不到这个地址', '请检查地址有没有填错，或这台电脑有没有联网。', '找不到这个地址，请检查有没有填错、电脑有没有联网'),
    refused: w('连不上', '连不上这个地址', '这个地址上没有服务，请检查地址和端口有没有填错。', '这个地址上没有服务，请检查地址和端口'),
    timeout: w('连不上', '连不上这个地址', '等了很久没有回应。请检查地址有没有填错，或这台电脑的网络是否能访问该服务。', '等了很久没有回应，请检查地址，或看看网络是否能访问'),
    network: w('连不上', '连接中断了', '网络不稳定，或这台电脑现在没有联网。', '连接中断了，请检查网络后再试'),
    proxy: w('代理不通', '电脑上设的代理用不了', '请检查代理软件有没有打开，或在系统设置里关掉代理。', '电脑上设的代理用不了，请检查代理软件有没有打开'),
    tls: d('证书不对', '这个地址的安全证书有问题', '请核对地址，或联系管理存储的人。', '这个地址的安全证书有问题，请联系管理存储的人'),
    scheme: d('地址不对', '连接方式不对', '地址开头的 http 和 https 可能写反了，换一个再试。', '地址开头的 http 和 https 可能写反了'),
    'not-s3': d('地址不对', '这个地址不是存储服务', '地址能打开，但不是存放文件的服务。你填的可能是管理页面的地址，请核对端口。', '地址能打开，但不是存储服务，可能填成了管理页面的地址'),
    auth: d('密钥不对', '访问密钥或私有密钥不对', '存储拒绝了这组密钥，请核对后重新填写。', '访问密钥或私有密钥不对'),
    clock: d('时间不准', '这台电脑的时间不准', '存储会核对时间。请在系统设置里把时间校准，再重试。', '这台电脑的时间不准，请校准后再试'),
    bucket: d('找不到桶', `找不到存储桶「${bucket}」`, '请核对存储桶名称是否拼写正确，或确认它已被创建。', `找不到存储桶「${bucket}」，请核对名称`),
    denied: d('无权限', '没有权限访问这个存储桶', '当前密钥无权查看里面的文件。如果只允许看某个文件夹，请在设置的「更多选项」里填起始文件夹。', '没有权限查看里面的文件。如果只允许看某个文件夹，请在「更多选项」里填起始文件夹', 'lockLg'),
    server: w('服务异常', '存储服务暂时不可用', '不是你的设置有问题，请稍后再试。', '存储服务暂时不可用，请稍后再试'),
    'no-secret': d('缺密钥', '需要重新填写私有密钥', '这台电脑上没有保存的私有密钥。', '请填写私有密钥', 'lockLg'),
    local: d('存不下', '这台电脑存不下设置', '检查通过了，但设置没存进去。请检查磁盘空间后再试。', '检查通过了，但设置没存进去，请检查磁盘空间'),
    unknown: d('出错了', '没能连上', '出了没见过的问题。请重试；还不行就把日志发给管理的人。', '出了没见过的问题，请再试一次')
  }
  return table[fail.kind]
}

/** 传输失败时清单里的一句话，不带句号。 */
export function transferFailText(fail: TransferFail, bucket: string, dir: 'up' | 'down'): string {
  const own: Partial<Record<TransferFailKind, string>> = {
    gone: '存储里已经没有这个文件',
    'source-gone': '找不到原文件，可能被移走或改名了',
    'source-busy': '原文件正被别的程序占用，关掉后再重试',
    'source-locked': '没有权限读取原文件',
    changing: '原文件一直在变，等它不再改动后重试',
    'no-space': `电脑磁盘空间不够${fail.short ? `，还差 ${formatSize(fail.short)}` : ''}`,
    'no-write': '「下载」文件夹写不进去',
    'too-long': '名字太长，存不下',
    unread: '没读完，请再拖一次',
    denied: dir === 'up' ? '没有权限上传到这里' : '没有权限下载',
    server: '存储服务一直没有响应，请稍后重试',
    unknown: '没有传成，请重试'
  }
  return own[fail.kind] ?? failText(fail as Fail, bucket).short
}

const BAD_NAME: Record<string, string> = { empty: '请输入名字', slash: '名字里不能有斜杠', space: '名字前后不能有空格', dots: '名字不能只是点', control: '名字里有看不见的字符，请重新输入', long: '名字太长了，请短一点' }

/** 新建、改名、删除做不成时的一句话，不带句号。 */
export function manageFailText(fail: ManageFail, bucket: string): string {
  const own: Partial<Record<ManageFailKind, string>> = {
    exists: '这里已经有同样的名字，请换一个',
    gone: '找不到它了，可能被别人移走或改名了',
    changed: '它正在被别人改动，请稍后再试',
    mismatch: `复制过去的和原来的对不上${fail.name ? `：${fail.name}` : ''}`,
    'odd-name': `有名字写法特殊的文件，这里动不了${fail.name ? `：${fail.name}` : '，请联系管理存储的人'}`,
    'bad-name': fail.name ? `改名后路径太长：${fail.name}` : BAD_NAME[fail.code ?? ''] ?? '这个名字不能用',
    'too-many': `里面超过 ${count(fail.count ?? 0)} 个文件，请分开来做`,
    'in-transfer': `有 ${fail.count ?? 1} 项没传完的要用到它，等传完或取消后再试`,
    'in-manage': '正在改名或删除，等做完再试',
    interrupted: '后台中途停过',
    'not-ready': '还没准备好，请稍后再试',
    denied: '没有权限',
    timeout: '等了很久没有回应',
    network: '网络断开了',
    server: '存储服务一直没有响应',
    unknown: '出了没见过的问题'
  }
  return own[fail.kind] ?? failText(fail as Fail, bucket).short
}

/** AI 技能的某个位置没装上或没移除，为什么。 */
export function skillFailText({ kind, code }: SkillFail): string {
  if (kind === 'taken') return '这里已经有同名的，不是插件放的，没有动它'
  if (kind === 'not-empty') return '里面有别人放的文件，留着没有删'
  if (kind === 'source') return '插件里缺了技能文件，请重新安装插件'
  const why = code === 'EACCES' || code === 'EPERM' ? '没有权限' : code === 'ENOSPC' ? '磁盘满了' : code === 'EROFS' ? '磁盘是只读的' : code === 'EEXIST' || code === 'ENOTDIR' ? '上层有个同名的文件挡着' : `原因代码 ${code || '不明'}`
  return `${kind === 'write' ? '放不进去' : '删不掉'}：${why}`
}
