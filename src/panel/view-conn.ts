// 连接部分的画面：填写页、顶部条、提示条、修改设置的抽屉、连不上的整页说明。
import type { ConnState, SavedConn, SkillState, Version } from '../protocol.ts'
import { failText, skillFailText } from './copy.ts'
import { esc } from './format.ts'
import { ICONS } from './icons.ts'

export type FormView = {
  draft: SavedConn
  checking: boolean
  advOpen: boolean
  showSecret: boolean
  /** 改设置时：正在换私有密钥。 */
  replacing: boolean
  /** 上次没通过的原因，一句话，不带句号。 */
  problem: string | null
  /** 要标红的框。 */
  bad: ReadonlySet<string>
}

const alert = (tone: 'warn' | 'danger', html: string) =>
  `<div class="inline-alert ${tone}" role="alert"><span class="inline-alert-icon">${ICONS.alert}</span><div>${html}</div></div>`

function field(id: keyof SavedConn, label: string, en: string, f: FormView, extra: { mono?: boolean; hint?: string } = {}): string {
  return `
    <div class="field-group">
      <label class="field-label" for="f-${id}"><span>${label}</span><span class="field-en">${en}</span></label>
      <input id="f-${id}" data-field="${id}" class="text-input ${extra.mono === false ? '' : 'mono'} ${f.bad.has(id) ? 'is-error' : ''}" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${extra.hint ?? ''}" value="${esc(f.draft[id])}" ${f.checking ? 'disabled' : ''} />
    </div>`
}

const secretInput = (f: FormView, hint: string) => `
  <div class="secret-wrap" style="flex:1">
    <input id="f-secret" class="text-input mono ${f.bad.has('secretKey') ? 'is-error' : ''}" type="${f.showSecret ? 'text' : 'password'}" autocomplete="off" spellcheck="false" placeholder="${hint}" ${f.checking ? 'disabled' : ''} />
    <button type="button" class="secret-eye" data-act="toggle-secret" aria-label="${f.showSecret ? '隐藏密钥' : '显示密钥'}" data-tip="${f.showSecret ? '隐藏密钥' : '显示密钥'}">${ICONS.eye}</button>
  </div>`
const secretLabel = (id: string) => `<label class="field-label" ${id ? `for="${id}"` : ''}><span>私有密钥</span><span class="field-en">Secret Key</span></label>`

const advanced = (f: FormView) => `
  <button type="button" class="adv-toggle" data-act="toggle-adv" aria-expanded="${f.advOpen}">
    ${f.advOpen ? ICONS.chevronUp : ICONS.chevronDown}<span>更多选项（区域、显示名、起始文件夹）</span>
  </button>
  ${f.advOpen ? `
    <div class="adv-box">
      ${field('region', '区域', 'Region', f, { hint: '默认不用填' })}
      ${field('name', '连接名称', '可选', f, { mono: false, hint: '如：市场资料库' })}
      ${field('startFolder', '起始文件夹', '可选', f, { hint: '密钥只能看某个文件夹时填' })}
    </div>` : ''}`

/** 装上了，而且至少有一处真的放进去了。 */
const skillOn = (s: SkillState) => s.install === true && s.places.some((p) => !p.fail)

/** 移除时有东西没删掉。这时按钮还得是「移除」，写成「安装」会把技能又装回去。 */
export const skillStuck = (s: SkillState) => s.install !== true && s.places.some((p) => p.fail?.kind === 'remove' || p.fail?.kind === 'not-empty')

