/**
 * The public Client: normalizes options, fans announces out to one tracker
 * per announce URL, and re-emits tracker events. Fire-and-forget methods are
 * synchronous; destroy() is the one async operation.
 */

import { bytesToBin, bytesToHex, hexToBytes } from './binary.ts'
import { Emitter } from './emitter.ts'
import type { Peer, RtcApi } from './peer.ts'
import type {
  AnnounceOptions,
  ScrapeData,
  ScrapeOptions,
  UpdateData,
} from './protocol.ts'
import {
  createTracker,
  DEFAULT_OFFER_TIMEOUT_MS,
  type Tracker,
  type TrackerHooks,
} from './tracker.ts'
import { defaultTimings, type TransportTimings } from './transport.ts'

const DEFAULT_ANNOUNCE_PEERS = 50

/** The wrtc bundle shape simple-peer consumers pass: an object with an
 * RTCPeerConnection constructor, or a factory returning one. */
export interface RtcBundle {
  RTCPeerConnection: RtcApi
}

export interface ClientOptions {
  /** 40-char hex string or 20 raw bytes. */
  infoHash: string | Uint8Array
  /** 40-char hex string or 20 raw bytes. */
  peerId: string | Uint8Array
  /** ws:// or wss:// URLs; trailing slashes are stripped, duplicates dropped. */
  announce: string | string[]
  /** Merged over every announce's options, overriding caller values and the
   * client's own defaults (`numwant`, `uploaded`, `downloaded`). */
  getAnnounceOpts?: (() => AnnounceOptions) | undefined
  rtcConfig?: RTCConfiguration | undefined
  /** Injectable RTCPeerConnection bundle (Node) or factory returning one. */
  wrtc?: RtcBundle | (() => RtcBundle) | undefined
  /** Set to false to never send WebRTC offers, even where an
   * RTCPeerConnection is available; otherwise, when one is unavailable,
   * construction fails instead of silently joining a swarm it can never
   * connect into. */
  webrtc?: false | undefined
  /** Reconnect/grace timings; the defaults suit production. When several
   * clients share one pooled socket, the first client to acquire the URL
   * sets the timings for every consumer that joins it afterwards. */
  timings?: TransportTimings | undefined
  /** Milliseconds to wait for the answer to an outgoing offer before that
   * offer peer is dropped; defaults to 50 s. */
  offerTimeoutMs?: number | undefined
}

/** A type alias (not an interface) so it satisfies the Emitter constraint
 * via its implicit index signature. */
export type ClientEvents = {
  peer: [peer: Peer]
  update: [data: UpdateData]
  scrape: [data: ScrapeData]
  warning: [err: Error]
}

function toIdHex(value: string | Uint8Array, name: string): string {
  if (typeof value === 'string') {
    let bytes: Uint8Array
    try {
      bytes = hexToBytes(value)
    } catch {
      throw new Error(`Option \`${name}\` must be 40 hex characters or 20 bytes`)
    }
    if (bytes.length !== 20) {
      throw new Error(`Option \`${name}\` must be 40 hex characters or 20 bytes`)
    }
    return value.toLowerCase()
  }
  if (value.length !== 20) {
    throw new Error(`Option \`${name}\` must be 40 hex characters or 20 bytes`)
  }
  return bytesToHex(value)
}

/** `webrtc: false` is authoritative: no offers, even where an
 * RTCPeerConnection is available. */
function resolveRtc(opts: ClientOptions): RtcApi | undefined {
  if (opts.webrtc === false) return undefined
  if (opts.wrtc !== undefined) {
    const bundle =
      typeof opts.wrtc === 'function' ? opts.wrtc() : opts.wrtc
    return bundle.RTCPeerConnection
  }
  const globalRtc = (globalThis as { RTCPeerConnection?: RtcApi })
    .RTCPeerConnection
  if (globalRtc !== undefined) return globalRtc
  throw new Error(
    'RTCPeerConnection is not available; pass `wrtc` or set `webrtc: false` ' +
      'to announce without offers',
  )
}

/**
 * Validate before any tracker acquires a socket, so a bad URL throws before
 * anything is created; the constructor's catch is the backstop for URLs
 * that URL accepts but the WebSocket constructor rejects. Parse with URL so
 * malformed ws(s) URLs ('wss://bad host', 'ws://', 'ws://h:99999') are
 * caught too, scheme casing ('WSS://') is accepted as WebSocket itself
 * accepts it, and 'WSS://h' / 'wss://h/' dedupe onto one pooled socket.
 */
function normalizeAnnounceUrls(announce: string | string[]): string[] {
  const list = typeof announce === 'string' ? [announce] : announce
  const invalid: string[] = []
  const urls = new Set<string>()
  for (const url of list) {
    let href: string
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        invalid.push(url)
        continue
      }
      href = parsed.href
    } catch {
      invalid.push(url)
      continue
    }
    urls.add(href.endsWith('/') ? href.slice(0, -1) : href)
  }
  if (invalid.length > 0) {
    throw new TypeError(
      `announce URLs must be well-formed ws:// or wss:// URLs: ${invalid.join(', ')}`,
    )
  }
  return [...urls]
}

export default class Client extends Emitter<ClientEvents> {
  /** This client's peer id as 40-char lowercase hex. */
  readonly peerId: string
  /** This client's info hash as 40-char lowercase hex. */
  readonly infoHash: string

