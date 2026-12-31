// 用独立的无界面 Chrome 把面板的每个状态走一遍：真的点击和按键、断言、截图。
// 存储是临时 RustFS，浏览器资料放临时目录；都用完就删。用法：node dev/shots.ts [输出目录]
// 分十三份同时跑，每份有自己的存储、后台和浏览器；加第二个参数 1 到 13 只跑其中一份。
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { onLeave } from './leave.ts'
import { cable, call, encodeKey, makeBucket, putAll, startRustfs } from './rustfs.ts'
import { serve } from './serve.ts'

const OUT = path.resolve(process.argv[2] ?? '.work/shots')
const PART = process.argv[3]
if (!PART) {
  fs.rmSync(OUT, { recursive: true, force: true })
  fs.mkdirSync(OUT, { recursive: true })
  const codes = await Promise.all(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13'].map(async (part) => {
    const child = spawn(process.execPath, [import.meta.filename, OUT, part], { stdio: ['ignore', 'pipe', 'inherit'] })
    onLeave(() => child.kill()) // 每一份自己收自己的存储、浏览器和临时文件夹
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const [code] = await once(child, 'exit') as [number]
    console.log(`—— 第 ${part} 份 ——\n${out}`)
    return code
  }))
  process.exit(codes.some(Boolean) ? 1 : 0)
}
const WIDTHS = [219, 349, 560, 858]
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-shots-'))
onLeave(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms))
const problems: string[] = []
let checks = 0
const expect = (ok: boolean, what: string) => { checks++; if (!ok) { problems.push(what); console.log('  ✗', what) } }

// ---------- 浏览器 ----------
async function browser() {
  const chrome = spawn(process.env.CHROME ?? 'google-chrome', ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${tmp}/chrome`, '--no-first-run', '--hide-scrollbars', '--force-device-scale-factor=2', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
  onLeave(() => chrome.kill('SIGKILL'))
  const ws = await new Promise<string>((ok, no) => {
    let text = ''
    chrome.stderr.on('data', (d) => { text += d; const m = /ws:\/\/\S+/.exec(text); if (m) ok(m[0]) })
    chrome.on('exit', (code) => no(new Error(`Chrome 退出 ${code}：${text.slice(-300)}`)))
  })
  const targets = await (await fetch(`http://${new URL(ws).host}/json`)).json() as { type: string; webSocketDebuggerUrl: string }[]
  const socket = new WebSocket(targets.find((t) => t.type === 'page')!.webSocketDebuggerUrl)
  await new Promise((ok) => { socket.onopen = ok })
  let n = 0
  const waiting = new Map<number, [(v: any) => void, (e: Error) => void]>()
  socket.onmessage = (m) => {
    const d = JSON.parse(m.data as string)
    if (d.method === 'Runtime.exceptionThrown') expect(false, `页面报错：${d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text}`)
    const w = waiting.get(d.id)
    waiting.delete(d.id)
    if (d.error) w?.[1](new Error(d.error.message))
    else w?.[0](d.result)
  }
  const send = (method: string, params: object = {}) => new Promise<any>((ok, no) => { waiting.set(++n, [ok, no]); socket.send(JSON.stringify({ id: n, method, params })) })
  await send('Page.enable')
  await send('Runtime.enable')
  return { send, close: () => { socket.close(); chrome.kill() } }
}

const rust = await startRustfs()
const who = rust
const T = 'team-assets'
await makeBucket(who, T)
await makeBucket(who, 'gone-soon')
await makeBucket(who, 'blank-space')
const pad = (i: number) => String(i).padStart(4, '0')
await putAll(who, T, [
  ...['产品图/主图.png', '产品图/a/b/c/最里面.txt', '合同与报价/2026 年度采购合同.pdf', '视频素材/开箱.mp4', '一个名字特别特别长的文件夹用来看看会不会把右边的按钮挤出去/x.txt', '空文件夹/', 'a&b <i>怪名字/x'].map((k): [string, string] => [k, 'x'.repeat(3000)]),
  ['说明.docx', 'x'.repeat(48_000)], ['报价单.xlsx', 'x'.repeat(9_000)], ['宣传册-最终版-修改 3-真的最终版-给客户看的那一份-2026.pdf', 'x'.repeat(2_400_000)], ['路演.pptx', 'x'.repeat(1_200_000)],
  ['封面 "引号" <b>.png', 'x'], ['素材包.zip', 'x'.repeat(700_000)], ['录音.m4a', 'x'.repeat(200_000)], ['无后缀', ''], ['图2.png', 'x'], ['图10.png', 'x'],
  ...Array.from({ length: 2400 }, (_, i): [string, string] => [`很多文件/照片-${pad(i)}.jpg`, 'x'.repeat(i % 900)]),
  ...Array.from({ length: 40 }, (_, i): [string, string] => [`很多文件/资料-${pad(i)}/x`, 'x'])
])
const wire = await cable(rust.endpoint)
// 能连上但一直不回答的服务，用来停在「正在检查」。
const mute = net.createServer(() => {})
await new Promise<void>((ok) => mute.listen(0, '127.0.0.1', ok))
const muteUrl = `http://127.0.0.1:${(mute.address() as AddressInfo).port}`
const web = http.createServer((_q, r) => r.end('<html>管理页面</html>'))
await new Promise<void>((ok) => web.listen(0, '127.0.0.1', ok))
const webUrl = `http://127.0.0.1:${(web.address() as AddressInfo).port}`

// 「下载」指到临时目录；选择窗口换成假的 zenity，不在桌面上开窗口。
const downloads = path.join(tmp, '下载')
const pickList = path.join(tmp, 'pick.txt')
fs.mkdirSync(path.join(tmp, 'bin'))
fs.mkdirSync(path.join(tmp, 'cfg'))
fs.writeFileSync(path.join(tmp, 'cfg/user-dirs.dirs'), `XDG_DOWNLOAD_DIR="${downloads}"\n`)
fs.writeFileSync(path.join(tmp, 'bin/zenity'), `#!/bin/sh\ncat "${pickList}"\n`, { mode: 0o755 })
Object.assign(process.env, { XDG_CONFIG_HOME: path.join(tmp, 'cfg'), PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}` })
delete process.env.DBUS_SESSION_BUS_ADDRESS
delete process.env.XDG_RUNTIME_DIR

const home = path.join(tmp, 'home')
fs.mkdirSync(home)
const choice = path.join(home, 'ai-skill.json')
if (PART !== '12') fs.writeFileSync(choice, '{"install": false}') // 只有第 12 份看 AI 技能的提示
const app = await serve({ home })
const b = await browser()
fs.mkdirSync(OUT, { recursive: true })

// ---------- 操作 ----------
const ev = async (expression: string) => {
  const r = await b.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(`${expression.slice(0, 120)} → ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
  return r.result.value
}
const until = async (what: string, expression: string, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (await ev(`!!(${expression})`)) return true
  expect(false, `等不到：${what}`)
  return false
}
const text = (t: string) => `document.getElementById('panel').innerText.includes(${JSON.stringify(t)})`
let width = 349, tall = 700
const size = async (w: number, h = tall) => {
  width = w; tall = h
  await b.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: false })
  await sleep(80)
}
const theme = (t: string) => ev(`document.documentElement.className=${JSON.stringify(t)}`)
const open = async (t = 'light') => { await b.send('Page.navigate', { url: `${app.url}?theme=${t}` }); await sleep(300) }
const at = async (sel: string) => {
  const p = await ev(`(()=>{const e=[...document.querySelectorAll(${JSON.stringify(sel)})].find(e=>e.offsetParent);if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return[r.left+r.width/2,r.top+r.height/2]})()`)
  if (!p) throw new Error(`没有 ${sel}`)
  return p as [number, number]
}
const mouse = (type: string, x: number, y: number, button = 'left', modifiers = 0) => b.send('Input.dispatchMouseEvent', { type, x, y, modifiers, button: type === 'mouseMoved' ? 'none' : button, clickCount: 1 })
const click = async (sel: string, button = 'left', modifiers = 0) => {
  const [x, y] = await at(sel)
  await mouse('mouseMoved', x, y)
  await mouse('mousePressed', x, y, button, modifiers)
  await mouse('mouseReleased', x, y, button, modifiers)
  await sleep(60)
}
const away = async () => { await mouse('mouseMoved', 2, 2); await sleep(30) }
const key = async (k: string) => {
  const codes: Record<string, number> = { Enter: 13, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, End: 35, Home: 36, Tab: 9, Delete: 46, F2: 113 }
  const base = { key: k, code: k, windowsVirtualKeyCode: codes[k] ?? k.charCodeAt(0), ...(k === 'Enter' ? { text: '\r' } : k.length === 1 ? { text: k } : {}) }
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  await sleep(60)
}
const type = async (sel: string, value: string) => {
  await ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.focus();e.select()})()`)
  if (value) await b.send('Input.insertText', { text: value })
  else await key('Backspace')
  await sleep(40)
}
const fill = async (v: { endpoint?: string; bucket?: string; accessKey?: string; secret?: string; startFolder?: string }) => {
  for (const [k, x] of Object.entries(v)) await type(`#f-${k}`, x)
}
const row = (name: string) => `[...document.querySelectorAll('.file-name')].find(e=>e.textContent===${JSON.stringify(name)})`
const openRow = async (name: string) => {
  await until(name, row(name))
  await ev(`${row(name)}.closest('.file-row').dataset.t='1'`)
  await click('[data-t="1"] .file-main')
}