/** AI 技能的开关。点了马上生效，和「保存并生效」无关。 */
export function skillHtml(s: SkillState, busy: boolean): string {
  const on = skillOn(s)
  const stuck = skillStuck(s)
  const wrong = s.places.some((p) => p.fail)
  return `
    <section class="skill-box" aria-label="AI 技能">
      <div class="skill-head">
        <span class="skill-title">AI 技能</span>
        ${on ? `<span class="skill-on">${ICONS.check}<span>已安装</span></span>` : ''}
        <button type="button" class="btn ${on ? 'btn-ghost' : 'btn-secondary'} btn-xs" data-act="${on || stuck ? 'skill-remove' : 'skill-install'}" ${busy ? 'disabled' : ''}>${busy ? '<span class="spinner" style="width:11px;height:11px"></span>' : ''}${on || stuck ? '移除' : '安装'}</button>
      </div>
      <p class="skill-note">让电脑上的 Claude、Codex 等 AI 能看目录、下载、上传新文件。${on ? '已放在：' : stuck ? '还没移除干净：' : '安装会放进：'}</p>
      <ul class="skill-places">${s.places.map((p) => `<li><span class="mono">${esc(p.path)}</span>${p.fail ? `<span class="skill-fail">${esc(skillFailText(p.fail))}</span>` : ''}</li>`).join('')}</ul>
      ${s.saveFailed ? `<p class="skill-fail" role="alert">选择没记下来，这个文件写不进去：<span class="mono">${esc(s.file)}</span></p>` : wrong ? `<p class="skill-note" role="alert">${on ? '处理好以后，移除再装一次。' : '处理好以后，再点一次。'}</p>` : ''}
    </section>`
}

export function setupHtml(f: FormView, state: ConnState, skill: string): string {
  const missing = state.fail?.kind === 'no-secret'
  return `
    <div class="setup-card">
      <div class="setup-head">
        <div class="brand-emblem">${ICONS.cloudLg}</div>
        <div>
          <h1 class="setup-title">连接共享空间</h1>
          <p class="setup-sub">${missing ? '重新填写私有密钥就能接着用' : '填好下面 4 项'}</p>
        </div>
      </div>
      ${missing ? alert('warn', state.secretInMemoryOnly ? '这台电脑没法安全保存密钥，关闭 Orca 后需要重新填写。' : '没有读到保存的私有密钥，请重新填写。') : ''}
      <form class="setup-surface" id="connForm" novalidate>
        ${field('endpoint', '地址', 'Endpoint', f, { hint: 'https://files.example.com' })}
        ${field('bucket', '存储桶', 'Bucket', f, { hint: 'team-assets' })}
        ${field('accessKey', '访问密钥', 'Access Key', f, { hint: '粘贴访问密钥' })}
        <div class="field-group">${secretLabel('f-secret')}${secretInput(f, '粘贴私有密钥')}</div>
        ${advanced(f)}
        ${f.problem ? alert('danger', `${esc(f.problem)}。`) : ''}
        <div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:2px">
          ${missing ? `<button type="button" class="btn btn-danger-ghost btn-sm" style="margin-right:auto" data-act="disconnect" ${f.checking ? 'disabled' : ''}>不用这个连接了</button>` : ''}
          <button type="submit" class="btn btn-primary ${f.checking ? 'is-loading' : ''}" id="submitBtn" ${f.checking ? 'disabled' : ''}>
            ${f.checking ? '<span class="spinner"></span><span>正在检查连接…</span>' : '<span>检查并连接</span>'}
          </button>
        </div>
      </form>
      ${skill}
    </div>`
}

/** undefined 是还没问到后台，先空着；null 是问过了但不知道。 */
const versionHtml = (v: Version | undefined) => (v === undefined ? '' : `<span class="app-version tabular">${v === null ? 'v?' : `v${esc(v)}`}</span>`)

/** 还没有连接可显示时的顶部条：插件名和版本。 */
export const appBarHtml = (version: Version | undefined) => `
  <header class="conn-bar">
    <span class="conn-badge">${ICONS.cloud}</span>
    <span class="conn-info"><span class="conn-line1"><span class="conn-name">共享空间</span>${versionHtml(version)}</span></span>
  </header>`

