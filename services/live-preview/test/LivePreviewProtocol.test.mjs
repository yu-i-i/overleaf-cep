import test from 'node:test'
import assert from 'node:assert/strict'
import { PreviewProtocolReader } from '../../clsi/app/js/live-preview/LivePreviewProtocol.mjs'

test('PreviewProtocolReader handles split headers, binary bodies, and subsequent JSON lines', () => {
  const messages = []
  const reader = new PreviewProtocolReader(message => messages.push(message))
  const body = Buffer.from([0, 10, 255, 13])
  const header = Buffer.from('["preview-image",{"byteLength":4,"page":2}]\n')
  const next = Buffer.from('["preview-state",1,2,3,true,2]\n')
  reader.push(header.subarray(0, 9))
  reader.push(Buffer.concat([header.subarray(9), body.subarray(0, 2)]))
  reader.push(Buffer.concat([body.subarray(2), next]))
  reader.finish()
  assert.deepEqual(messages[0].bytes, body)
  assert.equal(messages[0].header.page, 2)
  assert.equal(messages[1].message[0], 'preview-state')
})

test('PreviewProtocolReader rejects oversized and partial image frames', () => {
  const reader = new PreviewProtocolReader(() => {}, { maxImageBytes: 2 })
  assert.throws(
    () => reader.push(Buffer.from('["preview-image",{"byteLength":3}]\n')),
    /oversized/
  )
  const partial = new PreviewProtocolReader(() => {})
  partial.push(Buffer.from('["preview-image",{"byteLength":3}]\nab'))
  assert.throws(() => partial.finish(), /Truncated/)
})
