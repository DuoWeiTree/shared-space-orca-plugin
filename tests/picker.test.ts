// Windows 的选择窗口：结果从文件来，标准输出和进程怎么样都不影响。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { errorCode } from '../src/worker/log.ts'
import { sweepPicks } from '../src/worker/system/picker.ts'
import { byPwsh, bySh, freshDir, quick, recorder } from './fake-windows.ts'

const skip = process.platform === 'win32' ? '用 sh 假装' : false
const PWSH = process.env.PWSH ?? ''
const real = skip || (PWSH ? false : '没有给 PWSH')
const code = (want: string) => (e: unknown) => errorCode(e) === want
const alive = (pid: unknown) => { try { process.kill(pid as number, 0); return true } catch { return false } }
const PATHS = ['C:\\客户 资料\\合同 终稿.txt', `D:\\it's "ok" ‘单’ “双”\\😀👨‍👩‍👧.mp4`, 'E:\\$env:PATH `n $(1+1)\\END', '\\\\server\\share\\a b.zip']

test('标准输出全丢、退出码 0，文件里有结果：照样拿到，日志说得出标准输出是坏的', { skip }, async () => {
  const { log, lines, has } = recorder()
  const dir = freshDir()
  assert.deepEqual(await quick(bySh(`give OK 'C:/客户/a b.txt' 'D:/😀.bin'`, log, { dir })), ['C:/客户/a b.txt', 'D:/😀.bin'])
  const out = await has('pick.output')
  assert.deepEqual([out.from, out.stdout, out.code, out.outBytes], ['file', 'lost', 0, 0])
  assert.deepEqual([(await has('pick.result')).from, (await has('pick.result')).paths], ['file', 2])
  assert.deepEqual(fs.readdirSync(dir), [], '读完就删')
  assert.ok(!/客户|a b/.test(JSON.stringify(lines)), '日志里不能有路径')
})

test('标准输出被关、以 1 退出，文件里有结果：照样拿到', { skip }, async () => {
  const { log, has } = recorder()
  assert.deepEqual(await quick(bySh(`echo STAGE shown; exec 1>&-; give OK C:/a; sleep 0.2; echo '句柄无效' >&2; exit 1`, log)), ['C:/a'])
  const out = await has('pick.output')
  assert.deepEqual([out.from, out.stdout, out.code, out.stages, out.stderr], ['file', 'lost', 1, ['shown'], '句柄无效'])
  assert.ok((out.exitMs as number) > (out.outEndMs as number))
})

test('进程一直不退出：马上拿到结果，进程随后被收掉', { skip }, async () => {
  const { log, has } = recorder()
  assert.deepEqual(await quick(bySh(`echo STAGE OK; give OK C:/a; echo DONE; exec sleep 30`, log)), ['C:/a'])
  const { pid } = await has('pick.stage')
  await has('pick.lingering')
  const out = await has('pick.output')
  assert.deepEqual([out.stdout, out.done], ['ok', true])
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25))
  assert.equal(alive(pid), false)
})

