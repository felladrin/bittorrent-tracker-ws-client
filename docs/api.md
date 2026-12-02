# API

The client and peer API as TypeScript declarations. The README shows usage; this is the reference. The complete list of exported types is in `src/index.ts`.

```ts
export default class Client {
  constructor(opts: ClientOptions)
  readonly peerId: string      // 40 hex chars
  readonly infoHash: string    // 40 hex chars
  readonly destroyed: boolean

  start(opts?: AnnounceOptions): void
  stop(opts?: AnnounceOptions): void
  complete(opts?: AnnounceOptions): void
  update(opts?: AnnounceOptions): void
  scrape(opts?: ScrapeOptions): void
  setInterval(intervalMs?: number | null): void
  destroy(): Promise<void>
}

export interface ClientOptions {
  infoHash: string | Uint8Array   // 40-char hex or 20 raw bytes
  peerId: string | Uint8Array     // 40-char hex or 20 raw bytes
  announce: string | string[]     // ws:// or wss:// URLs
  getAnnounceOpts?: () => AnnounceOptions
  rtcConfig?: RTCConfiguration    // shallow-merged over the default (see Peer)
  wrtc?: RtcBundle | (() => RtcBundle)  // { RTCPeerConnection }, injectable for Node
  webrtc?: false                  // never send offers, even when an RTCPeerConnection is available
  timings?: TransportTimings      // reconnect/grace ms; first acquirer of a URL wins
  offerTimeoutMs?: number         // ms to wait for an offer's answer before dropping it (default 50 s)
}

// Client events (typed emitter):
//   'peer'    (peer: Peer)       new WebRTC peer, ready to signal
//   'update'  (data: UpdateData) announce produced peer stats
//   'scrape'  (data: ScrapeData) one scrape result per info hash
//   'warning' (err: Error)       non-fatal (failure reason, bad JSON, ...)
// The original never emitted 'error' on Client; neither do we.

export class Peer {
  id: string | undefined                // remote peer id, hex; set by the tracker
  connected: boolean                    // reset by destroy()
  readonly destroyed: boolean

  signal(data: { type: string; sdp: string } | string): void
  send(data: string | Uint8Array): void
  destroy(): void
}
// Peer events: 'signal' ({ type, sdp }), 'connect', 'data' (Uint8Array),
// 'close', 'error', 'end'.

// Emitter surface (Client and Peer): on, once, off, emit, removeAllListeners,
// listenerCount, plus Node-compatible aliases addListener/removeListener
// (LinkedTimer calls peer.removeListener).
```
