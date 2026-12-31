// 连接部分的画面：填写页、顶部条、提示条、修改设置的抽屉、连不上的整页说明。
import type { ConnState, SavedConn, SkillState, Version } from '../protocol.ts'
import { LANGUAGE_ROW, T, type Language } from '../i18n/index.ts'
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
  /** 上次没通过的原因，一句话，不带句号。存的是怎么说，换了语言跟着变。 */
  problem: (() => string) | null
  /** 要标红的框。 */
  bad: ReadonlySet<string>
}

const alert = (tone: 'warn' | 'danger', html: string) =>
  `<div class="inline-alert ${tone}" role="alert"><span class="inline-alert-icon">${ICONS.alert}</span><div>${html}</div></div>`

function field(id: keyof SavedConn, side: string, f: FormView, extra: { mono?: boolean; hint?: string } = {}): string {
  return `
    <div class="field-group">
      <label class="field-label" for="f-${id}"><span>${T.conn[id]}</span>${sideHtml(side)}</label>
      <input id="f-${id}" data-field="${id}" class="text-input ${extra.mono === false ? '' : 'mono'} ${f.bad.has(id) ? 'is-error' : ''}" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${extra.hint ?? ''}" value="${esc(f.draft[id])}" ${f.checking ? 'disabled' : ''} />
    </div>`
}

const sideHtml = (side: string) => (side ? `<span class="field-en">${side}</span>` : '')

const secretInput = (f: FormView, hint: string) => `
  <div class="secret-wrap" style="flex:1">
    <input id="f-secret" class="text-input mono ${f.bad.has('secretKey') ? 'is-error' : ''}" type="${f.showSecret ? 'text' : 'password'}" autocomplete="off" spellcheck="false" placeholder="${hint}" ${f.checking ? 'disabled' : ''} />
    <button type="button" class="secret-eye" data-act="toggle-secret" aria-label="${f.showSecret ? T.conn.hideSecret : T.conn.showSecret}" data-tip="${f.showSecret ? T.conn.hideSecret : T.conn.showSecret}">${ICONS.eye}</button>
  </div>`
const secretLabel = (id: string) => `<label class="field-label" ${id ? `for="${id}"` : ''}><span>${T.conn.secretKey}</span>${sideHtml(T.conn.side.secretKey)}</label>`

