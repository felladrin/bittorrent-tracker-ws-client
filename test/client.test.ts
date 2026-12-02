import { test } from 'node:test'
import assert from 'node:assert/strict'

import Client from '../src/index.ts'
import type { ClientOptions } from '../src/client.ts'
import type { Peer } from '../src/peer.ts'
import type { ScrapeData, UpdateData } from '../src/protocol.ts'
import { hexToBin } from '../src/binary.ts'
import { hasPooledSocket } from '../src/transport.ts'
import {
  startFakeTracker,
  type FakeConnection,
  type FakeTracker,
} from './support/ws-server.ts'
import { FakeRtc } from './support/fake-wrtc.ts'

const INFO_HASH = 'ab'.repeat(20)
const OTHER_HASH = '12'.repeat(20)
const PEER_ID = 'cd'.repeat(20)
const FOREIGN_ID = 'ee'.repeat(20)

const FAST_TIMINGS = {
  reconnectMinMs: 20,
  reconnectMaxMs: 40,
  reconnectVarianceMs: 10,
  destroyGraceMs: 20,
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

async function firstConnection(
  tracker: FakeTracker,
  atLeast = 1,
): Promise<FakeConnection> {
  for (let i = 0; i < 300; i++) {
    if (tracker.connections.length >= atLeast) {
      return tracker.connections[atLeast - 1] as FakeConnection
    }
    await delay(10)
  }
  throw new Error(`timed out waiting for ${atLeast} connection(s)`)
}

async function setup(
  t: { after: (fn: () => unknown) => void },
  extra: Partial<ClientOptions> = {},
): Promise<{ tracker: FakeTracker; client: Client }> {
  const tracker = await startFakeTracker()
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    wrtc: { RTCPeerConnection: FakeRtc },
    timings: FAST_TIMINGS,
    ...extra,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  return { tracker, client }
}

function onceUpdate(client: Client): Promise<UpdateData> {
  return new Promise((resolve) => client.once('update', resolve))
}

function onceWarning(client: Client): Promise<Error> {
  return new Promise((resolve) => client.once('warning', resolve))
}

function oncePeer(client: Client): Promise<Peer> {
  return new Promise((resolve) => client.once('peer', resolve))
}

test('start announces with wire encodings and five offers', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal(message.event, 'started')
  assert.equal(message.info_hash, hexToBin(INFO_HASH))
  assert.equal(message.peer_id, hexToBin(PEER_ID))
  assert.equal(message.numwant, 5)
  assert.equal(message.uploaded, 0)
  assert.equal(message.downloaded, 0)
  const offers = message.offers as Array<{
    offer: { type: string; sdp: string }
    offer_id: string
  }>
  assert.equal(offers.length, 5)
  assert.equal(offers[0]?.offer.type, 'offer')
  assert.equal(offers[0]?.offer_id.length, 20)
  assert.ok(!offers[0]?.offer.sdp.includes('a=ice-options:trickle'))
})

test('update event, trackerid echo, interval-driven announce', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const updatePromise = onceUpdate(client)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      complete: 3,
      incomplete: 1,
      interval: 0.05,
      'tracker id': 'tid-1',
    }),
  )
  const update = await updatePromise
  assert.equal(update.complete, 3)
  assert.equal(update.incomplete, 1)
  assert.equal(update.infoHash, INFO_HASH)
  assert.equal(update['tracker id'], 'tid-1')
  // The 0.05 s interval must produce a follow-up announce echoing trackerid.
  const echoed = await conn.nextMessage((m) => m.trackerid === 'tid-1')
  assert.equal(echoed.event, undefined)
})

test('failure reason warns and short-circuits the response', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const warningPromise = onceWarning(client)
  let updates = 0
  client.on('update', () => {
    updates += 1
  })
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      'failure reason': 'banned',
      complete: 9,
      interval: 5,
    }),
  )
  assert.equal((await warningPromise).message, 'banned')
  await delay(30)
  assert.equal(updates, 0)
})

test('foreign info_hash and self peer_id messages are ignored', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  let fired = 0
  client.on('update', () => {
    fired += 1
  })
  client.on('warning', () => {
    fired += 1
  })
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(OTHER_HASH),
      complete: 1,
    }),
  )
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(PEER_ID),
      complete: 1,
    }),
  )
  await delay(50)
  assert.equal(fired, 0)
})

test('scrape encodes hashes, fans out, and warns when empty', async (t) => {
  const { tracker, client } = await setup(t)
  client.scrape({ infoHash: [INFO_HASH, OTHER_HASH] })
  const conn = await firstConnection(tracker)
  const request = await conn.nextMessage((m) => m.action === 'scrape')
  assert.deepEqual(request.info_hash, [hexToBin(INFO_HASH), hexToBin(OTHER_HASH)])
  const scrapePromise = new Promise<ScrapeData>((resolve) =>
    client.once('scrape', resolve),
  )
  conn.sendText(
    JSON.stringify({
      action: 'scrape',
      files: { [hexToBin(INFO_HASH)]: { complete: 1, incomplete: 2 } },
    }),
  )
  const scrape = await scrapePromise
  assert.equal(scrape.infoHash, INFO_HASH)
  assert.equal(scrape.complete, 1)
  assert.equal(scrape.incomplete, 2)
  const warningPromise = onceWarning(client)
  conn.sendText(JSON.stringify({ action: 'scrape', files: {} }))
  assert.equal((await warningPromise).message, 'invalid scrape response')
})