  #trackers: Tracker[]
  #getAnnounceOpts: (() => AnnounceOptions) | undefined
  #destroyed = false
  #destroyPromise: Promise<void> | undefined

  /**
   * Validate ids and announce URLs, then build one tracker per URL. If
   * constructing one tracker still throws (a URL WebSocket rejects but URL
   * accepts), the trackers already built are released so no pooled socket is
   * orphaned.
   */
  constructor(opts: ClientOptions) {
    super()
    if (!opts.peerId) throw new Error('Option `peerId` is required')
    if (!opts.infoHash) throw new Error('Option `infoHash` is required')
    if (!opts.announce || (Array.isArray(opts.announce) && opts.announce.length === 0)) {
      throw new Error('Option `announce` is required')
    }
    this.peerId = toIdHex(opts.peerId, 'peerId')
    this.infoHash = toIdHex(opts.infoHash, 'infoHash')
    this.#getAnnounceOpts = opts.getAnnounceOpts
    const rtc = resolveRtc(opts)
    const infoHashBin = hexToBytes(this.infoHash)
    const peerIdBin = hexToBytes(this.peerId)
    const hooks: Omit<TrackerHooks, 'infoHashBin' | 'peerIdBin' | 'infoHashHex'> = {
      rtc,
      ...(opts.rtcConfig !== undefined ? { rtcConfig: opts.rtcConfig } : {}),
      emitPeer: (peer) => {
        this.emit('peer', peer)
      },
      emitUpdate: (data) => {
        this.emit('update', data)
      },
      emitScrape: (data) => {
        this.emit('scrape', data)
      },
      emitWarning: (err) => {
        this.emit('warning', err)
      },
      defaultAnnounceOpts: () => this.#defaultAnnounceOpts(),
      offerTimeoutMs: opts.offerTimeoutMs ?? DEFAULT_OFFER_TIMEOUT_MS,
    }
    const timings = opts.timings ?? defaultTimings
    const trackers: Tracker[] = []
    try {
      for (const url of normalizeAnnounceUrls(opts.announce)) {
        trackers.push(
          createTracker(
            url,
            {
              ...hooks,
              infoHashBin: bytesToBin(infoHashBin),
              infoHashHex: this.infoHash,
              peerIdBin: bytesToBin(peerIdBin),
            },
            timings,
          ),
        )
      }
    } catch (err) {
      for (const tracker of trackers) void tracker.destroy()
      throw err
    }
    this.#trackers = trackers
  }

  get destroyed(): boolean {
    return this.#destroyed
  }

  /** Send a `started` announce and arm the periodic announce timer. */
  start(opts: AnnounceOptions = {}): void {
    const announceOpts = this.#defaultAnnounceOpts(opts)
    announceOpts.event = 'started'
    this.#announceAll(announceOpts)
    for (const tracker of this.#trackers) tracker.setInterval()
  }

  /** Send a `stopped` announce. The periodic timer keeps running; call
   * destroy() to end announces entirely (same as the original). */
  stop(opts: AnnounceOptions = {}): void {
    const announceOpts = this.#defaultAnnounceOpts(opts)
    announceOpts.event = 'stopped'
    this.#announceAll(announceOpts)
  }

  /** Send a `completed` announce. */
  complete(opts: AnnounceOptions = {}): void {
    const announceOpts = this.#defaultAnnounceOpts(opts)
    announceOpts.event = 'completed'
    this.#announceAll(announceOpts)
  }

  /** Send an event-less announce. */
  update(opts: AnnounceOptions = {}): void {
    const announceOpts = this.#defaultAnnounceOpts(opts)
    delete announceOpts.event
    this.#announceAll(announceOpts)
  }

  /** Ask the trackers for swarm stats; results arrive as `scrape` events. */
  scrape(opts: ScrapeOptions = {}): void {
    for (const tracker of this.#trackers) tracker.scrape(opts)
  }

  /**
   * Replace the periodic announce interval on every tracker; 0 or any
   * non-positive value disables it; null or omitted restores the default.
   * null keeps the original's `== null` default (30 s) for JS callers: it
   * normalizes to undefined so the tracker's default parameter fires.
   */
  setInterval(intervalMs?: number | null): void {
    for (const tracker of this.#trackers) {
      tracker.setInterval(intervalMs ?? undefined)
    }
  }

  /** Release every tracker and pooled socket. Never rejects; repeat calls
   * return the same promise. */
  destroy(): Promise<void> {
    if (this.#destroyPromise !== undefined) return this.#destroyPromise
    this.#destroyed = true
    const trackers = this.#trackers
    this.#trackers = []
    this.#getAnnounceOpts = undefined
    this.#destroyPromise = Promise.all(
      trackers.map((tracker) => tracker.destroy()),
    ).then(() => undefined)
    return this.#destroyPromise
  }

  #defaultAnnounceOpts(opts: AnnounceOptions = {}): AnnounceOptions {
    const base: AnnounceOptions = {
      ...opts,
      numwant: opts.numwant ?? DEFAULT_ANNOUNCE_PEERS,
      uploaded: opts.uploaded ?? 0,
      downloaded: opts.downloaded ?? 0,
    }
    if (this.#getAnnounceOpts !== undefined) {
      return { ...base, ...this.#getAnnounceOpts() }
    }
    return base
  }

  #announceAll(opts: AnnounceOptions): void {
    for (const tracker of this.#trackers) tracker.announce(opts)
  }
}
