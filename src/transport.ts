// One physical WebSocket per announce URL, shared by every tracker that uses
// it (the original's socketPool, with refcounting). The transport owns the
// socket lifecycle and the reconnect backoff; consumers only see open/message/
// lost/warning notifications.
//
// State machine: connecting -> open -> (backoff -> connecting)* and a
// terminal released state; a dead socket notifies consumers lost before
// backoff. A released transport never reconnects, and its pool entry is
// removed synchronously on last release so a late close on the old socket
// can never disturb a newer entry for the same URL.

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

function unref(timer: Timer | undefined): void {
  // In Node, timers must not hold the process open: the original unref'd all
  // of them. No-op in browsers, where Timeout has no unref.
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

  send(text: string): void {
    if (this.#state !== 'open' || this.#ws === undefined) return
    this.#expectResponse = true
    try {
      this.#ws.send(text)
    } catch {
      // The socket died between the state check and the send; the close
      // handler will drive the lost -> backoff transition.
    }
  }

  #notify(visit: (consumer: TransportConsumer) => void): void {
    for (const consumer of [...this.#consumers]) {
      try {
        visit(consumer)
      } catch (err) {
        // One consumer's exception (a throwing user listener, bad scrape
        // hex) must not starve the other consumers of this shared socket.
        try {
          consumer.onWarning(err instanceof Error ? err : new Error(String(err)))
        } catch {
          // A consumer that fails while being warned about a failure is
          // beyond helping; the socket stays healthy for the others.
        }
      }
    }
  }

  #connect(): void {
    // Terminal state: nothing may resurrect a released transport.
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
      // A consumer may release the last consumer inside its own onLost (a
      // peer close handler that destroys its client, or a throwing handler
      // warned and then destroyed); the transport is released by now and a
      // reconnect would leave a zero-consumer socket outside the pool.
      if (this.#state === 'backoff') this.#scheduleReconnect()
    }
  }

  #scheduleReconnect(): void {
    const { reconnectMinMs, reconnectMaxMs, reconnectVarianceMs } = this.timings
    const delay =
      Math.floor(Math.random() * reconnectVarianceMs) +
      Math.min(2 ** this.#retries * reconnectMinMs, reconnectMaxMs)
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
          } catch {
            // Already closing or closed; nothing to wait for anyway.
          }
        }
        // Resolved on close() being called, not on the close handshake: a
        // native close event can hang, and consumers only need the socket
        // gone from the pool.
        resolve()
      }
      if (!needsGrace || ws === undefined) {
        closeNow()
        return
      }
      // A response was still expected: give the tracker up to the grace
      // period to deliver it before cutting the socket (original
      // DESTROY_TIMEOUT behavior).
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
