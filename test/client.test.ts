import { test } from 'node:test'
import assert from 'node:assert/strict'

import Client from '../src/index.ts'
import type { ClientOptions } from '../src/client.ts'
import type { Peer } from '../src/peer.ts'
import type { ScrapeData, UpdateData } from '../src/protocol.ts'
import { hexToBin } from '../src/binary.ts'
import { hasPooledSocket, acquire, type TransportHandle } from '../src/transport.ts'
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

/** The 0.05 s interval must produce a follow-up announce echoing trackerid. */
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
  const echoed = await conn.nextMessage((m) => m.trackerid === 'tid-1')
  assert.equal(echoed.event, undefined)
})

/** The tracker id must survive a socket loss: the re-announce on the fresh
 * socket still echoes it, as the original did across reconnects. */
test('trackerid survives a transport loss and is echoed after reconnect', async (t) => {
  const { tracker, client } = await setup(t, { webrtc: false })
  client.start()
  const first = await firstConnection(tracker)
  await first.nextMessage((m) => m.action === 'announce')
  first.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      complete: 1,
      incomplete: 0,
      interval: 3600,
      'tracker id': 'tid-1',
    }),
  )
  await onceUpdate(client) // the tracker id is stored by the time the update lands
  first.close()
  const second = await firstConnection(tracker, 2)
  const reannounce = await second.nextMessage((m) => m.action === 'announce')
  assert.equal(reannounce.trackerid, 'tid-1')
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
  const scrapePromise = new Promise<[ScrapeData, ScrapeData]>((resolve) => {
    client.once('scrape', (first) => {
      client.once('scrape', (second) => resolve([first, second]))
    })
  })
  conn.sendText(
    JSON.stringify({
      action: 'scrape',
      files: {
        [hexToBin(INFO_HASH)]: { complete: 1, incomplete: 2 },
        [hexToBin(OTHER_HASH)]: { complete: 10, incomplete: 20 },
      },
    }),
  )
  const [first, second] = await scrapePromise
  assert.deepEqual(
    [first.infoHash, second.infoHash].sort(),
    [INFO_HASH, OTHER_HASH].sort(),
    'one scrape event per file entry',
  )
  const byHash = new Map([first, second].map((d) => [d.infoHash, d]))
  assert.equal(byHash.get(INFO_HASH)?.complete, 1)
  assert.equal(byHash.get(INFO_HASH)?.incomplete, 2)
  assert.equal(byHash.get(OTHER_HASH)?.complete, 10)
  assert.equal(byHash.get(OTHER_HASH)?.incomplete, 20)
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
  const poolKey = tracker.url.replace(/\/$/, '')
  assert.equal(client.destroyed, false)
  const first = client.destroy()
  const second = client.destroy()
  assert.equal(first, second, 'repeat destroy must return the same promise')
  await first
  assert.equal(client.destroyed, true)
  assert.equal(hasPooledSocket(poolKey), false)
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

/** The upgrade is refused before the client ever opened a socket: the
 * successful reconnect must still announce, with no event. */
test('a refused first connect recovers with a default announce', async (t) => {
  const tracker = await startFakeTracker()
  tracker.refuseUpgrades(1)
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    wrtc: { RTCPeerConnection: FakeRtc },
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal(message.event, undefined)
})

test('announces during backoff are dropped; reconnect re-announces once', async (t) => {
  const { tracker, client } = await setup(t, {
    timings: {
      reconnectMinMs: 200,
      reconnectMaxMs: 200,
      reconnectVarianceMs: 50,
      destroyGraceMs: 20,
    },
  })
  client.start()
  const first = await firstConnection(tracker)
  await first.nextMessage((m) => m.event === 'started')
  first.close()
  await delay(50) // the client processes the close and enters backoff
  client.update() // dropped while lost; the reconnect announce covers it
  const second = await firstConnection(tracker, 2)
  const message = await second.nextMessage((m) => m.action === 'announce')
  assert.equal(message.event, undefined)
  await delay(100)
  const announces = second.messages
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
    .filter((m) => m.action === 'announce')
  assert.equal(announces.length, 1)
})

