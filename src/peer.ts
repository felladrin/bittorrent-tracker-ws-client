/**
 * A minimal WebRTC data-channel peer, replacing simple-peer for exactly what
 * the tracker protocol needs: a non-trickle full-SDP offer/answer exchange
 * over the platform RTCPeerConnection, plus raw data-channel messages.
 *
 * Behavior mirrors simple-peer 9.11.1 with trickle disabled and the default
 * channel config (ordered, reliable), verified against its source:
 *   - default ICE servers, shallow-merged with the caller's rtcConfig;
 *   - `a=ice-options:trickle` lines stripped from local descriptions;
 *   - the signal is emitted only once ICE gathering completes, with a 5 s cap
 *     so one stalled STUN lookup cannot wedge an announce;
 *   - data-channel payloads are binary (binaryType 'arraybuffer').
 */

import { randomIdHex, textToBytes } from './binary.ts'
import { Emitter } from './emitter.ts'
import type { RtcAnswerDescription, RtcOfferDescription } from './protocol.ts'

const ICE_COMPLETE_TIMEOUT_MS = 5_000

/** Default ICE servers, same as simple-peer's `Peer.config`. */
export const defaultRtcConfig: RTCConfiguration = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] },
  ],
}

/** The subset of RTCDataChannel this peer uses; a fake can implement just it. */
export interface RtcDataChannelLike {
  binaryType: string
  readyState: string
  close(): void
  send(data: ArrayBuffer | Uint8Array | string): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: (() => void) | null
}

/** The subset of RTCPeerConnection this peer uses. */
export interface RtcConnectionLike {
  iceGatheringState: string
  connectionState: string
  iceConnectionState?: string | undefined
  localDescription?: { type: string; sdp: string } | null
  ondatachannel: ((event: { channel: RtcDataChannelLike }) => void) | null
  createDataChannel(label: string): RtcDataChannelLike
  createOffer(): Promise<{ type: string; sdp: string }>
  createAnswer(): Promise<{ type: string; sdp: string }>
  setLocalDescription(description: { type: string; sdp: string }): Promise<void>
  setRemoteDescription(description: { type: string; sdp: string }): Promise<void>
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
  close(): void
}

/** Injectable stand-in for the global RTCPeerConnection (Node, tests). */
export interface RtcApi {
  new (config?: RTCConfiguration): RtcConnectionLike
}

/**
 * A type alias (not an interface) so it satisfies the Emitter constraint via
 * its implicit index signature.
 */
export type PeerEvents = {
  signal: [description: { type: string; sdp: string }]
  connect: []
  data: [data: Uint8Array]
  close: []
  error: [err: Error]
  end: []
}

export interface PeerOptions {
  initiator: boolean
  rtc: RtcApi
  rtcConfig?: RTCConfiguration | undefined
  /** Cap on waiting for ICE gathering; tests shorten it, production keeps 5 s. */
  iceCompleteTimeoutMs?: number | undefined
}

/**
 * simple-peer's filterTrickle (its issue #354): when trickle is disabled,
 * advertise that we will not trickle candidates.
 */
function stripTrickle(sdp: string): string {
  return sdp.replace(/a=ice-options:trickle\s\n/g, '')
}

function frameToBytes(data: unknown): Uint8Array {
  if (typeof data === 'string') return textToBytes(data)
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  return new Uint8Array()
}

export class Peer extends Emitter<PeerEvents> {
  /** Remote peer id as hex, once the tracker told us who this is. */
  id: string | undefined = undefined

  #rtc: RtcApi
  #pc: RtcConnectionLike
  #channel: RtcDataChannelLike | undefined
  #initiator: boolean
  #iceTimeoutMs: number
  #destroyed = false
  #closed = false
  connected = false

