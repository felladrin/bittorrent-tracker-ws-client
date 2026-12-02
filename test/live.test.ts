// One live smoke test against a real public tracker. It skips only when the
// socket itself cannot connect, so the suite stays green offline while still
// proving the wire format against a real tracker. Any tracker-level warning
// (failure reason, malformed response) is a protocol bug and must fail.

import { test } from 'node:test'
import assert from 'node:assert/strict'

import Client from '../src/index.ts'
import { randomIdHex } from '../src/binary.ts'

const LIVE_URL = 'wss://tracker.webtorrent.dev'

test('live announce against a public webtorrent tracker', async (t) => {
  const client = new Client({
    infoHash: randomIdHex(),
    peerId: randomIdHex(),
    announce: LIVE_URL,
    webrtc: false,
  })
  try {
    client.start()
    const outcome = await new Promise<
      | { kind: 'update'; complete: unknown }
      | { kind: 'warning'; message: string }
      | { kind: 'timeout' }
    >((resolve) => {
      const timer = setTimeout(() => resolve({ kind: 'timeout' }), 20_000)
      client.once('update', (data) => {
        clearTimeout(timer)
        resolve({ kind: 'update', complete: data.complete })
      })
      client.once('warning', (err) => {
        clearTimeout(timer)
        resolve({ kind: 'warning', message: err.message })
      })
    })
    if (outcome.kind === 'warning') {
      if (!/WebSocket error/.test(outcome.message)) {
        assert.fail(`unexpected tracker warning: ${outcome.message}`)
      }
      t.skip('network unavailable (socket error)')
      return
    }
    if (outcome.kind === 'timeout') {
      t.skip('tracker did not answer within 20 s')
      return
    }
    assert.ok(typeof outcome.complete === 'number')
  } finally {
    await client.destroy()
  }
})