/**
 * A client joining while the pooled socket is in backoff must reconnect
 * immediately, and client1's reconnect announce arrives on the fresh
 * socket, event-less.
 */
test('a client joining during backoff reconnects immediately', async (t) => {
  const tracker = await startFakeTracker()
  const slow = {
    reconnectMinMs: 5000,
    reconnectMaxMs: 5000,
    reconnectVarianceMs: 0,
    destroyGraceMs: 20,
  }
  const client1 = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: slow,
  })
  t.after(async () => {
    await client1.destroy()
    await tracker.close()
  })
  client1.start()
  const first = await firstConnection(tracker)
  first.close()
  await delay(50) // client1 is now in a 5 s backoff
  const client2 = new Client({
    infoHash: OTHER_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: slow,
  })
  t.after(async () => {
    await client2.destroy()
  })
  const joinedAt = Date.now()
  const second = await firstConnection(tracker, 2)
  assert.ok(
    Date.now() - joinedAt < 1000,
    'joining during backoff must not wait for the backoff timer',
  )
  const message = await second.nextMessage((m) => m.action === 'announce')
  assert.equal(message.event, undefined)
})

test('stop and complete announces carry no offers', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.offers !== undefined)
  client.stop()
  const stopped = await conn.nextMessage((m) => m.event === 'stopped')
  assert.equal('offers' in stopped, false)
  client.complete()
  const completed = await conn.nextMessage((m) => m.event === 'completed')
  assert.equal('offers' in completed, false)
})

/** An outgoing offer whose answer never arrives is dropped after
 * offerTimeoutMs: the offer peer is destroyed, which closes its pc. */
test('an unanswered offer is dropped after offerTimeoutMs', async (t) => {
  FakeRtc.instances.length = 0
  const { tracker, client } = await setup(t, { offerTimeoutMs: 20 })
  client.start({ numwant: 1 })
  const conn = await firstConnection(tracker)
  const announce = await conn.nextMessage(
    (m) => Array.isArray(m.offers) && (m.offers as unknown[]).length === 1,
  )
  assert.ok(announce.offers)
  const offerPc = FakeRtc.instances[0]
  assert.ok(offerPc)
  assert.notEqual(offerPc.connectionState, 'closed')
  await delay(80) // well past the 20 ms offer timeout
  assert.equal(offerPc.connectionState, 'closed')
})

test('getAnnounceOpts overrides caller announce options', async (t) => {
  const { tracker, client } = await setup(t, {
    getAnnounceOpts: () => ({ uploaded: 111, downloaded: 222, numwant: 2 }),
  })
  client.start({ uploaded: 0, downloaded: 0, numwant: 5 })
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal(message.uploaded, 111)
  assert.equal(message.downloaded, 222)
  assert.equal(message.numwant, 2)
  assert.equal((message.offers as unknown[]).length, 2)
})

test('a peer failing before connect surfaces as a client warning', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  FakeRtc.failSetRemote = true
  t.after(() => {
    FakeRtc.failSetRemote = false
  })
  const warningPromise = onceWarning(client)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      offer: { type: 'offer', sdp: 'v=0 fake offer' },
      offer_id: hexToBin('ff'.repeat(20)),
    }),
  )
  const warning = await warningPromise
  assert.match(
    warning.message,
    /^Connection error: fake setRemoteDescription failure$/,
  )
  await delay(50)
  const answered = conn.messages.some(
    (raw) =>
      (JSON.parse(raw) as Record<string, unknown>).answer !== undefined,
  )
  assert.equal(answered, false)
})

/** A throwing listener becomes a warning, and the shared socket stays
 * usable for everything after the exception. */
