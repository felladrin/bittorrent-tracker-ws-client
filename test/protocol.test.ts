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

test('toUpdateData strips binary fields and adds hex info hash', () => {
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
  assert.equal('info_hash' in data, false)
  assert.equal('peer_id' in data, false)
  assert.equal('offer' in data, false)
  assert.equal('offer_id' in data, false)
})
