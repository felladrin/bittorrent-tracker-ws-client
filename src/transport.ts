/**
 * One physical WebSocket per announce URL, shared by every tracker that uses
 * it (the original's socketPool, with refcounting). The transport owns the
 * socket lifecycle and the reconnect backoff; consumers only see open/message/
 * lost/warning notifications.
 *
 * State machine: connecting -> open -> (backoff -> connecting)* and a
 * terminal released state; a dead socket notifies consumers lost before
 * backoff. A released transport never reconnects, and its pool entry is
 * removed synchronously on last release so a late close on the old socket
 * can never disturb a newer entry for the same URL.
 */

import { bytesToText } from './binary.ts'

export interface TransportTimings {
  reconnectMinMs: number
  reconnectMaxMs: number
  reconnectVarianceMs: number
  destroyGraceMs: number
}

export const defaultTimings: TransportTimings = {
  reconnectMinMs: 10_000,
  reconnectMaxMs: 60 * 60_000,
  reconnectVarianceMs: 5 * 60_000,
  destroyGraceMs: 1_000,
}

/**
 * Exponential backoff with jitter: min(2^retries * min, max) plus a random
 * offset in [0, variance). Extracted as a pure function so the schedule and
 * the production defaults are testable without waiting on real timers.
 */
export function computeReconnectDelay(
  retries: number,
  timings: TransportTimings,
): number {
  const base = Math.min(
    2 ** retries * timings.reconnectMinMs,
    timings.reconnectMaxMs,
  )
  return Math.floor(Math.random() * timings.reconnectVarianceMs) + base
}

export interface TransportConsumer {
  /** The socket is open; first open or a reconnect. */
  onOpen(): void
  onMessage(text: string): void
  /** The socket died while consumers remained; a reconnect is scheduled. */
  onLost(): void
  /** A socket error occurred; each consumer surfaces it as it sees fit. */
  onWarning(err: Error): void
}

const pool = new Map<string, Transport>()

type Timer = ReturnType<typeof setTimeout>

/** In Node, timers must not hold the process open: the original unref'd all
 * of them. No-op in browsers, where Timeout has no unref. */
function unref(timer: Timer | undefined): void {
  ;(timer as { unref?: () => void } | undefined)?.unref?.()
}