test('a throwing listener becomes a warning and keeps the socket', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  client.on('update', () => {
    throw new Error('listener exploded')
  })
  const warningPromise = onceWarning(client)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      complete: 1,
    }),
  )
  assert.match((await warningPromise).message, /listener exploded/)
  const scrapePromise = new Promise<ScrapeData>((resolve) =>
    client.once('scrape', resolve),
  )
  conn.sendText(
    JSON.stringify({
      action: 'scrape',
      files: { [hexToBin(INFO_HASH)]: { complete: 4 } },
    }),
  )
  assert.equal((await scrapePromise).complete, 4)
})

test('scrape validates hex synchronously before queueing', async (t) => {
  const { tracker, client } = await setup(t)
  assert.throws(() => client.scrape({ infoHash: ['not-hex'] }), TypeError)
  assert.throws(() => client.scrape({ infoHash: 'zz' }), TypeError)
})

test('scrape without infoHash defaults to the client hash', async (t) => {
  const { tracker, client } = await setup(t)
  client.scrape()
  const conn = await firstConnection(tracker)
  const request = await conn.nextMessage((m) => m.action === 'scrape')
  assert.equal(request.info_hash, hexToBin(INFO_HASH))
})

test('answers with unknown or missing offer_id are ignored', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.offers !== undefined)
  let peers = 0
  let warnings = 0
  client.on('peer', () => {
    peers += 1
  })
  client.on('warning', () => {
    warnings += 1
  })
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      answer: { type: 'answer', sdp: 'v=0 fake answer' },
      offer_id: hexToBin('ee'.repeat(20)),
    }),
  )
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      answer: { type: 'answer', sdp: 'v=0 fake answer' },
    }),
  )
  await delay(50)
  assert.equal(peers, 0)
  assert.equal(warnings, 0)
})

test('offerless mode drops incoming offers', async (t) => {
  const tracker = await startFakeTracker()
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  let peers = 0
  client.on('peer', () => {
    peers += 1
  })
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      offer: { type: 'offer', sdp: 'v=0 fake offer' },
      offer_id: hexToBin('ff'.repeat(20)),
    }),
  )
  await delay(50)
  assert.equal(peers, 0)
})

/** nextMessage rescans recorded frames, so "after stop()" must be measured
 * by frame position, not by predicate match alone. */
test('stop announces but keeps the periodic timer running', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.event === 'started')
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      complete: 1,
      interval: 0.05,
    }),
  )
  await onceUpdate(client)
  client.stop()
  await conn.nextMessage((m) => m.event === 'stopped')
  const seen = conn.messages.length
  for (let i = 0; conn.messages.length === seen && i < 300; i++) await delay(10)
  const fresh = conn.messages
    .slice(seen)
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
  assert.ok(
    fresh.some((m) => m.action === 'announce' && m.event === undefined),
    'the periodic announce survives stop()',
  )
})

test('warning message warns and still processes the response', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const warningPromise = onceWarning(client)
  const updatePromise = onceUpdate(client)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      'warning message': 'rate limited',
      complete: 6,
    }),
  )
  assert.equal((await warningPromise).message, 'rate limited')
  assert.equal((await updatePromise).complete, 6)
})

test('scrape works in offerless mode', async (t) => {
  const tracker = await startFakeTracker()
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  client.scrape()
  const conn = await firstConnection(tracker)
  const request = await conn.nextMessage((m) => m.action === 'scrape')
  assert.equal(request.info_hash, hexToBin(INFO_HASH))
})