const advanced = (f: FormView) => `
  <button type="button" class="adv-toggle" data-act="toggle-adv" aria-expanded="${f.advOpen}">
    ${f.advOpen ? ICONS.chevronUp : ICONS.chevronDown}<span>${T.conn.more}</span>
  </button>
  ${f.advOpen ? `
    <div class="adv-box">
      ${field('region', T.conn.side.region, f, { hint: T.conn.hint.region })}
      ${field('name', T.conn.side.optional, f, { mono: false, hint: T.conn.hint.name })}
      ${field('startFolder', T.conn.side.optional, f, { hint: T.conn.hint.startFolder })}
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
    <section class="skill-box" aria-label="${T.skill.title}">
      <div class="skill-head">
        <span class="skill-title">${T.skill.title}</span>
        ${on ? `<span class="skill-on">${ICONS.check}<span>${T.skill.installed}</span></span>` : ''}
        <button type="button" class="btn ${on ? 'btn-ghost' : 'btn-secondary'} btn-xs" data-act="${on || stuck ? 'skill-remove' : 'skill-install'}" ${busy ? 'disabled' : ''}>${busy ? '<span class="spinner" style="width:11px;height:11px"></span>' : ''}${on || stuck ? T.skill.remove : T.skill.install}</button>
      </div>
      <p class="skill-note">${T.skill.note}${on ? T.skill.placed : stuck ? T.skill.stuck : T.skill.willPlace}</p>
      <ul class="skill-places">${s.places.map((p) => `<li><span class="mono">${esc(p.path)}</span>${p.fail ? `<span class="skill-fail">${esc(skillFailText(p.fail))}</span>` : ''}</li>`).join('')}</ul>
      ${s.saveFailed ? `<p class="skill-fail" role="alert">${T.skill.saveFailed(`<span class="mono">${esc(s.file)}</span>`)}</p>` : wrong ? `<p class="skill-note" role="alert">${on ? T.skill.fixThenReinstall : T.skill.fixThenRetry}</p>` : ''}
    </section>`
}

/** 界面语言。点了马上生效，和「保存并生效」无关。没存上时说一声，再点一次会重试。 */
export const languageHtml = (language: Language, saved: boolean) => `
  <div class="lang-row" role="radiogroup" aria-label="${LANGUAGE_ROW.label}">
    <span class="lang-title">${LANGUAGE_ROW.label}</span>
    <div class="lang-options">${LANGUAGE_ROW.options.map(([value, text]) => `<button type="button" class="lang-option" id="lang-${value}" role="radio" aria-checked="${value === language}" tabindex="${value === language ? 0 : -1}" data-act="set-language" data-language="${value}">${text}</button>`).join('')}</div>
    ${saved ? '' : `<p class="lang-fail" role="alert">${T.language.retry}</p>`}
  </div>`

export function setupHtml(f: FormView, state: ConnState, skill: string, language: string): string {
  const missing = state.fail?.kind === 'no-secret'
  return `
    <div class="setup-card">
      <div class="setup-head">
        <div class="brand-emblem">${ICONS.cloudLg}</div>
        <div>
          <h1 class="setup-title">${T.conn.setupTitle}</h1>
          <p class="setup-sub">${missing ? T.conn.setupSubKey : T.conn.setupSub}</p>
        </div>
      </div>
      ${missing ? alert('warn', state.secretInMemoryOnly ? T.conn.keyNotKept : T.conn.keyNotRead) : ''}
      <form class="setup-surface" id="connForm" novalidate>
        ${field('endpoint', T.conn.side.endpoint, f, { hint: 'https://files.example.com' })}
        ${field('bucket', T.conn.side.bucket, f, { hint: 'team-assets' })}
        ${field('accessKey', T.conn.side.accessKey, f, { hint: T.conn.hint.accessKey })}
        <div class="field-group">${secretLabel('f-secret')}${secretInput(f, T.conn.hint.secretKey)}</div>
        ${advanced(f)}
        ${f.problem ? alert('danger', T.sentence(esc(f.problem()))) : ''}
        <div style="display:flex;align-items:center;justify-content:flex-end;gap:8px;margin-top:2px">
          ${missing ? `<button type="button" class="btn btn-danger-ghost btn-sm" style="margin-right:auto" data-act="disconnect" ${f.checking ? 'disabled' : ''}>${T.conn.forget}</button>` : ''}
          <button type="submit" class="btn btn-primary ${f.checking ? 'is-loading' : ''}" id="submitBtn" ${f.checking ? 'disabled' : ''}>
            ${f.checking ? `<span class="spinner"></span><span>${T.conn.checking}</span>` : `<span>${T.conn.check}</span>`}
          </button>
        </div>
      </form>
      ${skill}
      ${language}
    </div>`
}

/** undefined 是还没问到后台，先空着；null 是问过了但不知道。 */
const versionHtml = (v: Version | undefined) => (v === undefined ? '' : `<span class="app-version tabular">${v === null ? 'v?' : `v${esc(v)}`}</span>`)

/** 还没有连接可显示时的顶部条：插件名和版本。 */
export const appBarHtml = (version: Version | undefined) => `
  <header class="conn-bar">
    <span class="conn-badge">${ICONS.cloud}</span>
    <span class="conn-info"><span class="conn-line1"><span class="conn-name">${T.app}</span>${versionHtml(version)}</span></span>
  </header>`

/** 第一行是连接的名字，所以版本跟着插件名写在副标里，不直接接在连接名后面，免得读错。 */
export function connBarHtml(state: ConnState, drawerOpen: boolean, version: Version | undefined): string {
  const conn = state.conn!
  const fail = state.fail && state.phase !== 'connected' ? failText(state.fail, conn.bucket) : null
  const tone = state.phase === 'reconnecting' ? 'warn' : state.phase === 'failed' ? (fail?.tone ?? 'danger') : 'ok'
  const pill = state.phase === 'reconnecting' ? T.conn.reconnecting : state.phase === 'failed' ? fail?.badge : null
  const tip = tone === 'ok' ? T.conn.tip(state.phase === 'connecting' ? T.conn.tipConnecting : T.conn.tipConnected, conn.endpoint, conn.bucket) : T.conn.tipBroken(conn.endpoint)
  return `
    <header class="conn-bar">
      <button type="button" class="conn-trigger" data-act="toggle-drawer" data-tip="${esc(tip)}" aria-expanded="${drawerOpen}">
        <span class="conn-badge ${tone === 'ok' ? '' : `is-${tone}`}">${ICONS.cloud}<span class="conn-badge-dot ${tone === 'ok' ? '' : tone}"></span></span>
        <span class="conn-info">
          <span class="conn-line1"><span class="conn-name">${esc(conn.name)}</span></span>
          <span class="conn-line2"><span class="app-name">${T.app}</span>${versionHtml(version)}${conn.name === conn.bucket ? '' : `<span class="conn-bucket mono">· ${esc(conn.bucket)}</span>`}</span>
        </span>
      </button>
      <div class="conn-actions">
        ${pill ? `<button type="button" class="status-chip ${tone}" data-act="toggle-drawer">${tone === 'warn' ? '<span class="dot dot-warn" style="width:6px;height:6px"></span>' : ICONS.alert}<span>${pill}</span></button>` : ''}
        <button type="button" class="icon-btn ${drawerOpen ? 'active' : ''}" data-act="toggle-drawer" aria-label="${T.conn.settings}" data-tip="${T.conn.settings}">${ICONS.settings}</button>
      </div>
    </header>`
}

export function noticesHtml(state: ConnState, keyNoticeSeen: boolean, retrying: boolean, denied: (() => string) | null, skillHint: boolean): string {
  let html = ''
  const lost = state.fail?.kind === 'server' ? T.conn.lostServer(state.attempt) : T.conn.lostNetwork(state.attempt)
  if (state.phase === 'reconnecting') html += `
    <div class="notice-strip warn" role="status">
      <span class="notice-strip-left"><span class="dot dot-warn dot-pulse"></span>
        <span class="notice-strip-text" data-tip="${lost}">${lost}</span></span>
      <span class="notice-strip-actions"><button type="button" class="btn btn-secondary btn-xs" data-act="retry" ${retrying ? 'disabled' : ''}>${retrying ? '<span class="spinner" style="width:11px;height:11px"></span>' : ''}${T.conn.retryNow}</button></span>
    </div>`
  if (state.secretInMemoryOnly && !keyNoticeSeen) html += `
    <div class="notice-strip warn" role="status">
      <span class="notice-strip-left"><span style="color:var(--warn);display:inline-flex">${ICONS.key}</span>
        <span class="notice-strip-text" data-tip="${T.conn.keyOnceTip}">${T.conn.keyOnce}</span></span>
      <span class="notice-strip-actions"><button type="button" class="icon-btn icon-btn-sm" data-act="dismiss-key" aria-label="${T.btn.gotIt}" data-tip="${T.btn.close}">${ICONS.close}</button></span>
    </div>`
  if (denied) html += `
    <div class="notice-strip danger" role="status">
      <span class="notice-strip-left"><span style="color:var(--danger);display:inline-flex">${ICONS.lock}</span>
        <span class="notice-strip-text" data-tip="${esc(denied())}">${esc(denied())}</span></span>
      <span class="notice-strip-actions"><button type="button" class="icon-btn icon-btn-sm" data-act="dismiss-denied" aria-label="${T.btn.gotIt}" data-tip="${T.btn.close}">${ICONS.close}</button></span>
    </div>`
  // 别的提示都没有时才说这件不急的事。
  if (html === '' && skillHint) html = `
    <div class="notice-strip info" role="status">
      <span class="notice-strip-left"><span class="notice-strip-text" data-tip="${T.skill.hintTip}">${T.skill.hint}</span></span>
      <span class="notice-strip-actions"><button type="button" class="btn btn-secondary btn-xs" data-act="skill-look">${T.skill.look}</button><button type="button" class="icon-btn icon-btn-sm" data-act="skill-no" aria-label="${T.skill.no}" data-tip="${T.skill.noTip}">${ICONS.close}</button></span>
    </div>`
  return html
}

export function drawerHtml(f: FormView, confirming: boolean, works: boolean, unfinished: number, changing: string, skill: string, language: string): string {
  return `
    <form class="conn-drawer" id="connForm" aria-label="${T.conn.editSettings}" novalidate>
      <div class="conn-drawer-head">
        <span class="conn-drawer-title">${T.conn.settings}</span>
        <button type="button" class="icon-btn icon-btn-sm" data-act="close-drawer" aria-label="${T.conn.collapse}">${ICONS.close}</button>
      </div>
      ${f.problem ? alert('danger', `<strong>${T.conn.notApplied}</strong>${T.colon}${T.sentence(esc(f.problem()))}${works ? T.conn.stillWorks : T.conn.stillKept}`) : ''}
      <div class="conn-form-grid">
        ${field('endpoint', T.conn.side.endpoint, f)}
        ${field('bucket', T.conn.side.bucket, f)}
        ${field('accessKey', T.conn.side.accessKey, f)}
        <div class="field-group">${secretLabel(f.replacing ? 'f-secret' : '')}
          ${f.replacing ? `
            <div style="display:flex;gap:4px;align-items:center">${secretInput(f, T.conn.hint.newSecret)}
              <button type="button" class="btn btn-ghost btn-sm" data-act="keep-secret">${T.conn.keepSecret}</button></div>` : `
            <div class="secret-saved-box">
              <span style="display:inline-flex;align-items:center;gap:5px">${ICONS.lock}<span>${T.conn.saved}</span></span>
              <button type="button" class="btn btn-ghost btn-xs" data-act="replace-secret" ${f.checking ? 'disabled' : ''}>${T.conn.replace}</button>
            </div>`}
        </div>
      </div>
      ${advanced(f)}
      ${skill}
      ${language}
      ${confirming ? `
        <div class="inline-confirm-bar">
          <span class="inline-confirm-msg">${unfinished > 0 ? T.conn.unfinished(unfinished) : ''}${changing}${T.conn.disconnectNote}</span>
          <div class="inline-confirm-btns">
            <button type="button" class="btn btn-danger btn-xs" data-act="disconnect">${T.conn.disconnectYes}</button>
            <button type="button" class="btn btn-ghost btn-xs" data-act="cancel-disconnect">${T.btn.cancel}</button>
          </div>
        </div>` : `
        <div class="conn-drawer-foot">
          <button type="button" class="btn btn-danger-ghost btn-xs" data-act="ask-disconnect">${T.conn.disconnect}</button>
          <div class="conn-drawer-foot-right">
            <button type="button" class="btn btn-secondary btn-sm" data-act="close-drawer">${f.problem ? T.conn.restore : T.btn.cancel}</button>
            <button type="submit" class="btn btn-primary btn-sm ${f.checking ? 'is-loading' : ''}" id="submitBtn" ${f.checking ? 'disabled' : ''}>${f.checking ? `<span class="spinner"></span><span>${T.conn.saving}</span>` : `<span>${T.conn.save}</span>`}</button>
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
    <button type="button" class="btn btn-primary btn-sm" data-act="open-drawer">${T.btn.editConn}</button>
    <button type="button" class="btn btn-secondary btn-sm" data-act="retry" ${retrying ? 'disabled' : ''}>${retrying ? '<span class="spinner"></span>' : ICONS.refresh}<span>${T.btn.retry}</span></button>`)
}
