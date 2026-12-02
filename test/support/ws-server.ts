/**
 * A minimal WebSocket server standing in for a webtorrent tracker, built on
 * node:http + node:crypto only (RFC 6455 framing, text frames, close, ping).
 */

import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface FakeConnection {
  /** Raw JSON strings received, in order. */
  messages: string[]
  /** Parsed JSON of the next message matching pred (default: next one). */
  nextMessage(
    pred?: (message: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>
  sendText(text: string): void
  /** Server-initiated close (drives the client's reconnect path). */
  close(): void
  /** Abrupt TCP reset, no close frame: the client sees an error, then a close. */
  destroySocket(): void
  readonly closed: boolean
}

export interface FakeTracker {
  url: string
  connections: FakeConnection[]
  last(): FakeConnection
  /** Refuse the next N upgrade attempts (drive first-connect failures). */
  refuseUpgrades(n: number): void
  close(): Promise<void>
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length
  let header: Buffer
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

interface Waiter {
  pred: (message: Record<string, unknown>) => boolean
  resolve: (message: Record<string, unknown>) => void
  reject: (err: Error) => void
}

class Connection implements FakeConnection {
  readonly messages: string[] = []
  closed = false
  #buffer = Buffer.alloc(0)
  #waiters: Waiter[] = []

  readonly socket: Duplex

  constructor(socket: Duplex) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => this.#onData(chunk))
    socket.on('close', () => {
      this.closed = true
    })
  }

  nextMessage(
    pred: (message: Record<string, unknown>) => boolean = () => true,
    timeoutMs = 2000,
  ): Promise<Record<string, unknown>> {
    for (const raw of this.messages) {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (pred(parsed)) return Promise.resolve(parsed)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters = this.#waiters.filter((waiter) => waiter.resolve !== resolve)
        reject(new Error('timed out waiting for a matching tracker message'))
      }, timeoutMs)
      timer.unref()
      this.#waiters.push({
        pred,
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
    })
  }

  sendText(text: string): void {
    this.socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')))
  }

  close(): void {
    if (this.closed) return
    this.socket.write(encodeFrame(0x8, Buffer.alloc(0)))
    this.socket.destroy()
    this.closed = true
  }

  destroySocket(): void {
    if (this.closed) return
    this.socket.destroy()
    this.closed = true
  }

  #onData(chunk: Buffer): void {
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    for (;;) {
      const frame = this.#takeFrame()
      if (frame === undefined) return
      const { opcode, payload } = frame
      if (opcode === 0x1) {
        const text = payload.toString('utf8')
        this.messages.push(text)
        this.#drain(payload.toString('utf8'))
      } else if (opcode === 0x8) {
        this.closed = true
        this.socket.destroy()
        return
      } else if (opcode === 0x9) {
        this.socket.write(encodeFrame(0xa, payload))
      }
    }
  }

  #takeFrame(): { opcode: number; payload: Buffer } | undefined {
    const buf = this.#buffer
    if (buf.length < 2) return undefined
    const opcode = (buf[0] ?? 0) & 0x0f
    const masked = ((buf[1] ?? 0) & 0x80) !== 0
    let length = (buf[1] ?? 0) & 0x7f
    let offset = 2
    if (length === 126) {
      if (buf.length < 4) return undefined
      length = buf.readUInt16BE(2)
      offset = 4
    } else if (length === 127) {
      if (buf.length < 10) return undefined
      length = Number(buf.readBigUInt64BE(2))
      offset = 10
    }
    let maskKey: Buffer | undefined
    if (masked) {
      if (buf.length < offset + 4) return undefined
      maskKey = buf.subarray(offset, offset + 4)
      offset += 4
    }
    if (buf.length < offset + length) return undefined
    const payload = Buffer.from(buf.subarray(offset, offset + length))
    if (maskKey !== undefined) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] = (payload[i] ?? 0) ^ (maskKey[i % 4] ?? 0)
      }
    }
    this.#buffer = buf.subarray(offset + length)
    return { opcode, payload }
  }

  #drain(text: string): void {
    if (this.#waiters.length === 0) return
    const parsed = JSON.parse(text) as Record<string, unknown>
    const remaining: Waiter[] = []
    let matched = false
    for (const waiter of this.#waiters) {
      if (!matched && waiter.pred(parsed)) {
        matched = true
        waiter.resolve(parsed)
      } else {
        remaining.push(waiter)
      }
    }
    this.#waiters = remaining
  }
}

export async function startFakeTracker(): Promise<FakeTracker> {
  const connections: FakeConnection[] = []
  let refused = 0
  const server: Server = createServer((_req, res) => {
    res.writeHead(426)
    res.end()
  })
  server.on('upgrade', (req, socket) => {
    if (refused > 0) {
      refused -= 1
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        '\r\n',
    )
    connections.push(new Connection(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return {
    url: `ws://127.0.0.1:${address.port}/`,
    connections,
    last(): FakeConnection {
      const connection = connections.at(-1)
      if (connection === undefined) throw new Error('no connection yet')
      return connection
    },
    refuseUpgrades(n: number): void {
      refused = n
    },
    close(): Promise<void> {
      for (const connection of connections) connection.close()
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