test('numwant is floored, clamped to >= 0, and null falls back to the default', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.event === 'started')
  client.update({ numwant: -1 })
  const floored = await conn.nextMessage((m) => m.numwant === 0)
  assert.equal(floored.numwant, 0)
  assert.equal(floored.event, undefined, 'update() announces carry no event')
  client.update({ numwant: 1.9 })
  assert.equal((await conn.nextMessage((m) => m.numwant === 1)).numwant, 1)
  const seen = conn.messages.length
  client.update({ numwant: null as unknown as number })
  for (let i = 0; conn.messages.length === seen && i < 300; i++) await delay(10)
  const fresh = conn.messages
    .slice(seen)
    .map((raw) => JSON.parse(raw) as Record<string, unknown>)
  assert.equal(
    fresh.find((m) => m.action === 'announce')?.numwant,
    5,
    'null numwant falls back to the default, capped to the offer count',
  )
})

test('left is not defaulted on announces', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal('left' in message, false)
})

test('stopped announces pass numwant through unclamped', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.event === 'started')
  client.stop({ numwant: 99 })
  const stopped = await conn.nextMessage((m) => m.event === 'stopped')
  assert.equal(stopped.numwant, 99)
})

test('wrtc accepts a factory returning the bundle', async (t) => {
  const tracker = await startFakeTracker()
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    wrtc: () => ({ RTCPeerConnection: FakeRtc }),
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.offers !== undefined)
  assert.equal((message.offers as unknown[]).length, 5)
})

function stubGlobalRtc(t: { after: (fn: () => unknown) => void }): void {
  const bag = globalThis as Record<string, unknown>
  const hadGlobal = 'RTCPeerConnection' in bag
  const previous = bag.RTCPeerConnection
  bag.RTCPeerConnection = FakeRtc
  t.after(() => {
    if (hadGlobal) bag.RTCPeerConnection = previous
    else delete bag.RTCPeerConnection
  })
}

test('the global RTCPeerConnection is used when no wrtc is passed', async (t) => {
  const tracker = await startFakeTracker()
  stubGlobalRtc(t)
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.offers !== undefined)
  assert.equal((message.offers as unknown[]).length, 5)
})

test('webrtc: false suppresses offers even with a global RTCPeerConnection', async (t) => {
  const tracker = await startFakeTracker()
  stubGlobalRtc(t)
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal('offers' in message, false)
})

test('announce goes out with the offers that signaled when some offer peers fail', async (t) => {
  const tracker = await startFakeTracker()
  const before = FakeRtc.instances.length
  FakeRtc.autoIceComplete = false
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    wrtc: { RTCPeerConnection: FakeRtc },
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    FakeRtc.autoIceComplete = true
    await client.destroy()
    await tracker.close()
  })
  client.start()
  for (let i = 0; FakeRtc.instances.length < before + 5 && i < 300; i++) {
    await delay(10)
  }
  const offerRtc = FakeRtc.instances.slice(before, before + 5)
  assert.equal(offerRtc.length, 5, 'start() creates one offer peer per numwant')
  offerRtc.slice(0, 2).forEach((rtc) => rtc.fail())
  offerRtc.slice(2).forEach((rtc) => rtc.completeIce())
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.offers !== undefined)
  assert.equal(
    (message.offers as unknown[]).length,
    3,
    'the announce carries only the offers that signaled',
  )
})

test('a socket error warns without reconnecting; the close that follows reconnects once', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const warnings: string[] = []
  client.on('warning', (err) => warnings.push(err.message))
  conn.destroySocket()
  await firstConnection(tracker, 2)
  assert.ok(
    warnings.some((message) => /WebSocket error/.test(message)),
    'the bare socket error surfaces as a warning',
  )
  await delay(200)
  assert.equal(tracker.connections.length, 2, 'one reconnect, not one per event')
})

