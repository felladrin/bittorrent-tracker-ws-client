/**
 * A scripted stand-in for RTCPeerConnection implementing the structural
 * RtcConnectionLike surface, with loopback data channels so two Peers can be
 * connected end to end without real WebRTC. The static members are the test
 * controls (autoIceComplete, failSetRemote, instances) and the instance
 * methods completeIce, fail, failIce and link drive the scenarios.
 */

import type {
  RtcApi,
  RtcConnectionLike,
  RtcDataChannelLike,
} from '../../src/peer.ts'

export class FakeDataChannel implements RtcDataChannelLike {
  binaryType = 'arraybuffer'
  readyState = 'connecting'
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onclose: (() => void) | null = null
  readonly label: string
  #partner: FakeDataChannel | undefined

  constructor(label: string) {
    this.label = label
  }

  link(partner: FakeDataChannel): void {
    this.#partner = partner
  }

  open(): void {
    if (this.readyState === 'open') return
    this.readyState = 'open'
    this.onopen?.()
  }

  send(data: ArrayBuffer | Uint8Array | string): void {
    if (this.readyState !== 'open' || this.#partner === null) {
      throw new Error('channel not open')
    }
    if (typeof data === 'string') {
      this.#partner?.onmessage?.({ data })
    } else if (data instanceof Uint8Array) {
      this.#partner?.onmessage?.({ data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) })
    } else {
      this.#partner?.onmessage?.({ data })
    }
  }

  close(): void {
    if (this.readyState === 'closed') return
    this.readyState = 'closed'
    this.onclose?.()
  }
}

export class FakeRtc implements RtcConnectionLike {
  static instances: FakeRtc[] = []
  /** Tests set this false to drive ICE completion by hand. */
  static autoIceComplete = true
  /** Tests set this true to make setRemoteDescription reject. */
  static failSetRemote = false

  iceGatheringState = 'new'
  connectionState = 'new'
  iceConnectionState: string | undefined = undefined
  localDescription: { type: string; sdp: string } | null = null
  remoteDescription: { type: string; sdp: string } | null = null
  ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null = null
  readonly dataChannelCalls: Array<{ label: string; hadConfig: boolean }> = []
  readonly config: RTCConfiguration | undefined
  #channel: FakeDataChannel | undefined
  #partner: FakeRtc | undefined
  #connected = false
  #listeners = new Map<string, Set<() => void>>()

  constructor(config?: RTCConfiguration) {
    this.config = config
    FakeRtc.instances.push(this)
  }

  createDataChannel(label: string, ...extra: unknown[]): RtcDataChannelLike {
    this.dataChannelCalls.push({ label, hadConfig: extra.length > 0 })
    this.#channel = new FakeDataChannel(label)
    return this.#channel
  }

  async createOffer(): Promise<{ type: string; sdp: string }> {
    return { type: 'offer', sdp: 'v=0\r\na=ice-options:trickle\r\nm=application 9 fake offer\r\n' }
  }

  async createAnswer(): Promise<{ type: string; sdp: string }> {
    return { type: 'answer', sdp: 'v=0\r\na=ice-options:trickle\r\nm=application 9 fake answer\r\n' }
  }

  async setLocalDescription(description: { type: string; sdp: string }): Promise<void> {
    this.localDescription = { ...description }
    if (FakeRtc.autoIceComplete) {
      queueMicrotask(() => this.completeIce())
    }
    this.#maybeConnect()
  }

  async setRemoteDescription(description: { type: string; sdp: string }): Promise<void> {
    if (FakeRtc.failSetRemote) throw new Error('fake setRemoteDescription failure')
    this.remoteDescription = { ...description }
    this.#maybeConnect()
  }

  addEventListener(type: string, listener: () => void): void {
    let set = this.#listeners.get(type)
    if (set === undefined) {
      set = new Set()
      this.#listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: () => void): void {
    this.#listeners.get(type)?.delete(listener)
  }

  close(): void {
    this.connectionState = 'closed'
  }

  completeIce(): void {
    if (this.iceGatheringState === 'complete') return
    this.iceGatheringState = 'complete'
    this.#emit('icegatheringstatechange')
  }

  fail(): void {
    this.connectionState = 'failed'
    this.#emit('connectionstatechange')
  }

  failIce(): void {
    this.iceConnectionState = 'failed'
    this.#emit('iceconnectionstatechange')
  }

  get channel(): FakeDataChannel | undefined {
    return this.#channel
  }

  link(partner: FakeRtc): void {
    this.#partner = partner
    this.#maybeConnect()
  }

  #emit(type: string): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener()
  }

  #maybeConnect(): void {
    const partner = this.#partner
    if (
      this.#connected ||
      partner === undefined ||
      this.localDescription === null ||
      this.remoteDescription === null ||
      partner.localDescription === null ||
      partner.remoteDescription === null
    ) {
      return
    }
    if (this.#channel === undefined) return
    this.#connected = true
    this.#channel.open()
    const remote = new FakeDataChannel(this.#channel.label)
    this.#channel.link(remote)
    remote.link(this.#channel)
    partner.ondatachannel?.({ channel: remote })
    remote.open()
  }
}

export const fakeRtcApi: RtcApi = FakeRtc as unknown as RtcApi

/** Flush pending microtasks and timers. */
export function tick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
