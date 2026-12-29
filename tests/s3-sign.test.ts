import assert from 'node:assert/strict'
import { test } from 'node:test'
import { signRequest } from '../src/worker/s3/sign.ts'

// AWS 文档「Signature Calculations for the Authorization Header」里公开的示例。
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const sample = { payloadHash: EMPTY, accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', now: new Date('2013-05-24T00:00:00Z') }

test('官方示例：取文件的一段', () => {
  const h = signRequest({ ...sample, method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), headers: { range: 'bytes=0-9' } })
  assert.match(h.authorization!, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, /)
  assert.match(h.authorization!, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/)
})

test('官方示例：列文件', () => {
  const h = signRequest({ ...sample, method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'), headers: {} })
  assert.match(h.authorization!, /Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/)
})