test('Uint8Array ids normalize to lowercase hex and encode on the wire', async (t) => {
  const tracker = await startFakeTracker()
  const client = new Client({
    infoHash: new Uint8Array(20).fill(0xab),
    peerId: new Uint8Array(20).fill(0xcd),
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  assert.equal(client.infoHash, INFO_HASH)
  assert.equal(client.peerId, PEER_ID)
  client.start()
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal(message.info_hash, hexToBin(INFO_HASH))
  assert.equal(message.peer_id, hexToBin(PEER_ID))
})

test('a client that joins a still-connecting socket gets its announce sent', async (t) => {
  const tracker = await startFakeTracker()
  const first = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  const second = new Client({
    infoHash: OTHER_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await first.destroy()
    await second.destroy()
    await tracker.close()
  })
  first.start()
  second.start() // joins while the pooled socket is still connecting
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.info_hash === hexToBin(INFO_HASH))
  await conn.nextMessage((m) => m.info_hash === hexToBin(OTHER_HASH))
  assert.equal(tracker.connections.length, 1, 'both announces share one socket')
})

test('an announce response without complete emits no update', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  let updates = 0
  client.on('update', () => {
    updates += 1
  })
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      interval: 5,
    }),
  )
  await delay(50)
  assert.equal(updates, 0, 'update is emitted only when complete is present')
})

test('transport loss destroys the pending unanswered offers', async (t) => {
  const tracker = await startFakeTracker()
  const before = FakeRtc.instances.length
  FakeRtc.autoIceComplete = false
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    wrtc: { RTCPeerConnection: FakeRtc },
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    FakeRtc.autoIceComplete = true
    await client.destroy()
    await tracker.close()
  })
  client.start()
  for (let i = 0; FakeRtc.instances.length < before + 5 && i < 300; i++) {
    await delay(10)
  }
  const offerRtc = FakeRtc.instances.slice(before, before + 5)
  assert.equal(offerRtc.length, 5)
  const conn = await firstConnection(tracker)
  conn.close()
  for (
    let i = 0;
    offerRtc.some((rtc) => rtc.connectionState !== 'closed') && i < 300;
    i++
  ) {
    await delay(10)
  }
  assert.ok(
    offerRtc.every((rtc) => rtc.connectionState === 'closed'),
    'unanswered offers are destroyed when the transport is lost',
  )
})

test('destroy waits out the grace period when no response arrived', async (t) => {
  const { tracker, client } = await setup(t) // destroyGraceMs: 20
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const startedAt = Date.now()
  await client.destroy()
  assert.ok(
    Date.now() - startedAt >= 15,
    'the socket must be held for the grace period when a response is owed',
  )
  await delay(30)
  assert.equal(conn.closed, true)
})

test('destroy grace ends early when the tracker answers', async (t) => {
  const { tracker, client } = await setup(t, {
    timings: { ...FAST_TIMINGS, destroyGraceMs: 5000 },
  })
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const startedAt = Date.now()
  const destroyed = client.destroy()
  await delay(20)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      complete: 1,
    }),
  )
  await destroyed
  assert.ok(
    Date.now() - startedAt < 4000,
    'a response during the grace period must release the socket at once',
  )
})

/**
 * Each bad URL alone with the valid one: no entry may mask another, and the
 * valid URL must never stay pooled after the constructor throws. A URL that
 * URL accepts but the WebSocket constructor rejects (a fragment) must also
 * release the earlier tracker through the construction fallback. Scheme
 * casing is accepted, as WebSocket itself accepts it.
 */
test('malformed and non-ws announce URLs throw before pooling any socket', async (t) => {
  const tracker = await startFakeTracker()
  const valid = tracker.url.replace(/\/$/, '')
  t.after(async () => {
    await tracker.close()
  })
  for (const bad of [
    'udp://tracker.example',
    'wss://bad host',
    'ws://',
    'ws://h:99999',
  ]) {
    assert.throws(
      () =>
        new Client({
          infoHash: INFO_HASH,
          peerId: PEER_ID,
          announce: [tracker.url, bad],
          webrtc: false,
          timings: FAST_TIMINGS,
        }),
      TypeError,
      `expected a TypeError for ${bad}`,
    )
    assert.equal(
      hasPooledSocket(valid),
      false,
      `${bad} must not leave the valid URL pooled`,
    )
  }
  assert.equal(tracker.connections.length, 0)
  assert.throws(
    () =>
      new Client({
        infoHash: INFO_HASH,
        peerId: PEER_ID,
        announce: [tracker.url, 'ws://h/#x'],
        webrtc: false,
        timings: FAST_TIMINGS,
      }),
  )
  assert.equal(hasPooledSocket(valid), false)
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: 'WS://127.0.0.1:1/',
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
  })
})

