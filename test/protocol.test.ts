import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  decodeMessage,
  isAnnounceResponse,
  isScrapeResponse,
  toUpdateData,
} from '../src/protocol.ts'

test('decodeMessage accepts JSON objects only', () => {
  assert.deepEqual(decodeMessage('{"action":"scrape"}'), { action: 'scrape' })
  assert.equal(decodeMessage('not json'), undefined)
  assert.equal(decodeMessage('[1,2]'), undefined)
  assert.equal(decodeMessage('42'), undefined)
  assert.equal(decodeMessage('null'), undefined)
})

test('type guards discriminate on action', () => {
  assert.equal(isAnnounceResponse({ action: 'announce' }), true)
  assert.equal(isAnnounceResponse({ action: 'scrape' }), false)
  assert.equal(isScrapeResponse({ action: 'scrape' }), true)
  assert.equal(isScrapeResponse({ action: 'bogus' }), false)
})

/** Faithful to the original: the raw fields stay on the payload. */
test('toUpdateData passes the response through and adds hex info hash', () => {
  const data = toUpdateData(
    {
      action: 'announce',
      info_hash: '\ufffd',
      peer_id: '\ufffd',
      offer: { type: 'offer', sdp: 'x' },
      offer_id: '\ufffd',
      complete: 2,
      interval: 30,
    },
    'wss://t.example',
    'ab'.repeat(20),
  )
  assert.equal(data.complete, 2)
  assert.equal(data.interval, 30)
  assert.equal(data.announce, 'wss://t.example')
  assert.equal(data.infoHash, 'ab'.repeat(20))
  assert.equal(data.info_hash, '\ufffd')
  assert.equal(data.peer_id, '\ufffd')
  assert.deepEqual(data.offer, { type: 'offer', sdp: 'x' })
  assert.equal(data.offer_id, '\ufffd')
})