function frameToText(data: unknown): string {
  if (typeof data === 'string') return data
  if (data instanceof ArrayBuffer) return bytesToText(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView
    return bytesToText(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
  }
  return String(data)
}

class Transport {
  readonly url: string
  readonly timings: TransportTimings
  #ws: WebSocket | undefined
  #state: 'connecting' | 'open' | 'backoff' | 'released' = 'connecting'
  #consumers = new Set<TransportConsumer>()
  #retries = 0
  #expectResponse = false
  #reconnectTimer: Timer | undefined
  #closePromise: Promise<void> | undefined

  constructor(url: string, timings: TransportTimings) {
    this.url = url
    this.timings = timings
    this.#connect()
  }

  attach(consumer: TransportConsumer): void {
    this.#consumers.add(consumer)
    if (this.#state === 'open') consumer.onOpen()
    else if (this.#state === 'backoff') this.#attemptNow()
  }

  detach(consumer: TransportConsumer): Promise<void> {
    this.#consumers.delete(consumer)
    if (this.#consumers.size > 0) return Promise.resolve()
    return this.#closeForGood()
  }

  /** Send when open; a send that races a dying socket is left to the close
   * handler, which drives the lost -> backoff transition. */
  send(text: string): void {
    if (this.#state !== 'open' || this.#ws === undefined) return
    this.#expectResponse = true
    try {
      this.#ws.send(text)
    } catch {}
  }

  /**
   * Deliver to every consumer with isolation: one consumer's exception (a
   * throwing user listener, bad scrape hex) must not starve the other
   * consumers of this shared socket, so it is turned into that consumer's
   * own warning. A consumer that fails while being warned is beyond
   * helping; the socket stays healthy for the others.
   */
  #notify(visit: (consumer: TransportConsumer) => void): void {
    for (const consumer of [...this.#consumers]) {
      try {
        visit(consumer)
      } catch (err) {
        try {
          consumer.onWarning(err instanceof Error ? err : new Error(String(err)))
        } catch {}
      }
    }
  }

  /**
   * Open the socket and wire its handlers. A released transport is terminal:
   * nothing may resurrect it. A consumer may release the last consumer inside
   * its own onLost (a peer close handler that destroys its client, or a
   * throwing handler warned and then destroyed), so the state is re-checked
   * before scheduling a reconnect: a released transport must not leave a
   * zero-consumer socket outside the pool.
   */
  #connect(): void {
    if (this.#state === 'released') return
    this.#state = 'connecting'
    const ws = new WebSocket(this.url)
    ws.binaryType = 'arraybuffer'
    this.#ws = ws
    ws.onopen = () => {
      if (this.#state === 'released') {
        ws.close()
        return
      }
      this.#state = 'open'
      this.#retries = 0
      this.#notify((consumer) => consumer.onOpen())
    }
    ws.onmessage = (event: MessageEvent) => {
      this.#expectResponse = false
      if (this.#state === 'released') return
      this.#notify((consumer) => consumer.onMessage(frameToText(event.data)))
    }
    ws.onerror = () => {
      if (this.#state === 'released') return
      this.#notify((consumer) =>
        consumer.onWarning(new Error(`WebSocket error for ${this.url}`)),
      )
    }
    ws.onclose = () => {
      if (this.#state === 'released') return
      this.#ws = undefined
      this.#state = 'backoff'
      this.#notify((consumer) => consumer.onLost())
      if (this.#state === 'backoff') this.#scheduleReconnect()
    }
  }

  #scheduleReconnect(): void {
    const delay = computeReconnectDelay(this.#retries, this.timings)
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined
      this.#retries += 1
      this.#connect()
    }, delay)
    unref(this.#reconnectTimer)
  }

  #attemptNow(): void {
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = undefined
    }
    this.#connect()
  }

  /**
   * Take the transport out of the pool for good and close the socket. If a
   * response was still expected, the tracker gets the grace period to
   * deliver it first (original DESTROY_TIMEOUT behavior). The promise
   * resolves on close() being called, not on the close handshake: a native
   * close event can hang, and consumers only need the socket gone from the
   * pool. An already-closing socket has nothing to wait for.
   */
  #closeForGood(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    if (pool.get(this.url) === this) pool.delete(this.url)
    this.#state = 'released'
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = undefined
    }
    const ws = this.#ws
    this.#ws = undefined
    const needsGrace =
      ws !== undefined && this.#expectResponse && ws.readyState === WebSocket.OPEN
    this.#closePromise = new Promise<void>((resolve) => {
      const closeNow = (): void => {
        if (ws !== undefined) {
          ws.onmessage = null
          ws.onclose = null
          ws.onerror = null
          try {
            ws.close()
          } catch {}
        }
        resolve()
      }
      if (!needsGrace || ws === undefined) {
        closeNow()
        return
      }
      let settled = false
      let graceTimer: Timer | undefined
      const finish = (): void => {
        if (settled) return
        settled = true
        if (graceTimer !== undefined) clearTimeout(graceTimer)
        closeNow()
      }
      graceTimer = setTimeout(finish, this.timings.destroyGraceMs)
      unref(graceTimer)
      ws.onmessage = () => finish()
      ws.onclose = () => finish()
      ws.onerror = () => finish()
    })
    return this.#closePromise
  }
}

export interface TransportHandle {
  send(text: string): void
  /** Resolves once the pooled socket is gone (after its grace period). */
  release(): Promise<void>
}

/** Shares one socket per URL among every consumer of that URL. */
export function acquire(
  url: string,
  consumer: TransportConsumer,
  timings: TransportTimings = defaultTimings,
): TransportHandle {
  let transport = pool.get(url)
  if (transport === undefined) {
    transport = new Transport(url, timings)
    pool.set(url, transport)
  }
  const shared = transport
  shared.attach(consumer)
  return {
    send: (text: string) => shared.send(text),
    release: () => shared.detach(consumer),
  }
}

/** Test seam: whether a pooled socket exists for the URL. */
export function hasPooledSocket(url: string): boolean {
  return pool.has(url)
}