/** Min interval (0.05 s) drives the periodic announce; interval: 0 must not
 * disable it, matching the original's `||` fallback. A null failure reason
 * neither warns nor short-circuits. */
test('interval falls back to min interval; null failure reason is ignored', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const updatePromise = onceUpdate(client)
  let warnings = 0
  client.on('warning', () => {
    warnings += 1
  })
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      'failure reason': null,
      complete: 2,
      interval: 0,
      'min interval': 0.05,
    }),
  )
  assert.equal((await updatePromise).complete, 2)
  const followUp = await conn.nextMessage(
    (m) => m.action === 'announce' && m.event === undefined,
  )
  assert.equal(followUp.numwant, 5)
  assert.equal(warnings, 0, 'a null failure reason neither warns nor short-circuits')
})

/** A second client keeps the shared socket open past client.destroy(), so
 * only the tracker's own destroyed guard can stop the late answer. */
test('no answer goes out after the client is destroyed', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const other = new Client({
    infoHash: OTHER_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await other.destroy()
  })
  FakeRtc.autoIceComplete = false
  try {
    conn.sendText(
      JSON.stringify({
        action: 'announce',
        info_hash: hexToBin(INFO_HASH),
        peer_id: hexToBin(FOREIGN_ID),
        offer: { type: 'offer', sdp: 'v=0 fake offer' },
        offer_id: hexToBin('ff'.repeat(20)),
      }),
    )
    await oncePeer(client)
    const pc = FakeRtc.instances.at(-1)
    assert.ok(pc)
    await client.destroy()
    assert.equal(conn.closed, false)
    pc.completeIce() // the answer would signal now, if the tracker still accepted sends
    await delay(50)
    const answered = conn.messages.some(
      (raw) =>
        (JSON.parse(raw) as Record<string, unknown>).answer !== undefined,
    )
    assert.equal(answered, false)
  } finally {
    FakeRtc.autoIceComplete = true
  }
})

test('one client throwing does not starve the other client on the shared socket', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  const other = new Client({
    infoHash: OTHER_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await other.destroy()
  })
  client.on('scrape', () => {
    throw new Error('client one exploded')
  })
  const warningPromise = onceWarning(client)
  const scrapePromise = new Promise<ScrapeData>((resolve) =>
    other.once('scrape', resolve),
  )
  conn.sendText(
    JSON.stringify({
      action: 'scrape',
      files: { [hexToBin(OTHER_HASH)]: { complete: 7 } },
    }),
  )
  assert.match((await warningPromise).message, /client one exploded/)
  assert.equal((await scrapePromise).complete, 7)
})

/** The peer was destroyed, not leaked: its RTCPeerConnection is closed. */
test('a throwing peer listener destroys the peer instead of leaking it', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  client.on('peer', () => {
    throw new Error('peer listener exploded')
  })
  const warningPromise = onceWarning(client)
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      offer: { type: 'offer', sdp: 'v=0 fake offer' },
      offer_id: hexToBin('ff'.repeat(20)),
    }),
  )
  assert.match((await warningPromise).message, /peer listener exploded/)
  assert.equal(FakeRtc.instances.at(-1)?.connectionState, 'closed')
  await delay(50)
  const answered = conn.messages.some(
    (raw) => (JSON.parse(raw) as Record<string, unknown>).answer !== undefined,
  )
  assert.equal(answered, false)
})

test('numwant NaN falls back to the default instead of stalling', async (t) => {
  const { tracker, client } = await setup(t)
  client.start({ numwant: Number.NaN })
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal(message.numwant, 5)
})