/** 四种宽度都不能横向溢出，按钮和输入框都要在画面里。中文看完，就地换成英文再看一遍，按钮和标签上的字不能被截断。 */
async function fits(name: string) {
  await fitsIn(name, '')
  const was = await ev(`document.documentElement.lang`)
  if (was === 'en') return
  await ev(`(()=>{const e=document.activeElement;window.__had=e.id?'#'+e.id:e.dataset?.how?'[data-act="'+e.dataset.act+'"][data-how="'+e.dataset.how+'"]':null})()`)
  await ev(`(()=>{const on=document.querySelector('.lang-option[aria-checked="true"]');window.__lang={language:on?on.dataset.language:'auto',saved:!document.querySelector('.lang-fail')};window.__emit('language.changed',{language:'en',saved:window.__lang.saved})})()`)
  await sleep(60)
  await fitsIn(name, '英文 ')
  const { data } = await b.send('Page.captureScreenshot', { format: 'png' })
  fs.mkdirSync(path.join(OUT, 'en'), { recursive: true })
  fs.writeFileSync(path.join(OUT, 'en', `${name}-${width}.png`), Buffer.from(data, 'base64'))
  await ev(`(window.__emit('language.changed',window.__lang),window.__had&&document.querySelector(window.__had)?.focus({preventScroll:true}))`)
  await sleep(60)
}
async function fitsIn(name: string, lang: string) {
  const [w, h] = [width, tall]
  for (const x of WIDTHS) {
    await size(x)
    const bad = await ev(`(()=>{const w=innerWidth,out=[];
      if(document.documentElement.scrollWidth>w)out.push('页面');
      for(const e of document.querySelectorAll('#panel,#panel *')){if(!e.offsetParent&&e.id!=='panel')continue;const s=getComputedStyle(e);
        if((s.overflowY==='auto')&&e.scrollWidth>e.clientWidth+1)out.push('滚动区 '+(e.id||e.className));
        if(/^(BUTTON|INPUT)$/.test(e.tagName)){const r=e.getBoundingClientRect();if(r.width&&(r.left<-0.5||r.right>w+0.5))out.push((e.id||e.dataset.act||e.className)+' '+Math.round(r.left)+'-'+Math.round(r.right))}}
      for(const e of document.querySelectorAll('.btn,.lang-option,.status-chip,.field-label>span,.conn-drawer-title,.lang-title,.skill-title,.state-title,.setup-title,.transfer-summary-label,.menu-item,.col-sort-btn,.file-col-time,.drop-folder-tag,.crumb-btn[data-path=""] span')){if(!e.offsetParent||e.classList.contains('is-loading'))continue;
        if(e.scrollWidth>e.clientWidth+1&&e.clientWidth>0&&getComputedStyle(e).display!=='inline')out.push('字没显示全 '+e.textContent.trim().slice(0,30));
        if(/btn-xs|btn-sm|lang-option/.test(e.className)&&e.offsetHeight>34)out.push('按钮折行 '+e.textContent.trim())}
      return out.slice(0,4).join('；')})()`)
    expect(bad === '', `${lang}${name} 宽 ${x} 溢出：${bad}`)
  }
  await size(w, h)
}
const VERSION = `v${JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../orca-plugin.json'), 'utf8')).version}`
/** 每张图上都要看得到完整的版本号：和清单一致、没被截断或挡住、对比够。 */
async function versionSeen(name: string, want: string) {
  const bad = await ev(`(()=>{const all=document.querySelectorAll('.app-version'),e=all[0],out=[];if(all.length!==1)return '有 '+all.length+' 处';
    if(e.textContent!==${JSON.stringify(want)})out.push('写的是 '+e.textContent);
    const r=e.getBoundingClientRect(),b=e.previousElementSibling,n=b.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);
    if(r.left<0||r.right>innerWidth||r.top<0||r.bottom>innerHeight||e.scrollWidth>Math.ceil(r.width)||r.height>20)out.push('没显示全');
    for(let p=e.parentElement;p&&p.id!=='panel';p=p.parentElement){const q=p.getBoundingClientRect();if(q.width&&r.right>q.right+0.5)out.push('超出 '+p.className)}
    if(!['共享空间','Shared Space'].includes(b.textContent))out.push('前面不是插件名，是 '+b.textContent);
    if(document.querySelector('.conn-bar').offsetHeight>52)out.push('顶部条变高了');
    if(!hit||!e.contains(hit))out.push('被挡住');
    if(n.right>r.left+0.5||n.width<12)out.push('和名字挤在一起');
    const L=c=>{const v=c.match(/[\\d.]+/g).slice(0,3).map(x=>{x/=255;return x<=.03928?x/12.92:((x+.055)/1.055)**2.4});return .2126*v[0]+.7152*v[1]+.0722*v[2]};
    const [x,y]=[L(getComputedStyle(e).color),L(getComputedStyle(document.querySelector('.conn-bar')).backgroundColor)].sort((a,b)=>b-a);if((x+.05)/(y+.05)<4.5)out.push('对比不够 '+((x+.05)/(y+.05)).toFixed(2));
    return out.join('；')})()`)
  expect(bad === '', `${name} 宽 ${width} 高 ${tall} 版本号：${bad}`)
}
/** 底部提示不能盖住卡片、确认条、传输条和底部一行的字；没地方放就要收起来。 */
async function toastClear(name: string) {
  const hit = await ev(`(()=>{const t=document.getElementById('toast');if(!t.classList.contains('show')||t.classList.contains('held'))return '';const a=t.getBoundingClientRect();
    if(a.left<0||a.right>innerWidth||a.top<0)return '自己出了面板';
    for(const e of document.querySelectorAll('.conflict-card,.inline-confirm-bar,.inline-edit-row,.transfer-dock,#summary,.state-card .btn,.conn-drawer-foot')){const r=e.getBoundingClientRect();
      if(r.height&&a.left<r.right&&a.right>r.left&&a.top<r.bottom-0.5&&a.bottom>r.top+0.5)return e.id||e.className}return ''})()`)
  expect(hit === '', `${name} 宽 ${width} 高 ${tall} 底部提示盖住了：${hit}`)
}
async function shot(name: string, o: { widths?: number[]; dark?: boolean; fit?: boolean; version?: string } = {}) {
  const w = width
  for (const x of o.widths ?? [349]) {
    if (x !== width) await size(x)
    for (const t of o.dark === false ? ['light'] : ['light', 'dark']) {
      await theme(t)
      await sleep(260)
      await toastClear(name)
      await versionSeen(name, o.version ?? VERSION)
      const { data } = await b.send('Page.captureScreenshot', { format: 'png' })
      fs.writeFileSync(path.join(OUT, `${name}-${x}-${t}.png`), Buffer.from(data, 'base64'))
    }
  }
  await theme('light')
  if (w !== width) await size(w)
  if (o.fit !== false) await fits(name)
  console.log('✓', name)
}

const good = { endpoint: wire.endpoint, bucket: T, accessKey: who.accessKey, secret: who.secretKey }
const secretLeaks = async (where: string) => expect(!(await ev(`document.documentElement.outerHTML.includes(${JSON.stringify(who.secretKey)})`)), `页面里出现了私有密钥：${where}`)

/** 直接填好连上，给不测填写的那几份用。 */
async function connect() {
  await size(349)
  await open()
  await until('填写页', text('填好下面 4 项'))
  await fill(good)
  await key('Enter')
  await until('连上', text('说明.docx'))
  await sleep(2400)
}

const UPLOAD_TIP = '传大文件请点这里，全速上传；拖拽上传会限速'
const tipOn = `document.getElementById('tooltip').classList.contains('show')`
/** 上传按钮的提示：文字对、整个在面板里、不挡按钮、对比够、读屏读得到。 */
async function uploadTip(sel: string, where: string) {
  for (const t of ['light', 'dark']) {
    await theme(t)
    await sleep(180)
    const bad = await ev(`(()=>{const t=document.getElementById('tooltip'),b=[...document.querySelectorAll('${sel}')].find(e=>e.offsetParent),out=[];
      if(!t.classList.contains('show'))return '没有出现';
      if(t.textContent!=='${UPLOAD_TIP}')out.push('文字是 '+t.textContent);
      const a=t.getBoundingClientRect(),r=b.getBoundingClientRect(),p=document.getElementById('panel').getBoundingClientRect();
      if(a.left<p.left+7.5||a.right>p.right-7.5||a.top<p.top||a.bottom>p.bottom)out.push('超出面板');
      if(a.width<150)out.push('挤成了窄条 '+a.width);
      if(a.left<r.right&&a.right>r.left&&a.top<r.bottom&&a.bottom>r.top)out.push('挡住按钮');
      const L=c=>{const v=c.match(/[\\d.]+/g).slice(0,3).map(x=>{x/=255;return x<=.03928?x/12.92:((x+.055)/1.055)**2.4});return .2126*v[0]+.7152*v[1]+.0722*v[2]};
      const s=getComputedStyle(t),[x,y]=[L(s.color),L(s.backgroundColor)].sort((m,n)=>n-m);if((x+.05)/(y+.05)<4.5)out.push('对比不够');
      if(document.getElementById(b.getAttribute('aria-describedby'))?.textContent!=='${UPLOAD_TIP}')out.push('读屏读不到');
      if(b.title)out.push('还有浏览器自带的提示');
      return out.join('；')})()`)
    expect(bad === '', `${where} 宽 ${width} 高 ${tall} ${t} 上传提示：${bad}`)
  }
  await theme('light')
}
const hover = async (sel: string) => { await away(); const [x, y] = await at(sel); await mouse('mouseMoved', x, y); await sleep(160) }