test('取消、点了确定但没有路径，分得开', { skip }, async () => {
  const { log, lines } = recorder()
  const dir = freshDir()
  assert.equal(await bySh('give CANCEL; echo DONE', log, { dir }), null)
  await assert.rejects(bySh('give OK; echo DONE', log, { dir }), code('SS_PICKER_NO_PATH'))
  assert.deepEqual(lines.filter((l) => l.ev === 'pick.result').map((l) => [l.answer, l.paths]), [['CANCEL', 0], ['OK', 0]])
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('进程结束了却没有文件：说清楚，退出码、走到哪一步、最后几行、报错都在日志里', { skip }, async () => {
  const a = recorder()
  await assert.rejects(quick(bySh(`echo STAGE loaded; echo STAGE shown; echo 'hook: C:/客户/合同.txt'; printf xDONE; echo '打不开 C:/客户/合同.txt' >&2`, a.log)), code('SS_PICKER_EMPTY'))
  const out = await a.has('pick.output')
  assert.deepEqual([out.from, out.code, out.signal, out.stages, out.done, out.strange, out.stderr], [null, 0, null, ['loaded', 'shown'], false, 2, '打不开 <路径>'])
  assert.deepEqual((out.tail as string[]).slice(-2), ['hook: <路径>', 'xDONE'])
  assert.ok(!/客户|合同/.test(JSON.stringify(a.lines)))
  const b = recorder()
  await assert.rejects(bySh('echo STAGE shown; kill -9 $$', b.log), code('SS_COMMAND_FAILED'))
  assert.deepEqual([(await b.has('pick.output')).signal, (await b.has('pick.output')).stdout], ['SIGKILL', 'unknown'])
  // 写到一半没有改名的不算结果，也不留下
  const dir = freshDir()
  await assert.rejects(bySh(`printf 'OK\\nC:/a' >"$F.tmp"`, recorder().log, { dir }), code('SS_PICKER_EMPTY'))
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('数据文件夹写不了：不开窗口，直接说；窗口进程写不了也分得开', { skip }, async () => {
  const dir = freshDir()
  fs.writeFileSync(dir, '这里是个文件，不是文件夹')
  const a = recorder()
  await assert.rejects(bySh('give OK C:/a', a.log, { dir }), (e) => errorCode(e) === 'SS_PICKER_DIR' && /EEXIST|ENOTDIR/.test(JSON.stringify((e as Error).cause)))
  assert.deepEqual(a.lines, [])
  await assert.rejects(bySh(`echo '写不了结果文件：磁盘空间不足' >&2; exit 6`, recorder().log), (e) => errorCode(e) === 'SS_PICKER_DIR' && /磁盘空间不足/.test((e as Error).message))
})

test('启动时清掉遗留的结果文件', () => {
  const dir = freshDir()
  const { log, lines } = recorder()
  sweepPicks(dir, log)
  assert.deepEqual(lines, [], '还没有文件夹也没关系')
  fs.mkdirSync(dir)
  for (const f of ['a.txt', 'b.txt.tmp']) fs.writeFileSync(path.join(dir, f), 'OK\nC:/客户\nEND')
  sweepPicks(dir, log)
  assert.deepEqual([fs.readdirSync(dir), lines], [[], [{ ev: 'pick.swept', count: 2 }]])
})

test('连着选两次、前一次被换掉：各拿各的，互不影响', { skip }, async () => {
  const dir = freshDir()
  const { log } = recorder()
  const stop = new AbortController()
  // 前一个被关掉以后，窗口进程又写出了结果：不能算到后一个头上，也不能留着
  const first = bySh(`trap 'give OK C:/旧; exit' TERM; echo STAGE shown; sleep 5 & wait`, log, { dir, signal: stop.signal })
  const refused = assert.rejects(first, code('SS_COMMAND_STOPPED'))
  await new Promise((r) => setTimeout(r, 200))
  const second = bySh('sleep 0.4; give OK C:/新', log, { dir })
  stop.abort()
  assert.deepEqual(await second, ['C:/新'])
  await refused
  assert.deepEqual(await Promise.all(['一', '二', '三'].map((n) => bySh(`give OK C:/${n}`, log, { dir }))), [['C:/一'], ['C:/二'], ['C:/三']])
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.txt')), [])
})

test('真的脚本：中文、空格、引号、表情符号、像代码的名字都不走样；标准输出丢了或关了也一样', { skip: real, timeout: 60_000 }, async () => {
  // 数据文件夹的名字里也有各种引号
  const dir = path.join(freshDir(), `小李's ‘资料’ 夹`)
  const cases = await Promise.all(([
    [{ answer: 'OK', paths: PATHS }, 'ok', 0],
    [{ answer: 'OK', paths: PATHS, spoil: 'silent' }, 'lost', 0],
    [{ answer: 'OK', paths: PATHS, spoil: 'closed' }, 'write-failed', 3]
  ] as const).map(async ([fake, stdout, exit]) => {
    const { log, lines, has } = recorder()
    assert.deepEqual(await byPwsh(PWSH, { ...fake, paths: [...fake.paths] }, log, { dir }), PATHS)
    const out = await has('pick.output')
    assert.deepEqual([out.stdout, out.code, out.from], [stdout, exit, 'file'], JSON.stringify(out))
    assert.ok(!/客户|合同|😀/.test(JSON.stringify(lines)))
    return out
  }))
  assert.deepEqual(cases[0]!.stages, ['loaded', 'shown', 'OK'])
  assert.deepEqual(cases[1]!.stages, ['loaded', 'shown'])
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('真的脚本：文件夹、取消、没有路径、进程不退出', { skip: real, timeout: 60_000 }, async () => {
  const { log } = recorder()
  const lazy = recorder()
  await Promise.all([
    byPwsh(PWSH, { answer: 'OK', paths: ['C:\\资料 夹'] }, log, { folder: true }).then((r) => assert.deepEqual(r, ['C:\\资料 夹'])),
    byPwsh(PWSH, { answer: 'Cancel', paths: ['C:\\x'], spoil: 'closed' }, log).then((r) => assert.equal(r, null)),
    assert.rejects(byPwsh(PWSH, { answer: 'OK', paths: [] }, log), code('SS_PICKER_NO_PATH')),
    assert.rejects(byPwsh(PWSH, { answer: 'OK' }, log, { folder: true }), code('SS_PICKER_NO_PATH')),
    byPwsh(PWSH, { answer: 'OK', paths: ['C:\\a'], after: 'System.Threading.Thread.Sleep(30000);' }, lazy.log).then((r) => assert.deepEqual(r, ['C:\\a']))
  ])
  await lazy.has('pick.lingering')
  assert.equal((await lazy.has('pick.output')).stdout, 'ok')
})