/** 第一行是连接的名字，所以版本跟着插件名写在副标里，不直接接在连接名后面，免得读错。 */
export function connBarHtml(state: ConnState, drawerOpen: boolean, version: Version | undefined): string {
  const conn = state.conn!
  const fail = state.fail && state.phase !== 'connected' ? failText(state.fail, conn.bucket) : null
  const tone = state.phase === 'reconnecting' ? 'warn' : state.phase === 'failed' ? (fail?.tone ?? 'danger') : 'ok'
  const pill = state.phase === 'reconnecting' ? '重连中' : state.phase === 'failed' ? fail?.badge : null
  const tip = tone === 'ok' ? `${state.phase === 'connecting' ? '正在连接' : '已连上'} · ${conn.endpoint} · 桶：${conn.bucket}` : `${conn.endpoint} · 点开修改设置`
  return `
    <header class="conn-bar">
      <button type="button" class="conn-trigger" data-act="toggle-drawer" data-tip="${esc(tip)}" aria-expanded="${drawerOpen}">
        <span class="conn-badge ${tone === 'ok' ? '' : `is-${tone}`}">${ICONS.cloud}<span class="conn-badge-dot ${tone === 'ok' ? '' : tone}"></span></span>
        <span class="conn-info">
          <span class="conn-line1"><span class="conn-name">${esc(conn.name)}</span></span>
          <span class="conn-line2"><span class="app-name">共享空间</span>${versionHtml(version)}${conn.name === conn.bucket ? '' : `<span class="conn-bucket mono">· ${esc(conn.bucket)}</span>`}</span>
        </span>
      </button>
      <div class="conn-actions">
        ${pill ? `<button type="button" class="status-chip ${tone}" data-act="toggle-drawer">${tone === 'warn' ? '<span class="dot dot-warn" style="width:6px;height:6px"></span>' : ICONS.alert}<span>${pill}</span></button>` : ''}
        <button type="button" class="icon-btn ${drawerOpen ? 'active' : ''}" data-act="toggle-drawer" aria-label="连接设置" data-tip="连接设置">${ICONS.settings}</button>
      </div>
    </header>`
}

export function noticesHtml(state: ConnState, keyNoticeSeen: boolean, retrying: boolean, denied: string | null, skillHint: boolean): string {
  let html = ''
  const lost = `${state.fail?.kind === 'server' ? '存储服务没有响应' : '网络已断开'}，正在自动重连（第 ${state.attempt} 次）`
  if (state.phase === 'reconnecting') html += `
    <div class="notice-strip warn" role="status">
      <span class="notice-strip-left"><span class="dot dot-warn dot-pulse"></span>
        <span class="notice-strip-text" data-tip="${lost}">${lost}</span></span>
      <span class="notice-strip-actions"><button type="button" class="btn btn-secondary btn-xs" data-act="retry" ${retrying ? 'disabled' : ''}>${retrying ? '<span class="spinner" style="width:11px;height:11px"></span>' : ''}立即重试</button></span>
    </div>`
  if (state.secretInMemoryOnly && !keyNoticeSeen) html += `
    <div class="notice-strip warn" role="status">
      <span class="notice-strip-left"><span style="color:var(--warn);display:inline-flex">${ICONS.key}</span>
        <span class="notice-strip-text" data-tip="这台电脑没法安全保存密钥，关闭 Orca 后需要重新填写">密钥仅本次有效，关闭后需重填</span></span>
      <span class="notice-strip-actions"><button type="button" class="icon-btn icon-btn-sm" data-act="dismiss-key" aria-label="知道了" data-tip="关闭提示">${ICONS.close}</button></span>
    </div>`
  if (denied) html += `
    <div class="notice-strip danger" role="status">
      <span class="notice-strip-left"><span style="color:var(--danger);display:inline-flex">${ICONS.lock}</span>
        <span class="notice-strip-text" data-tip="${esc(denied)}">${esc(denied)}</span></span>
      <span class="notice-strip-actions"><button type="button" class="icon-btn icon-btn-sm" data-act="dismiss-denied" aria-label="知道了" data-tip="关闭提示">${ICONS.close}</button></span>
    </div>`
  // 别的提示都没有时才说这件不急的事。
  if (html === '' && skillHint) html = `
    <div class="notice-strip info" role="status">
      <span class="notice-strip-left"><span class="notice-strip-text" data-tip="装上 AI 技能，就能让 Claude、Codex 等帮忙传文件">可以让 AI 帮忙传文件</span></span>
      <span class="notice-strip-actions"><button type="button" class="btn btn-secondary btn-xs" data-act="skill-look">去看看</button><button type="button" class="icon-btn icon-btn-sm" data-act="skill-no" aria-label="不用了" data-tip="不再提示">${ICONS.close}</button></span>
    </div>`
  return html
}