async function part1() {
  await size(349)
  await open()

  // ---------- 填写 ----------
  await until('填写页', text('填好下面 4 项'))
  await shot('01-填写', { widths: WIDTHS })
  await click('#submitBtn')
  expect(await ev(`${text('还没填：地址、存储桶、访问密钥、私有密钥')} && document.activeElement.id==='f-endpoint'`), '空着提交要说缺什么，并停在第一个')
  await shot('02-没填全')
  await click('[data-act="toggle-adv"]')
  await shot('03-更多选项', { widths: WIDTHS })
  await click('[data-act="toggle-adv"]')

  await fill({ ...good, endpoint: muteUrl })
  await click('#submitBtn')
  await until('检查中', text('正在检查连接'))
  await shot('04-检查中')
  await open()
  await until('草稿', `document.querySelector('#f-bucket')?.value===${JSON.stringify(T)}`)
  expect(await ev(`document.querySelector('#f-secret').value===''`), '重开后填过的内容还在，但私有密钥不留')

  const wrong: [string, object, string][] = [
    ['05-地址写法不对', { ...good, endpoint: 'files.example.com' }, '地址写法不对'],
    ['06-没有服务', { ...good, endpoint: 'http://127.0.0.1:9' }, '没有服务'],
    ['07-不是存储', { ...good, endpoint: webUrl }, '不是存储服务'],
    ['08-密钥不对', { ...good, secret: 'wrong-secret-value' }, '访问密钥或私有密钥不对'],
    ['09-找不到桶', { ...good, bucket: 'no-such-bucket' }, '找不到存储桶「no-such-bucket」']
  ]
  for (const [name, v, says] of wrong) {
    await fill(v)
    await click('#submitBtn')
    await until(says, text(says), 25_000)
    await shot(name, { dark: name.startsWith('08') })
  }
  await fill(good)
  await key('Enter')
  await until('连上', text('说明.docx'))
  expect(await ev(text('已连上共享空间')), '连上后要有提示')
  await secretLeaks('刚连上')

  // ---------- 列表 ----------
  await sleep(2500)
  await away()
  await shot('10-文件列表', { widths: WIDTHS })
  const names = await ev(`[...document.querySelectorAll('.file-name')].map(e=>e.textContent)`) as string[]
  expect(names.indexOf('图2.png') < names.indexOf('图10.png'), '图2 要排在图10 前面')
  expect(names.includes('a&b <i>怪名字') && names.includes('封面 "引号" <b>.png'), '特殊字符要原样显示')
  expect(await ev(`[...document.querySelectorAll('button')].every(b=>b.innerText.trim()||b.getAttribute('aria-label'))`), '每个按钮都要有名字')
  await size(349, 320)
  await shot('11-很矮', { dark: false })
  await size(349, 700)

  await click('#sortBtn')
  await shot('12-排序菜单', { fit: false })
  await click('#menu [data-item="1"]')
  expect((await ev(`[...document.querySelectorAll('.file-row:not(.is-folder) .file-name')].map(e=>e.textContent)[0]`)) === '无后缀', '按大小从小到大')
  await click('#sortBtn'); await click('#menu [data-item="1"]')
  expect((await ev(`document.querySelector('.file-row:not(.is-folder) .file-name').textContent`) as string).startsWith('宣传册'), '再点一次反过来')
  await size(858)
  await click('[data-sort="name"]')
  expect(await ev(`document.querySelector('[data-sort="name"]').classList.contains('active')`), '宽的时候能点列头排序')
  await size(349)

  await ev(`${row('说明.docx')}.closest('.file-row').dataset.t='1'`)
  await click('[data-t="1"] [data-act="row-menu"]')
  expect(await ev(`(()=>{const m=document.getElementById('menu').getBoundingClientRect(),r=document.querySelector('.is-focused').getBoundingClientRect();return Math.abs(m.top-r.bottom)<20||Math.abs(m.bottom-r.top)<20})()`), '菜单要挨着点的那一行')
  await shot('13-文件菜单', { fit: false })
  await key('Escape')
  expect(await ev(`!document.querySelector('#menu.open') && document.activeElement.id==='wrap'`), 'Esc 关菜单并回到列表')
  await ev(`navigator.clipboard.writeText=async(t)=>{window.__copied=t}`)
  await ev(`${row('说明.docx')}.closest('.file-row').dataset.t='1'`)
  await click('[data-t="1"] [data-act="copy-path"]')
  expect((await ev('window.__copied')) === `${T}/说明.docx`, '复制路径')
  await shot('14-复制路径', { dark: false, fit: false })

  await sleep(2400)
  await type('#filterInput', '图')
  expect(await ev(`${text('匹配 3 项')}`), '筛选结果数：' + await ev(`document.getElementById('summary').innerText`))
  await shot('15-筛选', { widths: [219, 349, 858] })
  await type('#filterInput', '没有这个')
  await shot('16-没有匹配')
  await click('#state [data-act="clear-filter"]')
  expect(await ev(text('说明.docx')), '清空筛选后恢复')

  // 中文输入法：选字期间不筛选，也不重画输入框
  await ev(`(()=>{window.__box=document.getElementById('filterInput');__box.focus()})()`)
  await b.send('Input.imeSetComposition', { text: 'tu', selectionStart: 2, selectionEnd: 2 })
  await ev(`orca.plugin.request('conn.get').then(a=>__emit('conn.changed',{...a.state,version:a.version}))`)
  expect(await ev(text('说明.docx')), '拼音还没选字时不筛选')
  await b.send('Input.insertText', { text: '图' })
  await sleep(80)
  expect(await ev(`__box===document.getElementById('filterInput') && __box.value==='图' && !${row('说明.docx')}`), '选完字才筛选')
  await key('Escape')

  // ---------- 键盘 ----------
  await ev(`document.getElementById('wrap').focus()`)
  await key('ArrowDown'); await key('ArrowDown')
  expect(await ev(`document.querySelector('.is-focused')?.dataset.idx==='1'`), '方向键移动')
  await away()
  await shot('17-键盘焦点', { fit: false })
  await key('/')
  expect(await ev(`document.activeElement.id==='filterInput' && document.activeElement.value===''`), '/ 跳到筛选')
  await key('Escape')

  // ---------- 进出文件夹 ----------
  await openRow('产品图'); await openRow('a'); await openRow('b'); await openRow('c')
  await until('最里面', text('最里面.txt'))
  await away()
  await shot('18-深层路径', { widths: WIDTHS })
  await key('Backspace')
  await until('回到 b', row('c'))
  await size(219)
  await click('.crumb-narrow-back [aria-label="返回上一级"]')
  await until('回到 a', row('b'))
  await size(349)
  await open()
  await until('重开后还在 a', `${row('b')} && ${text('全部文件')}`)
  await click('.crumbs-full [data-path=""]')
  await openRow('空文件夹')
  await until('空', text('这个文件夹是空的'))
  await shot('19-空文件夹')
  const emptyBtn = '#state [data-act="upload-menu"]'
  for (const w of WIDTHS) { await size(w); await hover(emptyBtn); await uploadTip(emptyBtn, '空文件夹') }
  for (const w of WIDTHS) { await size(w); await hover(emptyBtn); await shot('94-空文件夹上传提示', { widths: [w], fit: false }); expect(await ev(tipOn), `截图里有提示 ${w}`) }
  await size(349)
  await click(emptyBtn)
  expect(!(await ev(tipOn)) && await ev(`!!document.querySelector('#menu.open')`), '空文件夹里点开菜单，提示收起')
  await key('Escape')
  await away()
  await click('.state-card [data-act="up"]')
  await openRow('a&b <i>怪名字')
  await until('怪名字里', row('x'))
  await click('.crumbs-full [data-path=""]')

}

