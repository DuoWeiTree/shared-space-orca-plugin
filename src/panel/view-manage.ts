// 改名和删除的画面：数、确认、正在做、停在半路、做完有话说。都画在列表上方或那一行下面。
import type { ManageView } from '../protocol.ts'
import { manageFailText } from './copy.ts'
import { count, esc, formatSize, shownName } from './format.ts'

export const subject = (v: Pick<ManageView, 'items' | 'count'>): string => (v.count === 1 ? shownName(v.items[0]!.name) : `已选 ${count(v.count)} 项`)

type Btn = [act: string, text: string, cls?: string]
function bar(tone: 'danger' | 'busy' | 'warn', id: string, msg: string, buttons: Btn[]): string {
  return `
    <div class="inline-confirm-bar ${tone}" role="${tone === 'danger' ? 'alertdialog' : 'status'}" ${tone === 'danger' ? 'aria-label="确认删除"' : ''}>
      <div class="inline-confirm-msg tabular">${msg}</div>
      ${buttons.length === 0 ? '' : `<div class="inline-confirm-btns">${buttons.map(([act, text, cls = 'btn-ghost']) => `<button type="button" class="btn ${cls} btn-xs" data-act="manage" data-how="${act}" data-id="${id}">${text}</button>`).join('')}</div>`}
    </div>`
}
const spin = '<span class="spinner" style="width:11px;height:11px;display:inline-block;vertical-align:-1px;margin-right:6px"></span>'
const track = (percent: number) => `<span class="progress-track"><span class="progress-fill" style="display:block;width:${percent}%"></span></span>`

export function manageHtml(v: ManageView, bucket: string): string {
  const strong = (s: string) => `<strong>${esc(s)}</strong>`
  const what = strong(subject(v))
  const to = v.to === null ? '' : strong(v.to)
  const why = v.fail ? esc(manageFailText(v.fail, bucket)) : ''
  const folder = v.items[0]!.folder

  if (v.phase === 'counting') return v.kind === 'delete'
    ? bar('busy', v.id, `${spin}${v.count === 1 && !folder ? `正在查看 ${what}` : `正在数 ${what} 里有多少文件${v.files > 0 ? `，已数到 ${count(v.files)} 个` : ''}`}…`, [['cancel', '取消']])
    : bar('busy', v.id, `${spin}正在清点 ${what}${v.files > 0 ? `，已数到 ${count(v.files)} 个文件` : ''}…`, [['cancel', '取消']])

  if (v.phase === 'confirm') {
    const size = formatSize(v.bytes)
    const names = v.count === 1 ? '' : `<span class="names">${v.items.map((x) => `「${esc(shownName(x.name))}」`).join('')}${v.count > v.items.length ? '等' : ''}</span>`
    const inside = v.count === 1 && !folder ? `？大小 ${size}，删了不能恢复`
      : v.files === 0 ? '？里面没有文件，删了不能恢复'
      : `？${v.count === 1 ? '里面' : '一共'}有 ${strong(`${count(v.files)} 个文件`)}，${size}，删了不能恢复`
    return bar('danger', v.id, `删除 ${what}${inside}${names}`, [['confirm', '确认删除', 'btn-danger'], ['cancel', '取消']])
  }

  if (v.phase === 'running') {
    const n = v.files > 0 ? `${count(Math.min(v.done, v.files))} / ${count(v.files)} 个` : ''
    if (v.step === 'delete') return bar('busy', v.id, `${spin}正在删除 ${what} ${n}${track(v.percent)}`, [['cancel', '停下']])
    if (v.step === 'copy') return bar('busy', v.id, `${spin}正在把 ${what} 改名为 ${to} ${folder ? n : `${v.percent}%`}${track(v.percent)}`, [['cancel', '取消']])
    if (v.step === 'sweep') return bar('busy', v.id, `${spin}${to} 已经放好，正在删掉旧的 ${folder ? n : ''}${track(v.percent)}`, [])
    return bar('busy', v.id, `${spin}正在撤回改名，${what} 不受影响…`, [])
  }

  if (v.phase === 'stopped') {
    const n = `${count(v.done)} / ${count(v.files)} 个文件`
    const because = `原因：${why}${v.fail?.kind === 'mismatch' || !v.fail?.name || v.fail.kind === 'odd-name' ? '' : `（${esc(v.fail.name)}）`}。`
    if (v.step === 'delete') return bar('warn', v.id, `删除 ${what} 停在半路，已删 ${n}。${because}`, [['resume', '接着删', 'btn-secondary'], ['dismiss', '不删了']])
    if (v.step === 'copy') return bar('warn', v.id, `把 ${what} 改名为 ${to} 停在半路，已复制 ${n}。原来的一个都没少。${because}`, [['resume', '接着改', 'btn-secondary'], ['undo', '撤回']])
    if (v.step === 'sweep') return bar('warn', v.id, `${to} 已经完整，旧的 ${what} 还没删完，已删 ${n}。${because}`, [['resume', '接着删', 'btn-secondary'], ['dismiss', '先留着']])
    return bar('warn', v.id, `${what} 没有改名，原来的都在。撤回停在半路，${to} 里可能还有复制到一半的。${because}`, [['resume', '接着撤回', 'btn-secondary'], ['dismiss', '先留着']])
  }

  const r = v.result!
  const names = r.leftNames.map((x) => `<span class="names">${esc(x.name)}：${esc(manageFailText(x.fail, bucket))}</span>`).join('') + (r.left > r.leftNames.length && r.leftNames.length > 0 ? '<span class="names">还有别的，没有全列出来</span>' : '')
  const ok: Btn[] = [['dismiss', '知道了', 'btn-secondary']]
  if (r.undone) return bar('warn', v.id, `${what} 没有改名，原来的都在。${r.left > 0 ? `${to} 里有 ${count(r.left)} 个复制出来的没删掉。` : ''}${r.moved > 0 ? `${to} 里有 ${count(r.moved)} 个留着没删：原来的那份已经不在，或被人改过。` : ''}${names}`, ok)
  if (v.kind === 'rename') return bar('warn', v.id, `已改名为 ${to}。${r.left > 0 ? `旧的 ${what} 里还有 ${count(r.left)} 个没删掉。` : ''}${r.moved > 0 ? `旧的 ${what} 里有 ${count(r.moved)} 个是中途新增或改过的，留在原处。` : ''}${names}`, ok)
  return bar('warn', v.id, `删除 ${what}：${r.cancelled ? '已停下，' : ''}删掉了 ${count(r.done)} 个文件${r.left > 0 ? `，还有 ${count(r.left)} 个${r.cancelled ? '没删' : '没删掉'}` : ''}。${r.moved > 0 ? `确认以后新增或改过的 ${count(r.moved)} 个没有动。` : ''}${names}`, ok)
}

/** 断开连接前要说的话。 */
export const changingText = (v: ManageView | null): string =>
  !v || (v.phase !== 'running' && v.phase !== 'stopped') ? ''
    : v.kind === 'delete' ? '删除还没做完，断开会停在这里。'
    : v.step === 'sweep' ? '改名还在删旧的，断开后旧的可能留下一些。' : '改名还没做完，断开会撤回，原来的都在。'