test('unknown action warns and keeps the socket alive', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const warningPromise = onceWarning(client)
  conn.sendText(JSON.stringify({ action: 'bogus' }))
  assert.match((await warningPromise).message, /invalid action in WS response: bogus/)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      complete: 1,
    }),
  )
  assert.equal((await onceUpdate(client)).complete, 1)
})

test('invalid JSON warns as invalid tracker response', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const warningPromise = onceWarning(client)
  conn.sendText('}{not json')
  assert.equal((await warningPromise).message, 'Invalid tracker response')
})

test('reconnect re-announces without an event', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const first = await firstConnection(tracker)
  await first.nextMessage((m) => m.event === 'started')
  first.close()
  const second = await firstConnection(tracker, 2)
  const message = await second.nextMessage((m) => m.action === 'announce')
  assert.equal(message.event, undefined)
})

test('two clients share one socket; last destroy closes it', async (t) => {
  const { tracker, client } = await setup(t)
  const poolKey = tracker.url.replace(/\/$/, '')
  client.start()
  await firstConnection(tracker)
  const other = new Client({
    infoHash: OTHER_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  await delay(50)
  assert.equal(tracker.connections.length, 1)
  await client.destroy()
  const conn = tracker.connections[0] as FakeConnection
  assert.equal(conn.closed, false)
  assert.ok(hasPooledSocket(poolKey))
  await other.destroy()
  await delay(50)
  assert.equal(conn.closed, true)
  assert.equal(hasPooledSocket(poolKey), false)
  t.after(async () => {
    await other.destroy()
  })
})

test('destroy resolves, is idempotent, and marks the client', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  await firstConnection(tracker)
  assert.equal(client.destroyed, false)
  await client.destroy()
  assert.equal(client.destroyed, true)
  await client.destroy()
})

test('incoming offer produces a peer and an answer announce', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const peerPromise = oncePeer(client)
  const offerIdBin = hexToBin('ff'.repeat(20))
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      offer: { type: 'offer', sdp: 'v=0 fake offer' },
      offer_id: offerIdBin,
    }),
  )
  const peer = await peerPromise
  assert.equal(peer.id, FOREIGN_ID)
  const answer = await conn.nextMessage((m) => m.answer !== undefined)
  assert.equal(answer.to_peer_id, hexToBin(FOREIGN_ID))
  assert.equal((answer.answer as { type: string }).type, 'answer')
  assert.equal(answer.offer_id, offerIdBin)
})

test('an answer to our offer emits the pending peer', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  const announce = await conn.nextMessage((m) => m.offers !== undefined)
  const offers = announce.offers as Array<{ offer_id: string }>
  const peerPromise = oncePeer(client)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      answer: { type: 'answer', sdp: 'v=0 fake answer' },
      offer_id: offers[0]?.offer_id,
    }),
  )
  const peer = await peerPromise
  assert.equal(peer.id, FOREIGN_ID)
})

test('offerless mode needs an explicit opt-out', async (t) => {
  const tracker = await startFakeTracker()
  t.after(async () => {
    await tracker.close()
  })
  assert.throws(
    () =>
      new Client({
        infoHash: INFO_HASH,
        peerId: PEER_ID,
        announce: tracker.url,
      }),
    /RTCPeerConnection is not available/,
  )
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
  })
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal('offers' in message, false)
  assert.equal(message.numwant, 50)
})

test('announce URLs are normalized and deduplicated', async (t) => {
  const tracker = await startFakeTracker()
  const bare = tracker.url.replace(/\/$/, '')
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: [tracker.url, bare, bare],
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  client.start()
  await firstConnection(tracker)
  await delay(50)
  assert.equal(tracker.connections.length, 1)
})

test('required options throw the original error messages', () => {
  assert.throws(
    () => new Client({ infoHash: INFO_HASH, peerId: '', announce: 'wss://x' } as ClientOptions),
    /peerId/,
  )
  assert.throws(
    () => new Client({ infoHash: '', peerId: PEER_ID, announce: 'wss://x' } as ClientOptions),
    /infoHash/,
  )
  assert.throws(
    () => new Client({ infoHash: INFO_HASH, peerId: PEER_ID, announce: [] }),
    /announce/,
  )
  assert.throws(
    () => new Client({ infoHash: 'nothex', peerId: PEER_ID, announce: 'wss://x', webrtc: false }),
    /infoHash/,
  )
})