async function part2() {
  await connect()
  // ---------- 很多文件 ----------
  await ev(`window.__fault=async(n)=>{if(n==='files.list')await new Promise(r=>window.__go=r)}`)
  await openRow('很多文件')
  await until('骨架', `document.querySelector('.skel-row')`)
  await away()
  await shot('20-读取中', { fit: false })
  await ev(`window.__fault=null;window.__go()`)
  await until('第一页', text('照片-0000.jpg'))
  await until('有数', text('已加载 1,000 项'))
  await shot('21-很多文件')
  expect(await ev(`document.querySelectorAll('.file-row').length<60`), '只画看得见的行')
  // 一直滚到底；中途插进来的文件夹不能让正在看的行跳走
  for (let i = 0; i < 60 && !(await ev(text('共 2,440 项'))); i++) { await ev(`document.getElementById('wrap').scrollTop=1e9`); await sleep(80) }
  expect(await ev(text('共 2,440 项')), '滚到底能取完')
  await ev(`document.getElementById('wrap').scrollTop=1e9`)
  await sleep(80)
  const last = await ev(`(()=>{const r=[...document.querySelectorAll('.file-row')].at(-1),w=document.getElementById('wrap').getBoundingClientRect(),q=r.getBoundingClientRect();return [r.innerText.split('\\n')[0],q.bottom<=w.bottom+1&&q.bottom>w.bottom-40]})()`)
  expect(last[0] === '照片-2399.jpg' && last[1], `最后一行要完整露出来：${last}`)
  await type('#filterInput', '1234')
  expect(await ev(text('匹配 1 项（共 2,440 项）')), '在全部内容里筛选')
  await key('Escape')
  await open()
  await until('重开', text('已加载 1,000 项'))
  await ev(`window.__n=0;window.__fault=async(n)=>{if(n==='files.list'&&++window.__n>1)await new Promise(r=>window.__go=r)}`)
  await type('#filterInput', '资料')
  await until('正在筛选', text('正在筛选'))
  await shot('22-正在筛选', { fit: false })
  await ev(`window.__fault=null;window.__go()`)
  await until('筛完', text('匹配 40 项'))
  await key('Escape')
  await open()
  await until('重开', text('已加载 1,000 项'))
  await ev(`window.__fault=async(n,i)=>n==='files.list'&&i.token?{ok:false,rev:i.rev,fail:{kind:'unknown'}}:null`)
  await ev(`document.getElementById('wrap').scrollTop=1e9`)
  await until('后面没取到', text('后面的没取到'))
  await shot('23-后面没取到', { dark: false })
  await ev(`window.__k=0;window.__fault=async(n,i)=>{if(n==='files.list'&&!window.__k++)throw Object.assign(new Error('rate_limited'),{code:'rate_limited',retryAfterMs:200})}`)
  await click('#summary [data-act="more"]')
  await until('限流后自己接着取', text('已加载 2,000 项'))
  await ev(`window.__fault=null`)
  await click('.crumbs-full [data-path=""]')
  await until('回到最上层', text('说明.docx'))

  // ---------- 打不开的文件夹 ----------
  await ev(`window.__fault=async(n,i)=>n==='files.list'&&i.path?{ok:false,rev:i.rev,fail:{kind:'denied'}}:null`)
  await openRow('合同与报价')
  await until('没权限', text('没有权限打开这个文件夹'))
  await shot('24-没有权限')
  await click('.state-card [data-act="up"]')
  await until('回来', text('说明.docx'))
  await ev(`window.__fault=async(n,i)=>n==='files.list'&&i.path?{ok:false,rev:i.rev,fail:{kind:'unknown'}}:null`)
  await openRow('合同与报价')
  await until('打不开', text('没能打开这个文件夹'))
  await shot('25-打不开', { dark: false })
  await ev(`window.__fault=null`)
  await click('.state-card [data-act="reload"]')
  await until('重试成功', text('2026 年度采购合同.pdf'))
  await click('.crumbs-full [data-path=""]')

  // ---------- 断开 ----------
  await click('.conn-actions [aria-label="连接设置"]')
  await click('[data-act="ask-disconnect"]')
  await shot('37-确认断开', { widths: [219, 349, 858] })
  await click('.inline-confirm-btns [data-act="disconnect"]')
  await until('断开', text('填好下面 4 项'))
  expect(await ev(`document.querySelector('#f-endpoint').value===''`) && app.vault.size === 0, '断开后设置和密钥都清掉')

  // ---------- 后台没启动 ----------
  await b.send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(window,'__fault',{set(){},get:()=>async()=>{throw Object.assign(new Error('x'),{code:'unavailable'})}})` })
  await open()
  await until('后台没启动', text('后台没有启动'))
  await shot('38-后台没启动', { widths: WIDTHS, version: 'v?' })
}

async function part3() {
  await connect()
  // ---------- 改设置 ----------
  await click('.conn-actions [aria-label="连接设置"]')
  await away()
  await shot('26-改设置', { widths: WIDTHS })
  await secretLeaks('改设置')
  await click('[data-act="replace-secret"]')
  await click('[data-act="toggle-adv"]')
  await shot('27-换密钥', { dark: false })
  await click('[data-act="keep-secret"]')
  await fill({ bucket: 'no-such-bucket' })
  await click('#submitBtn')
  await until('没生效', text('新设置没有生效'))
  await sleep(300)
  expect(await ev(`(()=>{const r=document.querySelector('.conn-drawer').getBoundingClientRect(),f=document.querySelector('#files').getBoundingClientRect();return Math.abs(f.top-r.bottom)<2})()`), '抽屉和列表之间不能空一块')
  expect(await ev(`(()=>{const d=document.querySelector('.conn-drawer').getBoundingClientRect(),f=document.querySelector('.conn-drawer-foot').getBoundingClientRect();return Math.abs(d.bottom-f.bottom)<2})()`), '保存按钮要一直贴在抽屉底部')
  await shot('28-新设置没生效', { widths: [219, 349, 858] })
  expect(await ev(`!!${row('产品图')}`), '新设置不对时原来的列表还在')
  await click('.conn-drawer-foot-right [data-act="close-drawer"]')
  await openRow('视频素材')
  await until('原来的连接还能用', text('开箱.mp4'))
  await click('.conn-actions [aria-label="连接设置"]')
  await fill({ bucket: 'blank-space' })
  await click('#submitBtn')
  await until('换成空桶', text('这里还没有文件'))
  expect(await ev(text('新设置已立即生效')), '改完要有提示')
  expect(await ev(`document.querySelector('.conn-name').textContent==='blank-space'`), '没起名字时，换桶后名字跟着换')
  await shot('29-空桶', { dark: false })
  await click('.conn-actions [aria-label="连接设置"]')
  await click('[data-act="toggle-adv"]')
  await type('#f-name', '市场资料库')
  await fill({ bucket: T, startFolder: '产品图' })
  await click('#submitBtn')
  await until('起始文件夹', text('主图.png'))
  await ev(`navigator.clipboard.writeText=async(t)=>{window.__copied=t}`)
  await ev(`${row('主图.png')}.closest('.file-row').dataset.t='1'`)
  await click('[data-t="1"] [data-act="copy-path"]')
  expect((await ev('window.__copied')) === `${T}/产品图/主图.png`, '路径要带上起始文件夹')
  await click('.conn-actions [aria-label="连接设置"]')
  await fill({ startFolder: '' })
  await click('#submitBtn')
  await until('去掉起始文件夹', text('说明.docx'))

  // ---------- 断网 ----------
  await sleep(2400)
  await wire.off()
  await click('.crumbs-full .current')
  await until('重连中', text('正在自动重连'), 40_000)
  await until('旧内容', text('断网前的内容'), 40_000)
  await away()
  await shot('30-断网', { widths: WIDTHS })
  await openRow('视频素材')
  await until('没看过的文件夹', `${text('没能打开这个文件夹')} || ${text('开箱.mp4')}`, 60_000)
  await wire.on()
  await until('自动连回', `!${text('正在自动重连')}`, 60_000)
  await until('自动打开', text('开箱.mp4'), 20_000)
  await click('.crumbs-full [data-path=""]')
  await until('回到最上层', text('说明.docx'))
  await wire.off()
  app.restart()
  await open()
  await until('一开始就连不上', `${text('网络已断开')} && document.querySelector('.state-card')`, 60_000)
  await shot('31-连不上', { widths: WIDTHS })
  await wire.on()
  await click('.state-card [data-act="retry"]')
  await until('重试连上', text('说明.docx'), 30_000)

  // ---------- 桶没了、密钥没了 ----------
  await click('.conn-actions [aria-label="连接设置"]')
  await fill({ bucket: 'gone-soon' })
  await click('#submitBtn')
  await until('换桶', text('这里还没有文件'))
  await call(who, 'DELETE', `/${encodeKey('gone-soon')}`)
  await click('.crumbs-full .current')
  await until('桶没了', text('找不到存储桶「gone-soon」'), 30_000)
  await shot('32-桶没了')
  await click('.state-card [data-act="open-drawer"]')
  await shot('33-桶没了改设置', { dark: false })
  await fill({ bucket: T })
  await click('#submitBtn')
  await until('改好', text('说明.docx'))
  app.vault.clear()
  app.restart()
  await open()
  await until('缺密钥', text('重新填写私有密钥就能接着用'))
  await shot('34-缺密钥')
  await fill({ secret: who.secretKey })
  await click('#submitBtn')
  await until('补上密钥', text('说明.docx'))

  // ---------- 不能加密保存 ----------
  app.restart({ protection: 'unavailable' })
  await open()
  await until('重新读', `${text('说明.docx')} || ${text('私有密钥')}`)
  if (await ev(text('说明.docx'))) await click('.conn-actions [aria-label="连接设置"]')
  if (await ev(`!!document.querySelector('[data-act="replace-secret"]')`)) await click('[data-act="replace-secret"]')
  await fill({ secret: who.secretKey })
  await click('#submitBtn')
  await until('仅本次有效', text('密钥仅本次有效'))
  await sleep(2400)
  await shot('35-密钥仅本次有效', { widths: [219, 349, 858] })
  await click('[data-act="dismiss-key"]')
  await open()
  await until('再打开', text('说明.docx'))
  expect(!(await ev(text('密钥仅本次有效'))), '关掉的提示重开后不再出现')

}

/** 真的把磁盘上的文件拖进来。只停住不松手时 drop 填 false。 */
async function drag(sel: string, files: string[], drop = true) {
  const [x, y] = await at(sel)
  const data = { items: [], files, dragOperationsMask: 1 }
  for (const type of ['dragEnter', 'dragOver', 'dragOver', ...(drop ? ['drop'] : [])]) await b.send('Input.dispatchDragEvent', { type, x, y, data })
  await sleep(60)
}
const local = (name: string, body: Buffer | string) => { const f = path.join(tmp, 'src', name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f }
const same = async (key: string, body: Buffer) => { const r = await call(who, 'GET', `/${T}/${encodeKey(key)}`); return r.ok && Buffer.from(await r.arrayBuffer()).equals(body) }

const makeTree = () => {
  const tree = new Map<string, Buffer>()
  for (let i = 0; i < 300; i++) tree.set(`一批素材/${i % 6}/图 ${i}.png`, randomBytes(60_000 + i))
  for (const [k, v] of tree) local(k, v)
  fs.mkdirSync(path.join(tmp, 'src/一批素材/空的'))
  return tree
}

async function part4() {
  await connect()
  // ---------- 上传按钮的提示 ----------
  for (const w of WIDTHS) {
    await size(w)
    await hover('#uploadBtn')
    await uploadTip('#uploadBtn', '工具栏')
  }
  await size(349, 200)
  await hover('#uploadBtn')
  await uploadTip('#uploadBtn', '很矮的窗口')
  await size(349, 700)
  for (const w of WIDTHS) { await size(w); await hover('#uploadBtn'); await shot('93-上传提示', { widths: [w], fit: false }); expect(await ev(tipOn), `截图里有提示 ${w}`) }
  await size(349)
  await hover('#uploadBtn')
  await key('Escape')
  expect(!(await ev(tipOn)), 'Esc 关掉提示')
  const [ux, uy] = await at('#uploadBtn')
  await mouse('mouseMoved', ux - 14, uy); await mouse('mouseMoved', ux + 12, uy); await sleep(60)
  expect(!(await ev(tipOn)), '关掉以后，鼠标还在按钮上晃不会又出来')
  await hover('#uploadBtn')
  expect(await ev(tipOn), '移开再回来，提示又有了')
  await click('#uploadBtn')
  expect(!(await ev(tipOn)) && await ev(`!!document.querySelector('#menu.open')`), '点开菜单，提示收起')
  await mouse('mouseMoved', ux - 14, uy); await sleep(60)
  expect(!(await ev(tipOn)), '菜单开着时提示不出来')
  await key('Escape')
  await away()
  expect(await ev(`document.activeElement.id==='uploadBtn'`) && !(await ev(tipOn)), '鼠标点过、菜单关了，留下的焦点不带出提示')
  await ev(`(document.activeElement.blur(),document.getElementById('uploadBtn').focus())`)
  expect(!(await ev(tipOn)), '从选择窗口回来，焦点自动还给按钮，不带出提示')
  await ev(`document.activeElement.blur()`)
  for (let i = 0; i < 12 && !(await ev(`document.activeElement.id==='uploadBtn'`)); i++) await key('Tab')
  await sleep(160)
  await uploadTip('#uploadBtn', '用 Tab 走到')
  await key('Enter')
  expect(!(await ev(tipOn)) && await ev(`!!document.querySelector('#menu.open')`), '回车打开菜单，提示收起')
  await key('Escape')
  await key('Tab')
  expect((await ev(`document.getElementById('tooltip').textContent`)) !== UPLOAD_TIP, '焦点走开，提示换掉')
  await ev(`document.activeElement.blur()`)
  // ---------- 上传菜单、选择窗口 ----------
  await click('#uploadBtn')
  await shot('40-上传菜单', { fit: false })
  const picked = randomBytes(300_000)
  fs.writeFileSync(pickList, `${local('选出来的 表格.xlsx', picked)}\n`)
  await click('#menu [data-item="0"]')
  await until('传完提示', text('已上传：选出来的 表格.xlsx'))
  await until('列表自己多出来', row('选出来的 表格.xlsx'))
  expect(await same('选出来的 表格.xlsx', picked), '选择窗口上传的内容一致')
  expect(await ev(text('已完成 1 项')), '停靠条写已完成')
  await away()
  await shot('41-传完', { widths: WIDTHS })

  // ---------- 拖入 ----------
  const small = local('拖进来 1.txt', '你好')
  await drag('#summary', [small], false)
  await until('拖放提示', text('松开上传到「全部文件」'))
  await shot('42-拖到列表上', { widths: [219, 349, 858], fit: false })
  await ev(`${row('产品图')}.closest('.file-row').dataset.t='1'`)
  await drag('[data-t="1"]', [small], false)
  await until('文件夹高亮', text('传进此文件夹'))
  await shot('43-拖到文件夹上', { widths: [219, 349, 858], fit: false })
  await ev(`${row('产品图')}.closest('.file-row').dataset.t='1'`)
  await drag('[data-t="1"]', [small])
  await until('传进文件夹', text('已上传：拖进来 1.txt'))
  expect(await same('产品图/拖进来 1.txt', Buffer.from('你好')), '传进了拖到的那个文件夹')

  // 接近 20 MB 的文件夹，几百个文件
  const tree = makeTree()
  const began = Date.now()
  await drag('#summary', [path.join(tmp, 'src/一批素材')])
  await until('正在读取', text('正在读取，请先别切走'))
  await away()
  await click('.transfer-summary')
  await shot('44-正在读取', { widths: [219, 349, 858] })
  expect(!(await ev(text('切换标签不中断'))), '没读完时不能说切换标签不中断')
  await click('.crumbs-full .current')
  const asked = Date.now()
  await openRow('产品图')
  await until('交接时照样能浏览', row('拖进来 1.txt'))
  expect(Date.now() - asked < 3_000, `交接时打开文件夹用了 ${Date.now() - asked} 毫秒`)
  await until('整批传完', text('已上传：一批素材'), 60_000)
  console.log(`  交接并上传 ${(300 * 60_150 / 2 ** 20).toFixed(1)} MB、300 个文件：${Date.now() - began} 毫秒，被限流 ${await ev('window.__refused')} 次`)
  await click('.crumbs-full [data-path=""]')
  let wrong = 0
  for (const [k, v] of tree) if (!(await same(k, v))) wrong++
  expect(wrong === 0, `拖入的文件夹有 ${wrong} 个不一致`)

  // ---------- 重名 ----------
  const twice = ['封面 "引号" <b>.png', '说明.docx', '无后缀'].map((n) => local(`重/${n}`, `新的 ${n}`))
  await until('回到最上层', text('说明.docx'))
  await drag('#summary', twice)
  await until('重名卡', text('已有同名文件'))
  await sleep(300)
  await away()
  await shot('45-重名', { widths: WIDTHS })
  await size(349, 360)
  expect(await ev(`(()=>{const c=document.querySelector('.conflict-card').getBoundingClientRect(),b=document.querySelector('[data-how="skip"]').getBoundingClientRect();return c.height>150&&b.bottom<=innerHeight&&b.bottom<=c.bottom})()`), '窗口很矮时重名卡的按钮也要露出来')
  await shot('46-重名很矮', { dark: false, fit: false })
  await size(349, 700)
  const asking = () => ev(`document.querySelector('.conflict-filename').textContent`)
  const first = await asking() as string
  await click('[data-how="both"]')
  await until('换下一个', `document.querySelector('.conflict-filename')?.textContent!==${JSON.stringify(first)}`)
  const second = await asking() as string
  await click('#conflictAll')
  await click('[data-how="replace"]')
  await until('卡片收起', `!document.querySelector('.conflict-card')`)
  await until('传完', `!document.querySelector('.transfer-summary .spinner')`)
  const numbered = first.includes('.') ? first.replace(/(\.[^.]+)$/, ' (2)$1') : `${first} (2)`
  await until('两个都留', row(numbered))
  expect(await same(second, Buffer.from(`新的 ${second}`)), '替换后是新的内容')

}

/** 和 AI 一样，用技能里的脚本传。 */
const byAi = (to: string, file: string) => new Promise<void>((ok) => {
  execFile('sh', [path.join(import.meta.dirname, '../skills/orca-shared-space/scripts/shared-space.sh'), 'upload', '--to', to, file], (e, out, err) => {
    expect(!e, `AI 传到「${to}」没成：${out}${err}`)
    ok()
  })
})
/** 一行在画面里的高低。 */
const topOn = (name: string) => ev(`${row(name)}?.closest('.file-row').getBoundingClientRect().top ?? null`) as Promise<number | null>
const scrolled = () => ev(`document.getElementById('wrap').scrollTop`) as Promise<number>

/** AI 往下面的新文件夹里传，停在上层的面板要自己多出这个文件夹，手上的事不受影响。 */
async function part11() {
  await connect()
  const file = local('AI 传的.txt', '你好')
  await until('最上层', row('录音.m4a'))
  await size(349, 420)

  // 停在最上面：直接看得到
  await ev(`document.getElementById('wrap').scrollTop=0`)
  await byAi('AI 一/里层', file)
  await until('最上层多出文件夹', row('AI 一'))
  expect(await scrolled() === 0, '停在最上面时不滚动')

  // 选着东西、滚到文件那一段
  await tag('录音.m4a')
  await click('[data-t="1"] .file-main', 'left', 2)
  await until('选中', `document.querySelectorAll('.file-row[aria-selected="true"], .file-row.is-selected, .file-row.selected').length===1`)
  const rowsNow = () => ev(`Number(document.getElementById('wrap').getAttribute('aria-rowcount'))`) as Promise<number>
  const many = await rowsNow()
  let before = await topOn('录音.m4a')
  const chosen = `document.getElementById('selectBar').innerText+document.getElementById('wrap').getAttribute('aria-activedescendant').replace(/\\d+/,'')`
  const bar = await ev(chosen)
  const at = `document.getElementById(document.getElementById('wrap').getAttribute('aria-activedescendant'))?.querySelector('.file-name').textContent`
  const on = await ev(at)
  await byAi('AI 二', file)
  await sleep(1_500)
  expect(await rowsNow() === many + 1, '选着东西时也多出来')
  expect(await ev(chosen) === bar && await ev(at) === on && on === '录音.m4a', `选择变了：${await ev(at)}`)
  expect(Math.abs((await topOn('录音.m4a') ?? 1e9) - before!) < 1, `选着的那一行挪了：${before} → ${await topOn('录音.m4a')}`)
  await key('Escape')

  // 正在改名，名字打到一半
  await rowMenuOf('录音.m4a', -1)
  await key('Escape')
  await ev(`document.getElementById('wrap').focus()`)
  await key('F2')
  await until('改名框', `document.activeElement.id==='editInput'`)
  await type('#editInput', '打到一半')
  const box = () => ev(`document.getElementById('editInput').getBoundingClientRect().top`) as Promise<number>
  before = await box()
  await byAi('AI 三', file)
  await sleep(1_500)
  expect(await rowsNow() === many + 2, '改着名时也多出来')
  expect(await ev(`document.activeElement.id==='editInput' && document.activeElement.value==='打到一半'`), '改到一半的名字还在，焦点也在')
  expect(Math.abs(await box() - before!) < 1, `改名框挪了：${before} → ${await box()}`)
  await key('Escape')
  await ev(`document.getElementById('wrap').scrollTop=0`)
  await sleep(100)
  await until('另外两个也在', `${row('AI 二')} && ${row('AI 三')}`)

  // 滚在一堆文件夹中间，内容又不止一页
  await openRow('很多文件')
  await until('第一页', text('已加载 1,000 项'))
  await ev(`document.getElementById('wrap').scrollTop=500`)
  await sleep(200)
  const seen = await ev(`[...document.querySelectorAll('.file-row')].find(e=>e.getBoundingClientRect().top>250).querySelector('.file-name').textContent`) as string
  before = await topOn(seen)
  await byAi('很多文件/AI 四/里层', file)
  await until('行数加一', `document.getElementById('wrap').getAttribute('aria-rowcount')==='1001'`)
  expect(Math.abs((await topOn(seen) ?? 1e9) - before!) < 1, `不止一页时，正在看的行挪了：${before} → ${await topOn(seen)}`)
  await byAi('很多文件', path.dirname(local('AI 五/x.txt', 'x')))
  await until('整个文件夹传进来也有', `document.getElementById('wrap').getAttribute('aria-rowcount')==='1002'`)
  expect(Math.abs((await topOn(seen) ?? 1e9) - before!) < 1, `传进文件夹后，正在看的行挪了：${before} → ${await topOn(seen)}`)
  await ev(`document.getElementById('wrap').scrollTop=0`)
  await until('在最前面', `${row('AI 四')} && ${row('AI 五')}`)
  await size(349, 700)
}

async function part6() {
  await connect()
  // ---------- 上传文件夹、太大 ----------
  const tree = makeTree()
  const small = local('小.txt', '你好')
  const picked = randomBytes(300_000)
  fs.writeFileSync(pickList, `${path.join(tmp, 'src/一批素材')}\n${local('选出来的 表格.xlsx', picked)}\n`)
  await click('#uploadBtn')
  await click('#menu [data-item="1"]')
  await until('文件夹传完', text('2 项都传完了'), 30_000)
  await until('列表自己多出来', row('一批素材'))
  const huge = local('大视频.mp4', Buffer.alloc(21 * 1024 * 1024))
  await ev(`window.__calls.length=0`)
  await drag('#summary', [huge])
  await until('太大', text('文件较大，请在窗口里选一次'))
  expect(!(await ev(`window.__calls.some(n=>n.startsWith('drop'))`)), '太大时不读内容')
  await shot('47-文件较大', { widths: [219, 349, 858] })
  await click('[data-act="big-close"]')
  await openRow('视频素材')
  await until('进文件夹', text('开箱.mp4'))
  await drag('#summary', [huge, path.join(tmp, 'src/一批素材')])
  await until('混着拖', text('文件和文件夹要分两次选'))
  await shot('48-混着拖', { widths: [219, 349, 858] })
  fs.writeFileSync(pickList, `${huge}\n`)
  await click('[data-act="big-pick"][data-folder="0"]')
  await until('大文件传完', text('已上传：大视频.mp4'))
  expect(await same('视频素材/大视频.mp4', fs.readFileSync(huge)), '目标文件夹不变')
  expect(await ev(text('选择文件夹')), '选完文件，还留着选文件夹')
  await key('Escape')
  await click('.crumbs-full [data-path=""]')
  await until('回到最上层', row('一批素材'))

  // ---------- 下载 ----------
  await ev(`${row('一批素材')}.closest('.file-row').dataset.t='1'`)
  await click('[data-t="1"] [data-act="row-menu"]')
  await shot('49-文件夹菜单', { fit: false })
  await click('#menu [data-item="1"]')
  await until('下完', text('已存到「下载」：一批素材'))
  let off = 0
  for (const [k, v] of tree) if (!fs.readFileSync(path.join(downloads, k)).equals(v)) off++
  expect(off === 0 && fs.existsSync(path.join(downloads, '一批素材/空的')), `下载的文件夹有 ${off} 个不一致`)
  await ev(`${row('选出来的 表格.xlsx')}.closest('.file-row').dataset.t='1'`)
  await size(560)
  await ev(`${row('选出来的 表格.xlsx')}.closest('.file-row').dataset.t='1'`)
  await click('[data-t="1"] [data-act="download"]')
  await until('下完', text('已存到「下载」：选出来的 表格.xlsx'))
  expect(fs.readFileSync(path.join(downloads, '选出来的 表格.xlsx')).equals(picked), '下载的文件一致')
  await size(349)

  // ---------- 交到一半面板被换掉 ----------
  await drag('#summary', [path.join(tmp, 'src/一批素材')])
  await until('正在读取', text('正在读取，请先别切走'))
  await open()
  await until('没读完', text('1 项传输失败'), 40_000)
  await click('.transfer-summary[aria-expanded="false"]').catch(() => undefined) // 失败时会自己展开
  await until('说清楚', text('没读完，请再拖一次'))
  expect(!(await ev(`!!document.querySelector('[data-act="retry-task"]')`)), '没读完的不能重试，只能再拖')
  await shot('50-没读完')
  await click('[data-act="remove-task"]')
  await until('移除', `!${text('没读完，请再拖一次')}`)
  await click('[data-act="clear-done"]')
  await until('清空后停靠条收起', `!document.querySelector('.transfer-dock')`)

  // ---------- 断网时 ----------
  await wire.off()
  await click('.crumbs-full .current')
  await until('重连中', text('正在自动重连'), 40_000)
  expect(await ev(`document.getElementById('uploadBtn').disabled`), '断网时不能点上传')
  await drag('#summary', [small])
  expect(await ev(text('连上共享空间后才能上传')), '断网时拖进来要说一声')
  await wire.on()
}

async function part5() {
  await connect()
  // 少见的状态用假数据摆出来，只看样子。
  const t = (id: string, status: string, over: object = {}) => ({ id, dir: 'up', kind: 'file', name: `${id}.mp4`, remote: '', target: '视频素材', status, bytes: 420e6, total: 1e9, files: 1, filesDone: 0, filesFailed: 0, links: 0, fail: null, failed: [], ...over })
  const put = async (tasks: object[], over: object = {}) => { await ev(`__emit('transfer.changed',${JSON.stringify({ tasks, conflicts: 0, conflict: null, picking: false, ...over })})`); await sleep(80) }
  const mix = [
    t('已传完的', 'done', { bytes: 1e9, filesDone: 1 }), t('素材', 'done', { kind: 'folder', name: '素材', dir: 'down', target: '素材 (2)', files: 340, filesDone: 340, links: 3 }),
    t('排队的', 'waiting', { bytes: 0 }), t('一个名字特别特别长的视频文件用来看看会不会把取消按钮挤出去', 'running'),
    t('多个', 'running', { kind: 'many', name: '照片 001.jpg', files: 1240, filesDone: 312 }), t('要清点', 'checking', { bytes: 0, total: 0, files: 0, kind: 'folder', name: '季度资料' }), t('下载的', 'running', { dir: 'down' })
  ]
  await put(mix)
  await sleep(2400)
  await away()
  await shot('51-传输中收起', { widths: WIDTHS })
  await click('.transfer-summary')
  await away()
  await shot('52-传输中展开', { widths: WIDTHS })
  expect(await ev(text('切换标签不中断')), '进了后台的可以说切换标签不中断')
  await size(349, 360)
  await shot('53-传输中很矮', { dark: false })
  await size(349, 700)
  // 进度一直在变时，按钮不能被换掉
  await ev(`window.__btn=document.querySelector('[data-act="cancel-task"]');document.getElementById('dockList').scrollTop=30`)
  await put(mix.map((x) => ({ ...x, bytes: 500e6 })))
  expect(await ev(`window.__btn.isConnected && document.getElementById('dockList').scrollTop===30`), '进度变化时按钮和滚动位置不动')

  await put([t('离线的', 'offline'), t('离线的二', 'offline', { dir: 'down' })])
  await shot('54-等网络')
  await put([t('等密钥', 'need-key')])
  await shot('55-等密钥', { dark: false })
  await put([t('重名的', 'ask', { bytes: 0 })], { conflicts: 1, conflict: { task: 'x', file: 0, name: '季度/一个很长很长的名字的同名文件-最终版-真的最终版.pptx', target: '', old: { size: 5e6, mtime: 1.7e12 }, new: { size: 6e6, mtime: Date.now() } } })
  await shot('56-只有一个重名', { widths: [219, 349] })
  const bad = (id: string, kind: string, over: object = {}) => t(id, 'failed', { fail: { kind }, filesFailed: 1, ...over })
  const kinds = ['auth', 'denied', 'no-space', 'source-gone', 'source-busy', 'source-locked', 'changing', 'gone', 'no-write', 'too-long', 'unread', 'server', 'tls', 'clock', 'bucket', 'not-s3', 'unknown']
  await put([...kinds.map((k) => bad(k, k, k === 'no-space' ? { dir: 'down', fail: { kind: k, short: 3.2e9 } } : {})), t('部分失败', 'failed', { kind: 'folder', name: '资料', files: 40, filesDone: 38, filesFailed: 2, failed: [{ name: '资料/坏.txt', fail: { kind: 'source-locked' } }] })])
  await until('自己展开', `document.querySelector('.transfer-drawer')`)
  expect(!(await ev(`/undefined|null|NaN|HTTP|S3/.test(document.getElementById('dock').innerText)`)), '失败原因说人话：' + await ev(`document.getElementById('dock').innerText`))
  await shot('57-各种失败', { widths: WIDTHS })
  await ev(`document.getElementById('dockList').scrollTop=1e6`)
  await shot('58-各种失败下半', { fit: false })
  await until('没有权限的提示', text('没有权限：无法上传到「视频素材」'))
  await click('[data-act="dismiss-denied"]')

  await put([t('一', 'running'), t('二', 'waiting')])
  await click('.conn-actions [aria-label="连接设置"]')
  await click('[data-act="ask-disconnect"]')
  expect(await ev(text('还有 2 个没传完，断开会取消它们')), '断开前说清楚还有几个没传完')
  await shot('59-还有没传完的', { widths: [219, 349, 858] })
}

const manageBar = (how: string) => `[data-act="manage"][data-how="${how}"]`
const tag = async (name: string) => { await until(name, row(name)); await ev(`document.querySelectorAll('[data-t]').forEach(e=>delete e.dataset.t);${row(name)}.closest('.file-row').dataset.t='1'`) }
const rowMenuOf = async (name: string, item: number) => { await tag(name); await click('[data-t="1"] [data-act="row-menu"]'); if (item >= 0) await click(`#menu [data-item="${item}"]`) }
const keysUnder = async (prefix: string) => ((await (await call(who, 'GET', `/${T}?list-type=2&prefix=${encodeURIComponent(prefix)}`)).text()).match(/<Key>[^<]*/g) ?? []).map((k) => k.slice(5))

async function part7() {
  await connect()
  // ---------- 新建 ----------
  await click('#newFolderBtn')
  expect(await ev(`(()=>{const e=document.activeElement;return e.id==='editInput'&&e.value==='新建文件夹'&&e.selectionStart===0&&e.selectionEnd===5})()`), '新建：名字填好并全选')
  await shot('60-新建文件夹', { widths: WIDTHS })
  await type('#editInput', '产品图')
  await key('Enter')
  await until('已有', text('已经有「产品图」了，请换个名字'))
  expect(await ev(`document.activeElement.id==='editInput' && document.activeElement.value==='产品图'`), '重名时留着让人改')
  await shot('61-名字已有', { widths: [219, 349] })
  for (const [bad, says] of [['a/b', '不能有斜杠'], [' a', '前后不能有空格'], ['', '请输入名字']] as const) {
    await type('#editInput', bad)
    await key('Enter')
    await until(says, text(says))
  }
  // 输入法选字时，列表刷新不能打断
  await ev(`(()=>{const e=document.getElementById('editInput');e.focus();e.select();window.__box=e})()`)
  await b.send('Input.imeSetComposition', { text: 'ziliao', selectionStart: 6, selectionEnd: 6 })
  await ev(`orca.plugin.request('conn.get').then(a=>{__emit('conn.changed',{...a.state,version:a.version});__emit('transfer.changed',a.transfers)})`)
  await b.send('Input.insertText', { text: '新 资料' })
  expect(await ev(`__box===document.getElementById('editInput') && __box.value==='新 资料'`), '输入法选字没有被打断')
  await key('Enter')
  await until('建好', row('新 资料'))
  expect((await keysUnder('新 资料')).join() === '新 资料/', '存储里真的有了')
  expect(await ev(`document.querySelector('.is-focused .file-name')?.textContent==='新 资料'`), '新文件夹被选中')
  await click('#newFolderBtn')
  await key('Escape')
  expect(!(await ev(`!!document.getElementById('editInput')`)), 'Esc 取消新建')
  await openRow('空文件夹')
  await until('空', text('这个文件夹是空的'))
  await click('.state-card [data-act="new-folder"]')
  await shot('62-空文件夹里新建', { widths: [219, 349] })
  await key('Enter')
  await until('建在里面', row('新建文件夹'))
  await click('.crumbs-full [data-path=""]')

  // ---------- 改名 ----------
  await tag('说明.docx')
  await click('[data-t="1"] .file-main')
  await ev(`document.getElementById('wrap').focus()`)
  await key('F2')
  expect(await ev(`(()=>{const e=document.activeElement;return e.id==='editInput'&&e.value==='说明.docx'&&e.selectionStart===0&&e.selectionEnd===2})()`), 'F2：只选中扩展名前面的')
  await shot('63-重命名', { widths: WIDTHS })
  await b.send('Input.insertText', { text: '说明 新版' })
  await ev(`orca.plugin.request('conn.get').then(a=>__emit('conn.changed',{...a.state,version:a.version}))`)
  await key('Enter')
  await until('改好', row('说明 新版.docx'))
  await until('提示', text('已重命名为「说明 新版.docx」'))
  expect(!(await ev(`!!${row('说明.docx')}`)) && await same('说明 新版.docx', Buffer.from('x'.repeat(48_000))) && (await keysUnder('说明.docx')).length === 0, '改名后内容一样，旧的没了')
  expect(await ev(`document.querySelector('.is-focused .file-name')?.textContent==='说明 新版.docx'`), '焦点跟着走')
  await rowMenuOf('说明 新版.docx', -1)
  await shot('64-文件菜单', { widths: [219, 349], fit: false })
  await key('Escape')
  await rowMenuOf('产品图', 4)
  await type('#editInput', '说明 新版.docx')
  await click('[data-act="edit-ok"]')
  await until('和文件同名也不行', text('已经有「说明 新版.docx」了'))
  await type('#editInput', '产品 图片')
  await key('Enter')
  await until('文件夹改好', row('产品 图片'))
  expect((await keysUnder('产品图')).length === 0 && (await keysUnder('产品 图片/')).length === 2, '文件夹里的都跟着走')
  // 正在里面看的时候，文件夹被改名：跟过去
  await openRow('产品 图片')
  await until('进去', row('主图.png'))
  await ev(`orca.plugin.request('conn.get').then(a=>orca.plugin.request('manage.rename',{rev:a.state.rev,path:'',item:{name:'产品 图片',folder:true},to:'产品图'}))`)
  await until('跟过去', `document.querySelector('#crumbs .current')?.textContent.trim()==='产品图' && ${row('主图.png')}`)
  await click('.crumbs-full [data-path=""]')

}

async function part9() {
  await connect()
  // ---------- 删除 ----------
  await tag('图2.png')
  await click('[data-t="1"] .file-main')
  await ev(`document.getElementById('wrap').focus()`)
  await key('Delete')
  await until('确认条', `document.querySelector('${manageBar('confirm')}')`)
  await sleep(300)
  expect(await ev(`document.activeElement.dataset.how==='cancel'`), '焦点停在「取消」上')
  expect(await ev(`(()=>{const a=document.querySelector('#row-'+${row('图2.png')}.closest('.file-row').dataset.idx).getBoundingClientRect(),c=document.querySelector('.inline-confirm-bar').getBoundingClientRect();return c.top>=a.bottom&&c.top-a.bottom<8})()`), '确认条紧跟在那一行下面')
  await shot('65-删除一个文件', { widths: WIDTHS })
  await key('Enter')
  await sleep(300)
  expect((await keysUnder('图2.png')).length === 1 && !(await ev(`!!document.querySelector('.inline-confirm-bar')`)), '按 Delete 再按回车，什么都不删')
  await key('Delete')
  await until('又问', `document.querySelector('${manageBar('confirm')}')`)
  await key('Escape')
  await sleep(200)
  expect((await keysUnder('图2.png')).length === 1 && !(await ev(`!!document.querySelector('.inline-confirm-bar')`)), 'Esc 取消')
  await key('Delete')
  await until('再问', `document.querySelector('${manageBar('confirm')}')`)
  await click(manageBar('confirm'))
  await until('删掉', `!${row('图2.png')}`)
  await until('提示', text('已删除「图2.png」'))
  expect((await keysUnder('图2.png')).length === 0 && (await keysUnder('图10.png')).length === 1, '只删了这一个')

  await rowMenuOf('产品图', 5)
  await until('文件夹先数清', text('里面有 2 个文件'))
  await shot('66-删除文件夹', { widths: WIDTHS })
  await putAll(who, T, [['产品图/刚放进来的.txt', '新']])
  await click(manageBar('confirm'))
  await until('说出新增的', text('确认以后新增或改过的 1 个没有动'))
  expect((await keysUnder('产品图')).join() === '产品图/刚放进来的.txt', '确认以后新放的没删')
  await shot('67-有新增的没动', { widths: WIDTHS })
  await click(manageBar('dismiss'))
  await until('收起', `!document.querySelector('.inline-confirm-bar')`)

  // ---------- 多选 ----------
  await tag('报价单.xlsx')
  await mouse('mouseMoved', ...(await at('[data-t="1"] .ft-slot')))
  await sleep(200)
  await shot('68-悬停出现勾选', { dark: false, fit: false })
  await tag('报价单.xlsx')
  await click('[data-t="1"] .ft-hover-check')
  await until('已选 1', text('已选 1 项'))
  await tag('路演.pptx')
  await click('[data-t="1"] .file-main', 'left', 2)
  await tag('合同与报价')
  await click('[data-t="1"] .row-check')
  await until('已选 3', text('已选 3 项'))
  await ev(`document.getElementById('wrap').focus()`)
  await key('ArrowDown'); await key(' ')
  await until('空格加一个', text('已选 4 项'))
  await key(' ')
  await until('空格去掉', text('已选 3 项'))
  await away()
  await shot('69-多选', { widths: WIDTHS })
  await click('[data-act="download-picked"]')
  await until('都下完', text('3 项都传完了'), 30_000)
  expect(['报价单.xlsx', '路演.pptx', '合同与报价/2026 年度采购合同.pdf'].every((f) => fs.existsSync(path.join(downloads, f))), '三项都下载了')
  expect(!(await ev(text('已选'))), '下载后退出多选')
  for (const n of ['报价单.xlsx', '路演.pptx', '合同与报价']) {
    await tag(n)
    await click('[data-t="1"] .file-main', 'left', 2)
  }
  await ev(`document.getElementById('wrap').focus()`)
  await key('Delete')
  await until('批量确认', text('一共有 3 个文件'))
  await sleep(2400)
  await shot('70-批量删除', { widths: WIDTHS })
  await click(manageBar('cancel'))
  expect(await ev(text('已选 3 项')), '取消删除后，选中的还在')
  await click('[data-act="delete-picked"]')
  await until('再确认', `document.querySelector('${manageBar('confirm')}')`)
  await click(manageBar('confirm'))
  await until('批量删完', text('已删除 3 项'))
  expect(!(await ev(`!!${row('路演.pptx')}||!!${row('合同与报价')}`)) && (await keysUnder('合同与报价')).length + (await keysUnder('路演')).length === 0, '三项都删了')
  await key('Escape')

  // ---------- 很多文件的文件夹 ----------
  await openRow('很多文件')
  await until('第一页', text('已加载 1,000 项'))
  await ev(`document.getElementById('wrap').scrollTop=9000`)
  await sleep(300)
  const seen = await ev(`[...document.querySelectorAll('.file-row')].find(e=>e.getBoundingClientRect().top>300).querySelector('.file-name').textContent`) as string
  await tag(seen)
  await click('[data-t="1"] .file-main')
  await ev(`document.getElementById('wrap').focus()`)
  await key('Delete')
  await until('中间的一行', `document.querySelector('#rowBar ${manageBar('confirm')}')`)
  await shot('71-很多文件里删一个', { fit: false })
  const scroll = await ev(`document.getElementById('wrap').scrollTop`) as number
  await click(manageBar('confirm'))
  await until('没了', `!${row(seen)}`)
  expect(Math.abs(await ev(`document.getElementById('wrap').scrollTop`) - scroll) < 60, '删完滚动位置不跳')
  await click('.crumbs-full [data-path=""]')
  await rowMenuOf('很多文件', 5)
  await until('几千个', `/有 2,\\d+ 个文件/.test(document.getElementById('panel').innerText)`, 30_000)
  await click(manageBar('confirm'))
  await until('全删完', text('已删除「很多文件」'), 60_000)
  expect((await keysUnder('很多文件')).length === 0, '几千个都删了')
  await secretLeaks('改名删除之后')
}

async function part8() {
  await connect()
  // 少见的状态用假数据摆出来，只看样子。
  const v = (over: object) => ({ id: 'fake', kind: 'delete', phase: 'running', step: 'delete', rev: 1, path: '', items: [{ name: '视频素材', folder: true }], count: 1, to: null, files: 1284, bytes: 3.4e9, done: 512, percent: 40, fail: null, result: null, ...over })
  const put = async (x: object | null) => { await ev(`__emit('manage.changed',${JSON.stringify(x)})`); await sleep(120) }
  const rename = { kind: 'rename', to: '视频素材 2026 定稿' }
  const result = (over: object) => ({ done: 1200, left: 0, leftNames: [], moved: 0, cancelled: false, undone: false, ...over })
  const left = [{ name: '视频素材/开箱.mp4', fail: { kind: 'denied' } }, { name: '视频素材/很长的一段路径/一个名字特别特别长的文件.mp4', fail: { kind: 'server' } }]
  const states: [string, object][] = [
    ['数文件', { phase: 'counting', step: 'count', done: 0, percent: 0 }],
    ['正在删', {}],
    ['正在改名', { ...rename, step: 'copy' }],
    ['改名在删旧的', { ...rename, step: 'sweep' }],
    ['正在撤回', { ...rename, step: 'undo' }],
    ['改名停在半路', { ...rename, phase: 'stopped', step: 'copy', fail: { kind: 'interrupted' } }],
    ['改名没删完旧的', { ...rename, phase: 'stopped', step: 'sweep', fail: { kind: 'network' } }],
    ['撤回停在半路', { ...rename, phase: 'stopped', step: 'undo', fail: { kind: 'server' } }],
    ['删除停在半路', { phase: 'stopped', fail: { kind: 'interrupted' } }],
    ['删除被停下', { phase: 'ended', result: result({ cancelled: true, left: 84 }) }],
    ['有几个没删掉', { phase: 'ended', result: result({ left: 7, leftNames: left, moved: 2 }) }],
    ['改名旧的没删掉', { ...rename, phase: 'ended', step: 'sweep', result: result({ left: 2, leftNames: left }) }],
    ['撤回有留下的', { ...rename, phase: 'ended', step: 'undo', result: result({ undone: true, moved: 1 }) }],
    ['批量确认名字很长', { phase: 'confirm', step: 'count', done: 0, count: 12, items: [{ name: '宣传册-最终版-修改 3-真的最终版-给客户看的那一份-2026.pdf', folder: false }, { name: 'a&b <i>怪名字', folder: true }, { name: '录音.m4a', folder: false }] }]
  ]
  let n = 72
  for (const [name, over] of states) {
    await put(v({ ...over, id: name }))
    const said = await ev(`document.querySelector('.inline-confirm-bar')?.innerText??''`) as string
    expect(said !== '' && !/undefined|null|NaN|HTTP|S3|<i>怪名字<\/i>/.test(said), `${name}：${said}`)
    await shot(`${n++}-${name}`, { widths: WIDTHS })
  }
  // 进度一直变时按钮不换掉
  await put(v({ id: 'p', percent: 10 }))
  await ev(`window.__btn=document.querySelector('${manageBar('cancel')}')`)
  await put(v({ id: 'p', percent: 60, done: 700 }))
  expect(await ev(`window.__btn.isConnected`), '进度变化时按钮不换掉')
  // 停在半路时，别的先不让做
  await put(v({ ...rename, phase: 'stopped', step: 'copy', fail: { kind: 'interrupted' } }))
  await rowMenuOf('录音.m4a', 4)
  await until('先了结', text('上一件停在半路'))
  await shot('86-先了结上一件', { widths: [219, 349] })
  await size(349, 320)
  await shot('87-停在半路很矮', { dark: false, fit: false })
  expect(await ev(`(()=>{const r=document.querySelector('${manageBar('undo')}').getBoundingClientRect();return r.bottom<innerHeight&&r.top>0})()`), '窗口很矮时按钮也看得到')
  await size(349, 700)
  await put(null)

  // ---------- 没有权限 ----------
  await ev(`__emit('manage.note',{kind:'failed',op:'rename',rev:1,path:'',items:[{name:'视频素材',folder:true}],count:1,to:'新',files:3,fail:{kind:'denied'}})`)
  await until('留一条', text('没有权限：无法重命名「视频素材」'))
  await shot('88-没有权限', { widths: WIDTHS })
  await click('[data-act="dismiss-denied"]')

}

async function part10() {
  await connect()
  // ---------- 底部提示避让 ----------
  const t = { id: 'x', dir: 'up', kind: 'file', name: '大.mp4', remote: '', target: '视频素材', status: 'running', bytes: 4e8, total: 1e9, files: 1, filesDone: 0, filesFailed: 0, links: 0, fail: null, failed: [] }
  const card = { task: 'x', file: 0, name: '季度.pptx', target: '', old: { size: 5e6, mtime: 1.7e12 }, new: { size: 6e6, mtime: 1.7e12 } }
  await ev(`__emit('transfer.changed',${JSON.stringify({ tasks: [t], conflicts: 0, conflict: null, picking: false })})`)
  await click('[data-act="sort-menu"]'); await key('Escape')
  for (const [name, state, h] of [['89-提示在传输条上方', { conflict: null, conflicts: 0 }, 700], ['90-提示在卡片上方', { conflict: card, conflicts: 1 }, 700], ['91-没地方就不显示', { conflict: card, conflicts: 1 }, 240]] as const) {
    await size(349, h)
    await ev(`__emit('transfer.changed',${JSON.stringify({ tasks: [t], picking: false, ...state })})`)
    await ev(`__emit('transfer.note',{kind:'pick-failed',count:0})`)
    await sleep(300)
    await shot(name, { widths: h === 700 ? [219, 349, 858] : [349], fit: false })
    expect(await ev(`document.getElementById('toast').classList.contains('show')`), '提示还在显示期内')
    expect(await ev(`document.getElementById('toast').classList.contains('held')`) === (h < 700), `${name}：该不该先收起来`)
    await sleep(6_000)
  }
  await size(349, 700)
  await ev(`__emit('transfer.changed',{tasks:[],conflicts:0,conflict:null,picking:false})`)

  // ---------- 选择窗口的几种结果，都要说清下一步 ----------
  const toast = `document.getElementById('toast').textContent`
  const whole = `(()=>{const t=document.getElementById('toast');return t.scrollHeight<=t.clientHeight+1&&t.scrollWidth<=t.clientWidth+1})()`
  for (const [kind, words] of [['pick-failed', '选择窗口出错了，请再试一次。20 MB 以内可以直接拖进来'], ['no-path', '选的位置不在这台电脑的磁盘上，请先复制到电脑里再上传'], ['not-started', '选好了，但没能开始上传，请再选一次'], ['cant-write', '插件的数据文件夹写不进去，请检查磁盘空间和权限']] as const) {
    await ev(`__emit('transfer.note',{kind:'${kind}',count:0})`)
    await sleep(300)
    expect((await ev(toast)).includes(words), `${kind} 说清下一步`)
    await size(219, 700)
    expect(await ev(whole), `${kind} 最窄时整句都看得到`)
    await shot(`92-选择窗口-${kind}`, { widths: WIDTHS })
  }
  // 上一个窗口还没关：第一次只说一声，再点才去重开
  await ev(`__emit('transfer.changed',{tasks:[],conflicts:0,conflict:null,picking:true})`)
  const picks = `window.__calls.filter(n=>n.startsWith('transfer.pick')).length`
  const chooseFiles = async () => { await click('[data-act="upload-menu"]'); await click('#menu [data-item="0"]') }
  fs.writeFileSync(pickList, '')
  const before = await ev(picks)
  await chooseFiles()
  await sleep(300)
  expect((await ev(toast)).includes('再点一次，会重新打开'), '窗口还没关时说清怎么办')
  expect(await ev(picks) === before, '第一次不去打扰已经开着的窗口')
  await size(219, 700)
  expect(await ev(whole), '最窄时整句都看得到')
  await shot('93-选择窗口还没关', { widths: WIDTHS })
  await chooseFiles()
  await until('再点一次就重开', `${picks} === ${before} + 1`)
  await ev(`__emit('transfer.changed',{tasks:[],conflicts:0,conflict:null,picking:false})`)

  // ---------- 断网时 ----------
  await tag('录音.m4a')
  await click('[data-t="1"] .file-main', 'left', 2)
  await wire.off()
  await ev(`orca.plugin.request('files.list',{rev:1,path:'',token:null})`)
  await until('重连中', text('正在自动重连'), 40_000)
  expect(await ev(`document.querySelector('[data-act="delete-picked"]').disabled`), '断网时不能删')
  await key('Escape')
  expect(await ev(`document.getElementById('newFolderBtn').disabled`), '断网时不能新建')
  await rowMenuOf('录音.m4a', -1)
  await shot('92-断网时的菜单', { fit: false })
  await key('Escape')
  await ev(`document.getElementById('wrap').focus()`)
  await key('Delete')
  await until('说一声', text('网络断开了，连上后再试'))
  await wire.on()
}

// ---------- AI 技能 ----------
async function part12() {
  const [agents, claude] = ['.agents', '.claude'].map((d) => path.join(home, d, 'skills/orca-shared-space')) as [string, string]
  await connect()
  expect(!fs.existsSync(choice) && !fs.existsSync(path.join(home, '.agents')) && !fs.existsSync(path.join(home, '.claude')), '没点过就什么都不放')
  await until('轻提示', text('可以让 AI 帮忙传文件'))
  await shot('95-技能提示', { widths: WIDTHS })
  await click('[data-act="skill-look"]')
  await until('设置里的技能', `${text(agents)} && !${text(claude)}`)
  const seen = `(()=>{const d=document.querySelector('.conn-drawer').getBoundingClientRect(),f=document.querySelector('.conn-drawer-foot').getBoundingClientRect(),r=document.querySelector('.skill-head .btn').getBoundingClientRect();return r.top>=d.top&&r.bottom<=f.top+0.5})()`
  expect(await ev(seen), '点「去看看」后，安装按钮要在看得见的地方')
  await shot('96-技能没装', { widths: WIDTHS })
  await click('[data-act="skill-install"]')
  await until('装好', `document.querySelector('.skill-on') && ${text('AI 技能已安装')}`)
  expect(fs.existsSync(path.join(agents, 'SKILL.md')) && !fs.existsSync(path.join(home, '.claude')), '只放进 .agents，不新建 .claude')
  await sleep(2400)
  await shot('97-技能已安装', { widths: WIDTHS })
  await click('[data-act="skill-remove"]')
  await until('移除', `!document.querySelector('.skill-on') && ${text('AI 技能已移除')}`)
  expect(!fs.existsSync(path.join(home, '.agents')), '移除后不留空文件夹')
  fs.mkdirSync(claude, { recursive: true })
  await click('[data-act="skill-install"]')
  await until('说清哪里没装上', `${text('这里已经有同名的')} && ${text(claude)}`)
  await sleep(5200)
  await shot('98-技能有一处没装上', { widths: WIDTHS })
  await size(349, 420)
  await shot('99-技能很矮', { dark: false })
  await size(349, 700)
  await click('.conn-drawer-foot-right [data-act="close-drawer"]')
  await click('.conn-actions [aria-label="连接设置"]')
  await click('[data-act="ask-disconnect"]')
  await click('.inline-confirm-btns [data-act="disconnect"]')
  await until('断开后', `${text('填好下面 4 项')} && document.querySelector('[data-act="skill-remove"]')`)
  await sleep(2400)
  await shot('100-断开后还能移除技能', { widths: WIDTHS })
  await click('[data-act="skill-remove"]')
  await until('移除了', `!document.querySelector('.skill-box')`)
  expect(!fs.existsSync(agents) && fs.existsSync(claude), '别人的不动')

  fs.rmSync(choice)
  app.restart()
  await open()
  await until('填写页', text('填好下面 4 项'))
  await fill(good)
  await key('Enter')
  await until('又提示', text('可以让 AI 帮忙传文件'))
  await sleep(2400)
  await click('[data-act="skill-no"]')
  await until('关掉提示', `!${text('可以让 AI 帮忙传文件')}`)
  await open()
  await until('再打开', text('说明.docx'))
  expect(!(await ev(text('可以让 AI 帮忙传文件'))) && fs.readFileSync(choice, 'utf8').includes('false'), '关掉后不再出现')
}

// ---------- 语言 ----------
async function part13() {
  const E = 'marketing-files'
  await makeBucket(who, E)
  await putAll(who, E, [['Campaigns/plan.txt', 'x'], ['Product photos/front.png', 'x'], ['Price list.xlsx', 'x'.repeat(9_000)], ['Product manual.pdf', 'x'.repeat(2_400_000)], ['Team photo.png', 'x'.repeat(80_000)]])
  const openIn = async (locale: string) => { await b.send('Page.navigate', { url: `${app.url}?locale=${locale}` }); await sleep(400) }
  /** 除了「语言」那一行，画面、提示和读屏的字里都不能剩中文。 */
  const noHan = async (where: string) => {
    const left = await ev(`(()=>{const out=[];for(const e of document.querySelectorAll('#panel,#panel *')){if(e.closest('.lang-row,#tooltip:not(.show),#toast:not(.show)'))continue;
      for(const s of [...[...e.childNodes].filter(n=>n.nodeType===3).map(n=>n.nodeValue),e.getAttribute('aria-label'),e.dataset.tip,e.getAttribute('placeholder')])if(s&&/[\\u3000-\\u303f\\u4e00-\\u9fff\\uff00-\\uffef]/.test(s))out.push(s.trim())}return [...new Set(out)].slice(0,5).join('；')})()`)
    expect(left === '', `${where} 还剩中文：${left}`)
  }
  const chosen = `document.querySelector('.lang-option[aria-checked="true"]').dataset.language`
  const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'language.json'), 'utf8')) as { language: string; locale: string }
  await size(349)
  await openIn('en-US')
  await until('英文填写页', text('Fill in these 4 fields'))
  expect(await ev(`${chosen}==='auto' && document.documentElement.lang==='en'`), '默认跟随 Orca')
  await noHan('填写页')
  await shot('110-英文填写', { widths: WIDTHS })
  await click('#submitBtn')
  await until('说缺什么', text('Still missing: Endpoint, Bucket, Access key, Secret key.'))
  await fill({ ...good, bucket: E })
  await click('#lang-zh')
  await until('马上换成中文', `${text('还没填：地址、存储桶、访问密钥、私有密钥')} && ${text('检查并连接')}`)
  expect(await ev(`document.querySelector('#f-secret').value===${JSON.stringify(who.secretKey)} && document.querySelector('#f-bucket').value==='${E}'`), '换语言不丢填好的内容')
  expect(await ev(`document.activeElement.id==='lang-zh'`), '焦点还在点的那个上')
  await key('ArrowRight')
  await until('方向键换到英文', `${text('Still missing')} && document.activeElement.id==='lang-en'`)
  await key('ArrowRight')
  await until('转回跟随', `${chosen}==='auto' && document.activeElement.id==='lang-auto'`)
  await click('#submitBtn')
  await until('连上', text('Price list.xlsx'))
  await until('状态栏', `true`)
  await noHan('列表')
  await sleep(2400)
  await shot('111-英文列表', { widths: WIDTHS })
  await sleep(1100)
  expect(app.fake().status.at(-1)?.tooltip === `Shared Space: Connected to "${E}"`, `状态栏是英文：${app.fake().status.at(-1)?.tooltip}`)
  await click('.conn-actions [data-act="toggle-drawer"]')
  await noHan('设置')
  await shot('112-英文设置', { widths: WIDTHS })
  await click('.conn-drawer-foot-right [data-act="close-drawer"]')
  await click('#sortBtn'); await noHan('排序菜单'); await shot('113-英文排序', { fit: false }); await key('Escape')
  await click('#uploadBtn'); await noHan('上传菜单'); await key('Escape')
  await openRow('Campaigns'); await until('进文件夹', text('plan.txt')); await noHan('文件夹')
  await click('#row-0 [data-act="row-menu"]'); await noHan('行菜单'); await shot('114-英文行菜单', { widths: WIDTHS, fit: false })
  await key('Escape')
  await click('#row-0 [data-act="row-menu"]')
  await click('.menu-item.danger')
  await until('确认删除', text('Delete plan.txt'))
  await noHan('确认删除')
  await shot('115-英文确认删除', { widths: WIDTHS })
  await click('[data-act="manage"][data-how="cancel"]')

  // 选英文：Orca 是中文也显示英文；后台重启、面板重开后还记得。
  await openIn('zh-CN')
  await until('跟着 Orca 变中文', `document.documentElement.lang==='zh-CN' && ${text('Price list.xlsx') + `||${text('plan.txt')}`}`)
  await sleep(1200)
  expect(app.fake().status.at(-1)?.tooltip === `共享空间：已连接「${E}」`, '状态栏跟着面板报的语言变')
  await click('.conn-actions [data-act="toggle-drawer"]')
  await shot('116-中文设置', { widths: WIDTHS })
  await click('#lang-en')
  await until('手动英文', text('Access key'))
  await until('记下来', `true`)
  await sleep(1200)
  expect(saved().language === 'en' && saved().locale === 'zh-CN', `记的是 ${JSON.stringify(saved())}`)
  expect(app.fake().status.at(-1)?.tooltip === `Shared Space: Connected to "${E}"`, '手动换了，状态栏马上跟着变')
  // 存不进去：那一行下面一直有提示，再点同一个会重试；能存了就记下来，提示没了。
  const file = path.join(home, 'language.json')
  await click('#lang-zh')
  await until('先存着中文', text('访问密钥'))
  await sleep(300)
  expect(saved().language === 'zh', '先存着中文')
  fs.rmSync(file)
  fs.mkdirSync(path.join(file, 'x'), { recursive: true })
  await click('#lang-auto')
  await until('没存上有提示', `${chosen}==='auto' && document.querySelector('.lang-fail')?.textContent.includes('没有存上')`)
  await shot('118-语言没存上', { widths: WIDTHS })
  await click('#lang-en')
  await until('英文的没存上', `document.querySelector('.lang-fail')?.textContent.includes('Not saved') && ${text('Language changed, but not saved')}`)
  await noHan('没存上')
  await sleep(200)
  expect(await ev(`document.querySelector('.lang-fail').getBoundingClientRect().bottom<=document.querySelector('.conn-drawer-foot').getBoundingClientRect().top+1`), '没存上的提示没被按钮挡住')
  await shot('119-英文语言没存上', { widths: WIDTHS })
  await click('#lang-en')
  await sleep(400)
  expect(await ev(`!!document.querySelector('.lang-fail')`), '还是存不进去，提示还在')
  await openIn('zh-CN')
  await until('重开面板', text('Price list.xlsx') + `||${text('plan.txt')}`)
  if (!await ev(`!!document.querySelector('.conn-drawer')`)) await click('.conn-actions [data-act="toggle-drawer"]')
  await until('重开面板还说没存上', `document.querySelector('.lang-fail')?.textContent.includes('Not saved')`)
  fs.rmSync(file, { recursive: true })
  await click('#lang-en')
  await until('重试存上了', `!document.querySelector('.lang-fail') && ${chosen}==='en' && ${text('Language saved')}`)
  expect(saved().language === 'en', '重试以后真的记下来了')
  app.restart()
  await sleep(1500)
  expect(app.fake().status.at(-1)?.tooltip === `Shared Space: Connected to "${E}"`, '后台重启后、面板没重开，状态栏还是英文')
  await openIn('zh-CN')
  await until('重开还是英文', text('Price list.xlsx') + `||${text('plan.txt')}`)
  await noHan('重开')

  // 断开以后语言还在。
  await click('.conn-actions [data-act="toggle-drawer"]')
  await click('[data-act="ask-disconnect"]')
  await noHan('断开确认')
  await shot('117-英文断开确认', { widths: WIDTHS })
  await click('.inline-confirm-btns [data-act="disconnect"]')
  await until('断开', text('Fill in these 4 fields'))
  expect(saved().language === 'en', '断开连接不影响语言')
}

try {
  await { 1: part1, 2: part2, 3: part3, 4: part4, 5: part5, 6: part6, 7: part7, 8: part8, 9: part9, 10: part10, 11: part11, 12: part12, 13: part13 }[Number(PART) as 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13]()
} catch (e) {
  problems.push(`中断：${(e as Error).stack}`)
  console.log('当时画面：', await ev(`document.getElementById('panel')?.innerText.slice(0,500)`).catch(() => '看不到'))
  const { data } = await b.send('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(OUT, `出错时-${PART}.png`), Buffer.from(data, 'base64'))
}
const logs = path.join(tmp, 'home', 'logs')
const all = fs.readdirSync(logs).map((f) => fs.readFileSync(path.join(logs, f), 'utf8')).join('')
expect(!all.includes(who.secretKey), '日志里出现了私有密钥')
b.close()
await app.close()
await wire.off().catch(() => {})
mute.close(); web.close(); web.closeAllConnections()
await rust.stop()
console.log(`\n${checks} 项检查，${problems.length} 项不对\n${problems.join('\n')}`)
process.exit(problems.length ? 1 : 0)