  /**
   * Matches simple-peer with trickle disabled: the initiator opens the
   * default channel (ordered, reliable, random label) and starts the offer
   * right away; the responder waits for the remote channel.
   */
  constructor(options: PeerOptions) {
    super()
    this.#initiator = options.initiator
    this.#rtc = options.rtc
    this.#iceTimeoutMs = options.iceCompleteTimeoutMs ?? ICE_COMPLETE_TIMEOUT_MS
    this.#pc = new options.rtc({ ...defaultRtcConfig, ...options.rtcConfig })
    this.#pc.addEventListener('connectionstatechange', this.#onConnectionStateChange)
    this.#pc.addEventListener('iceconnectionstatechange', this.#onConnectionStateChange)
    if (options.initiator) {
      this.#channel = this.#pc.createDataChannel(randomIdHex())
      this.#wireChannel(this.#channel)
      void this.#createOffer()
    } else {
      this.#pc.ondatachannel = (event) => {
        this.#channel = event.channel
        this.#wireChannel(event.channel)
      }
    }
  }

  get destroyed(): boolean {
    return this.#destroyed
  }

  signal(data: { type: string; sdp: string } | string): void {
    if (this.#destroyed) throw new Error('cannot signal after peer is destroyed')
    let description: { type: string; sdp: string } | undefined
    if (typeof data === 'string') {
      try {
        description = JSON.parse(data) as { type: string; sdp: string }
      } catch {
        description = undefined
      }
    } else {
      description = data
    }
    if (
      description === undefined ||
      typeof description.sdp !== 'string' ||
      typeof description.type !== 'string'
    ) {
      this.#fail(new Error('signal() called with invalid signal data'))
      return
    }
    void this.#acceptSignal(description)
  }

  send(data: string | Uint8Array): void {
    if (this.#destroyed || this.#channel === undefined || this.#channel.readyState !== 'open') {
      throw new Error('Not connected')
    }
    this.#channel.send(typeof data === 'string' ? textToBytes(data) : data)
  }

  /**
   * Close the channel and pc, reset `connected` (simple-peer resets
   * _connected on destroy), then emit `close` and `end` once. Closing an
   * already-dead channel or pc is ignored. Repeat calls are a no-op.
   */
  destroy(): void {
    if (this.#destroyed) return
    this.#destroyed = true
    this.connected = false
    this.#pc.removeEventListener('connectionstatechange', this.#onConnectionStateChange)
    this.#pc.removeEventListener(
      'iceconnectionstatechange',
      this.#onConnectionStateChange,
    )
    try {
      this.#channel?.close()
    } catch {}
    try {
      this.#pc.close()
    } catch {}
    this.#emitClosed()
  }

  /**
   * simple-peer watches both states: some wrtc implementations only report
   * failures through iceConnectionState.
   */
  #onConnectionStateChange = (): void => {
    if (
      this.#pc.connectionState === 'failed' ||
      this.#pc.iceConnectionState === 'failed'
    ) {
      this.#fail(new Error('Connection failed.'))
    }
  }

  #fail(err: Error): void {
    if (this.#destroyed) return
    this.emit('error', err)
    this.destroy()
  }

  #emitClosed(): void {
    if (this.#closed) return
    this.#closed = true
    this.emit('close')
    this.emit('end')
  }

  /**
   * Wire the data channel: payloads are binary, and a closed channel means
   * the connection is over, so the whole peer tears down (simple-peer
   * destroys itself on channel close) and no half-open RTCPeerConnection
   * leaks.
   */
  #wireChannel(channel: RtcDataChannelLike): void {
    channel.binaryType = 'arraybuffer'
    channel.onopen = () => {
      if (this.#destroyed) return
      this.connected = true
      this.emit('connect')
    }
    channel.onmessage = (event) => {
      if (this.#destroyed) return
      this.emit('data', frameToBytes(event.data))
    }
    channel.onerror = () => {
      this.#fail(new Error('Data channel error'))
    }
    channel.onclose = () => {
      this.destroy()
    }
  }

  #waitForIceComplete(): Promise<void> {
    return new Promise((resolve) => {
      if (this.#pc.iceGatheringState === 'complete') {
        resolve()
        return
      }
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(cap)
        this.#pc.removeEventListener('icegatheringstatechange', check)
        resolve()
      }
      const check = (): void => {
        if (this.#pc.iceGatheringState === 'complete') finish()
      }
      const cap = setTimeout(finish, this.#iceTimeoutMs)
      ;(cap as { unref?: () => void }).unref?.()
      this.#pc.addEventListener('icegatheringstatechange', check)
    })
  }

  async #createOffer(): Promise<void> {
    try {
      const offer = await this.#pc.createOffer()
      if (this.#destroyed) return
      const description: RtcOfferDescription = {
        type: 'offer',
        sdp: stripTrickle(offer.sdp),
      }
      await this.#pc.setLocalDescription(description)
      if (this.#destroyed) return
      await this.#waitForIceComplete()
      if (this.#destroyed) return
      const local = this.#pc.localDescription
      this.emit('signal', {
        type: local?.type ?? description.type,
        sdp: local?.sdp ?? description.sdp,
      })
    } catch (err) {
      this.#fail(err instanceof Error ? err : new Error(String(err)))
    }
  }

  async #acceptSignal(description: { type: string; sdp: string }): Promise<void> {
    try {
      await this.#pc.setRemoteDescription(description)
      if (this.#destroyed) return
      if (description.type !== 'offer') return
      const answer = await this.#pc.createAnswer()
      if (this.#destroyed) return
      const local: RtcAnswerDescription = {
        type: 'answer',
        sdp: stripTrickle(answer.sdp),
      }
      await this.#pc.setLocalDescription(local)
      if (this.#destroyed) return
      await this.#waitForIceComplete()
      if (this.#destroyed) return
      this.emit('signal', {
        type: this.#pc.localDescription?.type ?? local.type,
        sdp: this.#pc.localDescription?.sdp ?? local.sdp,
      })
    } catch (err) {
      this.#fail(err instanceof Error ? err : new Error(String(err)))
    }
  }
}
