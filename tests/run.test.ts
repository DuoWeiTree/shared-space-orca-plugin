// 系统命令什么时候算完：不能只等「进程退出并且输出都关上」。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errorCode } from '../src/worker/log.ts'
import { failed, run, type RunResult } from '../src/worker/system/run.ts'
import { quick, recorder } from './fake-windows.ts'

const skip = process.platform === 'win32' ? '用 sh 假装' : false

test('进程退了但别的进程还拿着输出：不会一直等', { skip }, async () => {
  const { log, has } = recorder()
  const r = await quick(run('sh', ['-c', 'sleep 6 & echo hi; exit 3'], { log }))
  assert.deepEqual([r.code, r.stdout], [3, 'hi\n'])
  assert.ok(await has('command.pipe_held'))
})

test('分几次到的输出、拆开的中文都认得', { skip }, async () => {
  const lines: string[] = []
  // 「中」是 E4 B8 AD，故意从中间断开
  await run('sh', ['-c', `printf '\\357\\273\\277一\\r\\n'; sleep 0.1; printf '二\\r\\nC:/\\344\\270'; sleep 0.1; printf '\\255.txt\\r\\n'`], { onLine: (l) => lines.push(l) })
  assert.deepEqual(lines, ['一', '二', 'C:/中.txt'])
})

test('不要了、到时间没完：都结束掉，已经有的输出还拿得到', { skip }, async () => {
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 200)
  await assert.rejects(quick(run('sh', ['-c', 'echo 一半; exec sleep 30'], { signal: stop.signal })), (e) => errorCode(e) === 'SS_COMMAND_STOPPED' && (e as { result: RunResult }).result.stdout === '一半\n')
  await assert.rejects(quick(run('sh', ['-c', 'exec sleep 30'], { signal: stop.signal })), (e) => errorCode(e) === 'SS_COMMAND_STOPPED')
  await assert.rejects(quick(run('sh', ['-c', 'exec sleep 30'], { timeoutMs: 100 })), (e) => errorCode(e) === 'SS_COMMAND_TIMEOUT')
  await assert.rejects(run('ss-没有这个命令', []), (e) => errorCode(e) === 'ENOENT')
})

test('PowerShell 的报错是一段 XML，日志里只留人看得懂的那句', () => {
  const xml = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><I64 N="SourceId">1</I64></MS></Obj><S S="Error">Add-Type : 不允许 &lt;x&gt; &amp;amp;_x000D__x000A_</S><S S="Error">    + CategoryInfo_x000D__x000A_</S></Objs>'
  const e = failed('PowerShell', { code: 1, stdout: '', stderr: xml })
  assert.match(e.message, /^PowerShell 退出码 1：Add-Type : 不允许 <x> &amp;\s+\+ CategoryInfo$/)
  assert.match(failed('x', { code: 2, stdout: '', stderr: '普通的话' }).message, /退出码 2：普通的话/)
})