/** Frozen: the original wrote event='started' onto the caller's object in
 * start() and deleted it in update(); under strict ESM any such write here
 * throws inside the client instead of passing silently. */
test('the caller announce options object is never mutated', async (t) => {
  const { tracker, client } = await setup(t)
  const opts = Object.freeze({ uploaded: 7, downloaded: 3, numwant: 1 })
  client.start(opts)
  const conn = await firstConnection(tracker)
  const message = await conn.nextMessage((m) => m.action === 'announce')
  assert.equal(message.uploaded, 7)
  assert.equal(message.event, 'started')
  assert.deepEqual(opts, { uploaded: 7, downloaded: 3, numwant: 1 })
  client.update(opts)
  assert.deepEqual(opts, { uploaded: 7, downloaded: 3, numwant: 1 })
})

test('setInterval(0) disables the timer and null restores the 30 s default', async (t) => {
  const tracker = await startFakeTracker()
  const client = new Client({
    infoHash: INFO_HASH,
    peerId: PEER_ID,
    announce: tracker.url,
    webrtc: false,
    timings: FAST_TIMINGS,
  })
  t.after(async () => {
    await client.destroy()
    await tracker.close()
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.event === 'started')
  const baseline = conn.messages.length
  client.setInterval(0)
  t.mock.timers.tick(60_000)
  await delay(30)
  assert.equal(conn.messages.length, baseline, 'a disabled timer fires nothing')
  client.setInterval(null)
  t.mock.timers.tick(29_999)
  await delay(30)
  assert.equal(conn.messages.length, baseline, 'nothing fires before 30 s')
  t.mock.timers.tick(1)
  await conn.nextMessage((m) => m.action === 'announce' && m.event === undefined)
})

/** The transport must not arm a reconnect when the lost notify itself
 * released the last consumer: that socket would live outside the pool and
 * reconnect forever with nobody listening. */
test('a consumer releasing inside its own onLost leaves no zombie reconnect', async (t) => {
  const tracker = await startFakeTracker()
  const poolKey = tracker.url.replace(/\/$/, '')
  let release: (() => Promise<void>) | undefined
  const handle: TransportHandle = acquire(
    tracker.url,
    {
      onOpen() {},
      onMessage() {},
      onLost() {
        release?.()
      },
      onWarning() {},
    },
    FAST_TIMINGS,
  )
  release = handle.release
  t.after(async () => {
    await handle.release()
    await tracker.close()
  })
  const conn = await firstConnection(tracker)
  conn.close()
  await delay(200) // many times the 20 ms backoff
  assert.equal(tracker.connections.length, 1)
  assert.equal(hasPooledSocket(poolKey), false)
})

/** LinkedTimer's pattern: duplicate peer id => peer.destroy() inside the
 * listener. The tracker must then skip signaling, not throw into a warning
 * (simple-peer's same-tick destroying window was silent too). */
test('a consumer destroying the peer in the peer listener stays silent', async (t) => {
  const { tracker, client } = await setup(t)
  client.start()
  const conn = await firstConnection(tracker)
  await conn.nextMessage((m) => m.action === 'announce')
  client.on('peer', (peer) => {
    peer.destroy()
  })
  let warnings = 0
  client.on('warning', () => {
    warnings += 1
  })
  conn.sendText(
    JSON.stringify({
      action: 'announce',
      info_hash: hexToBin(INFO_HASH),
      peer_id: hexToBin(FOREIGN_ID),
      offer: { type: 'offer', sdp: 'v=0 fake offer' },
      offer_id: hexToBin('ff'.repeat(20)),
    }),
  )
  await delay(50)
  assert.equal(warnings, 0)
  const answered = conn.messages.some(
    (raw) => (JSON.parse(raw) as Record<string, unknown>).answer !== undefined,
  )
  assert.equal(answered, false)
})