export function drawerHtml(f: FormView, confirming: boolean, works: boolean, unfinished: number, changing: string, skill: string): string {
  return `
    <form class="conn-drawer" id="connForm" aria-label="修改连接设置" novalidate>
      <div class="conn-drawer-head">
        <span class="conn-drawer-title">连接设置</span>
        <button type="button" class="icon-btn icon-btn-sm" data-act="close-drawer" aria-label="收起">${ICONS.close}</button>
      </div>
      ${f.problem ? alert('danger', `<strong>新设置没有生效</strong>：${esc(f.problem)}。${works ? '原来的连接还在用，不会丢失。' : '原来的设置还留着。'}`) : ''}
      <div class="conn-form-grid">
        ${field('endpoint', '地址', 'Endpoint', f)}
        ${field('bucket', '存储桶', 'Bucket', f)}
        ${field('accessKey', '访问密钥', 'Access Key', f)}
        <div class="field-group">${secretLabel(f.replacing ? 'f-secret' : '')}
          ${f.replacing ? `
            <div style="display:flex;gap:4px;align-items:center">${secretInput(f, '输入新的私有密钥')}
              <button type="button" class="btn btn-ghost btn-sm" data-act="keep-secret">不换了</button></div>` : `
            <div class="secret-saved-box">
              <span style="display:inline-flex;align-items:center;gap:5px">${ICONS.lock}<span>已保存（不显示）</span></span>
              <button type="button" class="btn btn-ghost btn-xs" data-act="replace-secret" ${f.checking ? 'disabled' : ''}>更换</button>
            </div>`}
        </div>
      </div>
      ${advanced(f)}
      ${skill}
      ${confirming ? `
        <div class="inline-confirm-bar">
          <span class="inline-confirm-msg">${unfinished > 0 ? `还有 ${unfinished} 个没传完，断开会取消它们。` : ''}${changing}断开后需重新填写密钥，云端文件不会被删。</span>
          <div class="inline-confirm-btns">
            <button type="button" class="btn btn-danger btn-xs" data-act="disconnect">确认断开</button>
            <button type="button" class="btn btn-ghost btn-xs" data-act="cancel-disconnect">取消</button>
          </div>
        </div>` : `
        <div class="conn-drawer-foot">
          <button type="button" class="btn btn-danger-ghost btn-xs" data-act="ask-disconnect">断开连接</button>
          <div class="conn-drawer-foot-right">
            <button type="button" class="btn btn-secondary btn-sm" data-act="close-drawer">${f.problem ? '恢复原连接' : '取消'}</button>
            <button type="submit" class="btn btn-primary btn-sm ${f.checking ? 'is-loading' : ''}" id="submitBtn" ${f.checking ? 'disabled' : ''}>${f.checking ? '<span class="spinner"></span><span>检查中…</span>' : '<span>保存并生效</span>'}</button>
          </div>
        </div>`}
    </form>`
}

export const stateCard = (icon: string, tone: string, title: string, desc: string, actions: string) => `
  <div class="state-card">
    <div class="brand-emblem lg ${tone}">${icon}</div>
    <h2 class="state-title">${title}</h2>
    <p class="state-desc">${desc}</p>
    ${actions ? `<div class="state-actions">${actions}</div>` : ''}
  </div>`

/** 连不上，而且没有可以继续看的列表。 */
export function shellHtml(state: ConnState, retrying: boolean): string {
  const t = failText(state.fail ?? { kind: 'unknown' }, state.conn!.bucket)
  return stateCard(ICONS[t.icon], t.tone, esc(t.title), esc(t.desc), `
    <button type="button" class="btn btn-primary btn-sm" data-act="open-drawer">修改设置</button>
    <button type="button" class="btn btn-secondary btn-sm" data-act="retry" ${retrying ? 'disabled' : ''}>${retrying ? '<span class="spinner"></span>' : ICONS.refresh}<span>重试</span></button>`)
}
