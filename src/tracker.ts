/**
 * One tracker: the (client, announce URL) pair. Builds announce/scrape
 * messages, routes responses, keeps the periodic announce timer and the
 * offer/answer bookkeeping. The socket itself is shared and lives in
 * transport.ts.
 */

import { binToHex, hexToBin, randomIdHex } from './binary.ts'
import { Peer, type RtcApi } from './peer.ts'
import {
  decodeMessage,
  isAnnounceResponse,
  isScrapeResponse,
  toUpdateData,
  type AnnounceOptions,
  type AnnounceResponse,
  type OutgoingAnnounce,
  type OutgoingOffer,
  type OutgoingScrape,
  type RtcAnswerDescription,
  type RtcOfferDescription,
  type ScrapeData,
  type ScrapeOptions,
  type ScrapeResponse,
  type UpdateData,
} from './protocol.ts'
import {
  acquire,
  defaultTimings,
  type TransportConsumer,
  type TransportHandle,
  type TransportTimings,
} from './transport.ts'

const DEFAULT_ANNOUNCE_PEERS = 50
const DEFAULT_ANNOUNCE_INTERVAL_MS = 30_000
/** Default time to wait for an answer to an outgoing offer before dropping
 * it; overridable per client via `offerTimeoutMs`. */
export const DEFAULT_OFFER_TIMEOUT_MS = 50_000
const MAX_OFFERS_PER_ANNOUNCE = 5

type Timer = ReturnType<typeof setTimeout>

export interface TrackerHooks {
  /** This client's info hash as a binary string (wire form). */
  infoHashBin: string
  /** This client's info hash as hex (payload form). */
  infoHashHex: string
  /** This client's peer id as a binary string (wire form). */
  peerIdBin: string
  /** RTCPeerConnection factory; undefined means offerless mode. */
  rtc: RtcApi | undefined
  rtcConfig?: RTCConfiguration | undefined
  /** Milliseconds to wait for an answer to an outgoing offer before the
   * offer peer is dropped. */
  offerTimeoutMs: number
  emitPeer(peer: Peer): void
  emitUpdate(data: UpdateData): void
  emitScrape(data: ScrapeData): void
  emitWarning(err: Error): void
  defaultAnnounceOpts(): AnnounceOptions
}

export interface Tracker {
  announce(opts: AnnounceOptions): void
  scrape(opts: ScrapeOptions): void
  /** undefined arms the default interval; 0 disables the periodic announce. */
  setInterval(intervalMs?: number): void
  destroy(): Promise<void>
}

function unref(timer: Timer): void {
  ;(timer as { unref?: () => void }).unref?.()
}

