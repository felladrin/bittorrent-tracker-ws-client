import { test } from 'node:test'
import assert from 'node:assert/strict'

import { Peer } from '../src/peer.ts'
import { bytesToText } from '../src/binary.ts'
import { FakeRtc, tick } from './support/fake-wrtc.ts'

test('initiator signals a trickle-free offer after ICE completion', async () => {
  FakeRtc.instances.length = 0
  const signals: Array<{ type: string; sdp: string }> = []
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  peer.on('signal', (signal) => signals.push(signal))
  await tick(10)
  assert.equal(signals.length, 1)
  assert.equal(signals[0]?.type, 'offer')
  assert.ok(!signals[0]?.sdp.includes('a=ice-options:trickle'))
  assert.ok(signals[0]?.sdp.includes('fake offer'))
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  assert.equal(pc.dataChannelCalls.length, 1)
  assert.equal(pc.dataChannelCalls[0]?.hadConfig, false)
  assert.match(pc.dataChannelCalls[0]?.label ?? '', /^[\da-f]{40}$/)
  peer.destroy()
})

test('rtcConfig shallow-merges over the default ICE servers', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({
    initiator: true,
    rtc: FakeRtc,
    rtcConfig: { iceServers: [] },
  })
  await tick(5)
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  assert.deepEqual(pc.config, { iceServers: [] })
  peer.destroy()
})

/** The expected STUN list is hardcoded, not compared against the module's
 * own constant: a wrong default must fail here. */
test('default config carries the simple-peer STUN servers', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  await tick(5)
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  assert.deepEqual(pc.config?.iceServers, [
    {
      urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'],
    },
  ])
  peer.destroy()
})

/** Two peers connect and exchange data; send(string) UTF-8 encodes into a
 * binary frame. */
test('two peers connect and exchange data', async () => {
  FakeRtc.instances.length = 0
  const initiator = new Peer({ initiator: true, rtc: FakeRtc })
  const receiver = new Peer({ initiator: false, rtc: FakeRtc })
  const pcInitiator = FakeRtc.instances.at(-2)
  const pcReceiver = FakeRtc.instances.at(-1)
  assert.ok(pcInitiator && pcReceiver)
  initiator.on('signal', (signal) => receiver.signal(signal))
  receiver.on('signal', (signal) => initiator.signal(signal))
  pcInitiator.link(pcReceiver)
  const connectedInitiator = new Promise<void>((resolve) =>
    initiator.once('connect', () => resolve()),
  )
  const connectedReceiver = new Promise<void>((resolve) =>
    receiver.once('connect', () => resolve()),
  )
  await Promise.all([connectedInitiator, connectedReceiver])
  assert.equal(initiator.connected, true)
  assert.equal(receiver.connected, true)
  assert.equal(pcInitiator.channel?.binaryType, 'arraybuffer')
  const dataPromise = new Promise<Uint8Array>((resolve) =>
    receiver.once('data', resolve),
  )
  initiator.send('hello')
  assert.deepEqual(bytesToText(await dataPromise), 'hello')
  const unicode = new Promise<Uint8Array>((resolve) =>
    receiver.once('data', resolve),
  )
  initiator.send('ação ✓')
  assert.equal(bytesToText(await unicode), 'ação ✓')
  const back = new Promise<Uint8Array>((resolve) =>
    initiator.once('data', resolve),
  )
  receiver.send(Uint8Array.from([1, 2, 3]))
  assert.deepEqual(await back, Uint8Array.from([1, 2, 3]))
  initiator.destroy()
  receiver.destroy()
})

test('connection failure surfaces as error and destroys the peer', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  const errorPromise = new Promise<Error>((resolve) =>
    peer.once('error', resolve),
  )
  pc.fail()
  assert.match((await errorPromise).message, /Connection failed/)
  assert.equal(peer.destroyed, true)
})

test('an iceConnectionState-only failure surfaces too', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  const errorPromise = new Promise<Error>((resolve) =>
    peer.once('error', resolve),
  )
  pc.failIce()
  assert.match((await errorPromise).message, /Connection failed/)
  assert.equal(peer.destroyed, true)
})

test('a closed data channel tears the whole peer down', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  const events: string[] = []
  peer.on('close', () => events.push('close'))
  peer.on('end', () => events.push('end'))
  pc.channel?.open()
  assert.equal(peer.connected, true)
  pc.channel?.close()
  assert.equal(peer.destroyed, true)
  assert.equal(peer.connected, false)
  assert.deepEqual(events, ['close', 'end'])
})

/** The channel's own onerror is a distinct failure path from the pc state
 * changes: it must surface as an error and destroy the peer too. The timeout
 * makes the test fail, not hang, if the wiring is ever removed and the error
 * event never fires. */
test('a data channel error surfaces as error and destroys the peer', { timeout: 2000 }, async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  const errorPromise = new Promise<Error>((resolve) =>
    peer.once('error', resolve),
  )
  pc.channel?.onerror?.(new Error('channel boom'))
  assert.match((await errorPromise).message, /Data channel error/)
  assert.equal(peer.destroyed, true)
})

test('signal still arrives when ICE gathering never completes', async () => {
  FakeRtc.autoIceComplete = false
  try {
    const peer = new Peer({
      initiator: true,
      rtc: FakeRtc,
      iceCompleteTimeoutMs: 50,
    })
    const signals: Array<{ type: string }> = []
    peer.on('signal', (signal) => signals.push(signal))
    await tick(150)
    assert.equal(signals.length, 1)
    assert.equal(signals[0]?.type, 'offer')
    peer.destroy()
  } finally {
    FakeRtc.autoIceComplete = true
  }
})

test('channel close emits close and end once', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  const events: string[] = []
  peer.on('close', () => events.push('close'))
  peer.on('end', () => events.push('end'))
  peer.destroy()
  peer.destroy()
  assert.deepEqual(events, ['close', 'end'])
})

test('signaling after destroy throws', async () => {
  const peer = new Peer({ initiator: false, rtc: FakeRtc })
  peer.destroy()
  assert.throws(() => peer.signal({ type: 'offer', sdp: 'x' }), /cannot signal/)
})

test('signal accepts a JSON string', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: false, rtc: FakeRtc })
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  peer.signal(JSON.stringify({ type: 'offer', sdp: 'v=0 fake offer' }))
  await tick(10)
  assert.equal(pc.remoteDescription?.type, 'offer')
  peer.destroy()
})

/** Unlike Node's EventEmitter, an unhandled 'error' here is dropped. */
test('a failing peer with no error listener does not throw', async () => {
  FakeRtc.instances.length = 0
  const peer = new Peer({ initiator: true, rtc: FakeRtc })
  const pc = FakeRtc.instances.at(-1)
  assert.ok(pc)
  pc.fail()
  assert.equal(peer.destroyed, true)
})

test('invalid signal data fails the peer', async () => {
  const peer = new Peer({ initiator: false, rtc: FakeRtc })
  const errorPromise = new Promise<Error>((resolve) => peer.once('error', resolve))
  peer.signal({ nonsense: true } as unknown as { type: string; sdp: string })
  assert.match((await errorPromise).message, /invalid signal/)
})

test('send before connect throws', () => {
  const peer = new Peer({ initiator: false, rtc: FakeRtc })
  assert.throws(() => peer.send('x'), /Not connected/)
  peer.destroy()
})
