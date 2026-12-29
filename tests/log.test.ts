import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createLog, describeError, errorCode } from '../src/worker/log.ts'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ss-log-'))
const readAll = (dir: string) => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('')

test('错误码藏在 cause 里也取得到', () => {
  const e = new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) })
  assert.equal(errorCode(e), 'ECONNREFUSED')
  assert.equal(describeError(e).cause?.code, 'ECONNREFUSED')
})

test('AggregateError 里每个地址和错误码都在', () => {
  const one = Object.assign(new Error('a'), { code: 'ETIMEDOUT', address: '192.0.2.1', port: 9000 })
  const e = new TypeError('fetch failed', { cause: new AggregateError([one], '') })
  assert.equal(errorCode(e), 'ETIMEDOUT')
  assert.deepEqual(describeError(e).cause?.errors?.[0]?.address, '192.0.2.1:9000')
})

test('不是 Error 的东西也不会让日志炸掉，循环的 cause 能停下', () => {
  assert.equal(describeError('oops').message, 'oops')
  assert.equal(describeError(undefined).message, 'undefined')
  const loop = new Error('loop')
  loop.cause = loop
  assert.ok(JSON.stringify(describeError(loop)).length < 2000)
})

test('藏起来的值不出现在文件和回显里', () => {
  const dir = tmp()
  const echoed: string[] = []
  const log = createLog({ dir, echo: (l) => echoed.push(l) })
  log.hide('S3CR3T/+"value')
  log.error('boom', { error: describeError(new Error('bad S3CR3T/+"value here')), url: encodeURIComponent('S3CR3T/+"value') })
  const all = readAll(dir) + echoed.join('')
  assert.match(all, /boom/)
  assert.doesNotMatch(all, /S3CR3T/)
})

test('按天写文件，超过 14 天的删掉，别人的文件不动', () => {
  const dir = tmp()
  fs.writeFileSync(path.join(dir, '2026-01-01.log'), 'old')
  fs.writeFileSync(path.join(dir, '2026-01-25.log'), 'recent')
  fs.writeFileSync(path.join(dir, 'notes.log'), 'mine')
  const log = createLog({ dir, echo: () => {}, now: () => new Date(2026, 1, 1, 9) })
  log.info('a')
  log.info('b')
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-01-25.log', '2026-02-01.log', 'notes.log'])
  assert.equal(fs.readFileSync(path.join(dir, '2026-02-01.log'), 'utf8').trim().split('\n').length, 2)
})

test('日志目录写不了时，说一声但不抛', () => {
  const file = path.join(tmp(), 'file')
  fs.writeFileSync(file, '')
  const echoed: string[] = []
  const log = createLog({ dir: path.join(file, 'logs'), echo: (l) => echoed.push(l) })
  log.info('one')
  log.info('two')
  assert.equal(echoed.filter((l) => l.includes('log.file_unwritable')).length, 1)
  assert.equal(echoed.filter((l) => /"ev":"(one|two)"/.test(l)).length, 2)
})