export function createTracker(
  url: string,
  hooks: TrackerHooks,
  timings: TransportTimings = defaultTimings,
): Tracker {
  let destroyed = false
  let connected = false
  /** Set when the socket dies, cleared on the next open. Announces are
   * dropped while set (the original's `reconnecting` early-return), and the
   * next open re-announces with default opts (no event). */
  let lost = false
  let queue: Array<() => void> = []
  let trackerId: string | undefined
  let intervalTimer: Timer | undefined
  const pendingOffers = new Map<string, { peer: Peer; timeout: Timer }>()

  const send = (params: OutgoingAnnounce | OutgoingScrape): void => {
    if (destroyed) return
    transport.send(JSON.stringify(params))
  }

  const startInterval = (intervalMs: number): void => {
    if (intervalTimer !== undefined) clearInterval(intervalTimer)
    intervalTimer = undefined
    if (intervalMs > 0) {
      intervalTimer = setInterval(() => {
        announce(hooks.defaultAnnounceOpts())
      }, intervalMs)
      unref(intervalTimer)
    }
  }

  /** The original turns pre-connect peer errors into client warnings and
   * destroys the peer; after connect the consumer owns the error. */
  const createTrackedPeer = (initiator: boolean): Peer => {
    if (hooks.rtc === undefined) throw new Error('WebRTC is not available')
    const peer = new Peer({
      initiator,
      rtc: hooks.rtc,
      ...(hooks.rtcConfig !== undefined ? { rtcConfig: hooks.rtcConfig } : {}),
    })
    const onError = (err: Error): void => {
      hooks.emitWarning(new Error(`Connection error: ${err.message}`))
      peer.destroy()
    }
    const onConnect = (): void => {
      peer.off('error', onError)
    }
    peer.on('error', onError)
    peer.once('connect', onConnect)
    return peer
  }

  /**
   * Create `numwant` offer peers and call `done` once every one of them has
   * signaled or failed. An offer is counted when it signals; a peer that
   * fails before signaling settles without one, so the announce goes out
   * with the offers that did signal instead of hanging (the original would
   * hang here). An offer whose answer never arrives is dropped after
   * OFFER_TIMEOUT_MS; the offer itself was already counted when it signaled.
   */
  const generateOffers = (
    numwant: number,
    done: (offers: OutgoingOffer[]) => void,
  ): void => {
    const offers: OutgoingOffer[] = []
    let settled = 0
    const settle = (): void => {
      settled += 1
      if (settled === numwant) done(offers)
    }
    for (let i = 0; i < numwant; i++) {
      const offerIdHex = randomIdHex()
      const peer = createTrackedPeer(true)
      let signaled = false
      const timeout = setTimeout(() => {
        pendingOffers.delete(offerIdHex)
        peer.destroy()
      }, hooks.offerTimeoutMs)
      unref(timeout)
      pendingOffers.set(offerIdHex, { peer, timeout })
      peer.once('signal', (signal) => {
        signaled = true
        offers.push({
          offer: signal as RtcOfferDescription,
          offer_id: hexToBin(offerIdHex),
        })
        settle()
      })
      peer.once('error', () => {
        const pending = pendingOffers.get(offerIdHex)
        if (pending !== undefined) {
          clearTimeout(pending.timeout)
          pendingOffers.delete(offerIdHex)
        }
        if (!signaled) {
          signaled = true
          settle()
        }
      })
    }
    if (numwant === 0) done(offers)
  }

  /**
   * Queue while the socket is still connecting, drop while it is in backoff
   * (the original's `reconnecting` early-return). In offerless mode the
   * announce carries no offers and `numwant` is the normalized hint, not
   * the caller's raw value.
   */
  const announce = (opts: AnnounceOptions): void => {
    if (destroyed) return
    if (!connected) {
      if (lost) return
      queue.push(() => announce(opts))
      return
    }
    const params: OutgoingAnnounce = {
      ...opts,
      action: 'announce',
      info_hash: hooks.infoHashBin,
      peer_id: hooks.peerIdBin,
    }
    if (trackerId !== undefined) params.trackerid = trackerId
    if (opts.event === 'stopped' || opts.event === 'completed') {
      send(params)
      return
    }
    const wanted =
      typeof opts.numwant === 'number' && Number.isFinite(opts.numwant)
        ? opts.numwant
        : DEFAULT_ANNOUNCE_PEERS
    if (hooks.rtc === undefined) {
      params.numwant = Math.max(0, Math.floor(wanted))
      send(params)
      return
    }
    const numwant = Math.max(
      0,
      Math.floor(Math.min(wanted, MAX_OFFERS_PER_ANNOUNCE)),
    )
    generateOffers(numwant, (offers) => {
      params.numwant = numwant
      params.offers = offers
      send(params)
    })
  }

  /** Hashes are validated and encoded before any queueing, so a bad hex
   * throws to the caller synchronously instead of poisoning the
   * connect-time queue. */
  const scrape = (opts: ScrapeOptions): void => {
    if (destroyed) return
    const hashes =
      Array.isArray(opts.infoHash) && opts.infoHash.length > 0
        ? opts.infoHash.map((hex) => hexToBin(hex))
        : typeof opts.infoHash === 'string' && opts.infoHash.length > 0
          ? hexToBin(opts.infoHash)
          : hooks.infoHashBin
    if (!connected) {
      if (lost) return
      queue.push(() => send({ action: 'scrape', info_hash: hashes }))
      return
    }
    send({ action: 'scrape', info_hash: hashes })
  }

  /** A throwing peer listener must not leave an untracked, open
   * RTCPeerConnection behind: destroy the peer, then let the error surface
   * as a warning through the transport's consumer isolation. */
  const emitPeerOrDestroy = (peer: Peer): void => {
    try {
      hooks.emitPeer(peer)
    } catch (err) {
      peer.destroy()
      throw err
    }
  }

  /**
   * Shared sockets carry other torrents' messages; only scrape responses
   * are unfiltered (they have no top-level info_hash). Truthiness checks
   * here are deliberate, matching the original's handling of empty and null
   * fields (index.js:197-213): a null or empty offer/answer/peer_id is
   * skipped silently, not signaled. A consumer that destroys the peer inside
   * the `peer` listener gets the silent no-op simple-peer's same-tick
   * `destroying` window gave. The original crashed on an answer without
   * offer_id (bin2hex of undefined); here requiring it just ignores the
   * malformed message, and unknown offer ids are silently ignored, as in
   * the original.
   */
  const handleAnnounceResponse = (data: AnnounceResponse): void => {
    if (data.info_hash !== hooks.infoHashBin) return
    if (data.peer_id && data.peer_id === hooks.peerIdBin) return

    const failure = data['failure reason']
    if (failure) {
      hooks.emitWarning(new Error(failure))
      return
    }
    const warning = data['warning message']
    if (warning) hooks.emitWarning(new Error(warning))

    const interval = data.interval || data['min interval']
    if (interval) startInterval(interval * 1000)

    const announcedTrackerId = data['tracker id']
    if (announcedTrackerId) trackerId = announcedTrackerId

    if (data.complete != null) {
      hooks.emitUpdate(toUpdateData(data, url, hooks.infoHashHex))
    }

    if (data.offer && data.peer_id) {
      if (hooks.rtc === undefined) return
      const remotePeerIdBin = data.peer_id
      const offerIdBin = data.offer_id
      const peer = createTrackedPeer(false)
      peer.id = binToHex(remotePeerIdBin)
      peer.once('signal', (answer) => {
        const params: OutgoingAnnounce = {
          action: 'announce',
          info_hash: hooks.infoHashBin,
          peer_id: hooks.peerIdBin,
          to_peer_id: remotePeerIdBin,
          answer: answer as RtcAnswerDescription,
          ...(offerIdBin !== undefined ? { offer_id: offerIdBin } : {}),
        }
        if (trackerId !== undefined) params.trackerid = trackerId
        send(params)
      })
      emitPeerOrDestroy(peer)
      if (!peer.destroyed) peer.signal(data.offer)
    }

    if (data.answer && data.peer_id && data.offer_id) {
      const pending = pendingOffers.get(binToHex(data.offer_id))
      if (pending !== undefined) {
        clearTimeout(pending.timeout)
        pendingOffers.delete(binToHex(data.offer_id))
        pending.peer.id = binToHex(data.peer_id)
        emitPeerOrDestroy(pending.peer)
        if (!pending.peer.destroyed) pending.peer.signal(data.answer)
      }
    }
  }

  const handleScrapeResponse = (data: ScrapeResponse): void => {
    const files = data.files ?? {}
    const keys = Object.keys(files)
    if (keys.length === 0) {
      hooks.emitWarning(new Error('invalid scrape response'))
      return
    }
    for (const infoHashBin of keys) {
      hooks.emitScrape({
        ...(files[infoHashBin] ?? {}),
        announce: url,
        infoHash: binToHex(infoHashBin),
      })
    }
  }

  /** An unknown action warns instead of tearing the socket down: the
   * original tore the tracker down and reconnected here, but a malformed
   * message must not kill a socket shared by other trackers. */
  const handleMessage = (text: string): void => {
    const message = decodeMessage(text)
    if (message === undefined) {
      hooks.emitWarning(new Error('Invalid tracker response'))
      return
    }
    if (isAnnounceResponse(message)) {
      handleAnnounceResponse(message)
    } else if (isScrapeResponse(message)) {
      handleScrapeResponse(message)
    } else {
      hooks.emitWarning(
        new Error(`invalid action in WS response: ${String(message.action)}`),
      )
    }
  }

  function createConsumer(): TransportConsumer {
    return {
      onOpen() {
        connected = true
        const wasReconnect = lost
        lost = false
        const queued = queue
        queue = []
        for (const call of queued) call()
        if (wasReconnect) announce(hooks.defaultAnnounceOpts())
      },
      onMessage(text) {
        if (destroyed) return
        handleMessage(text)
      },
      /** The original's destroy-on-close side effects: stop the periodic
       * announce and drop unanswered offers. The tracker id survives. */
      onLost() {
        connected = false
        lost = true
        queue = []
        if (intervalTimer !== undefined) {
          clearInterval(intervalTimer)
          intervalTimer = undefined
        }
        for (const { peer, timeout } of pendingOffers.values()) {
          clearTimeout(timeout)
          peer.destroy()
        }
        pendingOffers.clear()
      },
      onWarning(err) {
        if (destroyed) return
        hooks.emitWarning(err)
      },
    }
  }

  /** Acquired last: attach may invoke onOpen synchronously when the pooled
   * socket is already open, and onOpen must see fully initialized state. */
  const transport: TransportHandle = acquire(url, createConsumer(), timings)

  return {
    announce,
    scrape,
    setInterval(intervalMs = DEFAULT_ANNOUNCE_INTERVAL_MS) {
      startInterval(intervalMs)
    },
    async destroy() {
      if (destroyed) return
      destroyed = true
      if (intervalTimer !== undefined) clearInterval(intervalTimer)
      for (const { peer, timeout } of pendingOffers.values()) {
        clearTimeout(timeout)
        peer.destroy()
      }
      pendingOffers.clear()
      await transport.release()
    },
  }
}
