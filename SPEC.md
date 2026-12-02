# SPEC: bittorrent-tracker-ws-client

A from-scratch TypeScript replacement for `felladrin/bittorrent-tracker-websocket-client`
(v12.0.2), which itself is code distilled from `bittorrent-tracker` (MIT, Feross
Aboukhadijeh and WebTorrent, LLC) to work specifically on browsers.

## Hard constraints

1. **Zero runtime dependencies.** The original depends on `events`, `once`,
   `simple-peer`, `simple-websocket`, `uint8-util`. All five are replaced with
   small in-tree code built on platform APIs.
2. **TypeScript, modern.** `strict` + `exactOptionalPropertyTypes` +
   `noUncheckedIndexedAccess` + `verbatimModuleSyntax` + `isolatedDeclarations`.
   ESM only. Target the newest stable `lib`/`target` the installed `tsc` supports.
3. **Runs on browsers and Node >= 22** (native global `WebSocket`). WebRTC
   features activate only where `RTCPeerConnection` exists (browsers), or via an
   injected `wrtc` object.
4. **Wire-compatible** with the webtorrent WebSocket tracker protocol (same JSON
   messages, same binary-string encodings) and with webtorrent/simple-peer
   offer/answer semantics, so peers from webtorrent can connect.
5. Dev dependencies: `typescript` and `@types/node` (types only, not shipped).
   Tests run on `node --test` with native TS type stripping: no test framework.

## Public API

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
  setInterval(intervalMs?: number): void
  destroy(): Promise<void>
}

export interface ClientOptions {
  infoHash: string | Uint8Array   // hex or 20 raw bytes
  peerId: string | Uint8Array     // hex or 20 raw bytes
  announce: string | string[]     // ws:// or wss:// URLs
  port?: number
  getAnnounceOpts?: () => AnnounceOptions
  rtcConfig?: RTCConfiguration
  wrtc?: Pick<typeof globalThis, 'RTCPeerConnection'> | object  // injectable for Node
}

// Events (typed emitter, no dependency):
//   'peer'    (peer: Peer)              new WebRTC peer, ready to signal
//   'update'  (data: UpdateData)        announce produced peer stats
//   'scrape'  (data: ScrapeData)        one scrape result per info hash
//   'warning' (err: Error)              non-fatal (tracker failure reason, bad JSON, ...)
```

Differences from the original API (deliberate modernizations):

- `destroy(cb)` becomes `destroy(): Promise<void>`; same for any callback-style
  surface. Events and fire-and-forget announce methods stay synchronous.
- `port` is optional everywhere (the original required it outside browsers but
  never used it). When given, it is sent as `port` in announce params.
- Vestigial options `userAgent`, `proxyOpts` are dropped (unused by the original).
- The original's `Client._scrape` static-style helper is dropped; instance
  `scrape()` covers the use case.
- The original's `Client.destroy()` had a fatal typo (`this._trackers.foreach`);
  fixed by rewrite.

## Wire protocol (webtorrent WS tracker)

All messages are JSON text frames. Binary fields are "binary strings": 20-byte
values encoded as strings whose char codes are the raw bytes (same as
`uint8-util.hex2bin`), which `JSON.stringify` then UTF-8 encodes. This quirk is
the protocol; reproduce it exactly.

Client -> tracker announce:

```json
{ "action": "announce", "info_hash": "<bin>", "peer_id": "<bin>",
  "uploaded": 0, "downloaded": 0, "left": 0, "numwant": 5,
  "event": "started" | "stopped" | "completed" | undefined,
  "trackerid": "...", "port": 6881,
  "offers": [{ "offer": { "type": "offer", "sdp": "..." }, "offer_id": "<bin>" }] }
```

- `numwant` is capped at 5 when offers are attached (original behavior).
- Offers are generated only for `started`/no-event announces; `stopped` and
  `completed` send no offers.
- Answer reply: `{ action, info_hash, peer_id, to_peer_id, answer, offer_id, trackerid? }`.

Client -> tracker scrape: `{ "action": "scrape", "info_hash": "<bin>" | "<bin>"[] }`.

Tracker -> client: `action: "announce"` (with `complete`, `incomplete`,
`interval`, `min interval`, `tracker id`, `failure reason`, `warning message`,
and/or `offer`/`answer` + `peer_id` + `offer_id`) or `action: "scrape"`
(`files: { <bin infohash>: { complete, incomplete, downloaded } }`).

Messages whose `info_hash` is not ours are ignored (shared sockets); a message
whose `peer_id` equals ours is ignored (self).

## Architecture (functional core, few files)

```
src/
  index.ts        public exports: Client, types, Peer
  client.ts       Client: option normalization, fan-out to trackers
  tracker.ts      per-(client,url) tracker: announce/scrape/interval/trackerid,
                  offer/answer routing, interval from tracker response
  transport.ts    pooled WebSocket per announce URL: refcount, connect,
                  exponential-backoff reconnect (10s..1h + 0..5min jitter),
                  graceful last-consumer close (1s grace if response expected)
  peer.ts         minimal WebRTC data-channel peer over RTCPeerConnection
                  (trickle:false: wait for ICE gathering complete, then emit
                  'signal' with localDescription); initiator and receiver roles
  emitter.ts      small typed event emitter (on/once/off/emit/removeAllListeners)
  protocol.ts     message types as discriminated unions + encode/decode helpers
  binary.ts       hex/bin/text/bytes conversions, randomBytes (crypto.getRandomValues)
```

State machines are plain closures/objects, not class hierarchies. `Client` and
`Peer` stay classes because they are event emitters (platform-shaped).

### Transport pooling

One physical WebSocket per announce URL shared by every tracker using it
(module-level `Map<url, PooledSocket>` with a consumer count), exactly like the
original `socketPool`. Reconnect lives in the transport (single backoff per URL)
instead of per tracker as in the original; trackers re-issue their `started`
announce on each (re)connect, matching the original's observable behavior.

### WebRTC peer

- Initiator: `new RTCPeerConnection(rtcConfig)`, `createDataChannel(name,
  { ordered: false, maxRetransmits: 0 })`, `createOffer`, `setLocalDescription`,
  wait for `icegatheringstate === 'complete'`, emit `signal` with
  `pc.localDescription` (`{ type: 'offer', sdp }`).
- Receiver: on `signal(offer)`: create pc, `setRemoteDescription(offer)`,
  `createAnswer`, `setLocalDescription`, wait for gathering complete, emit
  `signal` with the answer.
- Data: raw `ArrayBuffer` through `RTCDataChannel` (`binaryType = 'arraybuffer'`).
- Peer events: `signal`, `connect`, `data`, `close`, `error`, `end`; methods
  `signal(data)`, `send(data)`, `destroy()`. This mirrors the slice of the
  simple-peer API the tracker protocol actually uses.
- Offer timeout: an unanswered offer is discarded after 50 s (original
  `OFFER_TIMEOUT`).
- When no `RTCPeerConnection` is available and none was injected: announces go
  out **without offers** and a single `warning` is emitted once per client.
  (The original crashed in that case; announcing without offers is valid on the
  wire and makes the library usable for announce/scrape on Node.)

## Announce behavior details (faithful to original)

- Defaults: `numwant` 50 (capped to 5 with offers), `uploaded` 0, `downloaded` 0;
  merged with `getAnnounceOpts()` result on every announce.
- Announce/scrape while not connected: queued once on the transport's next
  connect (original `socket.once('connect', ...)` behavior).
- Tracker `interval`/`min interval` (seconds) replaces the periodic announce
  timer (`interval * 1000` ms); `start()` arms the default 30 s timer.
- `tracker id` from responses is echoed as `trackerid` on later announces.
- Reconnect backoff: `min(2^retries * 10s, 1h) + rand(0..5min)`; retries reset
  on successful connect.
- Destroy: stop timers, destroy peers, release pooled socket; if a response was
  still expected, wait up to 1 s for traffic before closing (original
  `DESTROY_TIMEOUT`).

## Testing (zero-dependency)

- `node --test` with native type stripping; `node:assert/strict`.
- A test-only WebSocket server (~120 lines, `node:http` upgrade + RFC 6455
  framing with `node:crypto`) stands in for a tracker: asserts exact request
  JSON, drives scripted responses (announce/update/offer/answer/scrape/failure).
- Unit tests: binary conversions, typed emitter, protocol encode/decode.
- Integration tests against the fake tracker: start/stop/complete/update flows,
  interval handling, trackerid echo, scrape fan-out, reconnect + backoff (with
  short injected timings), pooling refcount, destroy grace.
- WebRTC paths are tested with a fake `wrtc` (scripted RTCPeerConnection stub)
  since Node has no RTCPeerConnection.
- One live smoke test against `wss://tracker.webtorrent.dev` (skipped when the
  network is unavailable).

## Packaging

- Repo/package name: `bittorrent-tracker-ws-client` (the original repo name is
  taken by the JS project). `private: true` like the original (not on npm).
- `main`/`types` from `tsc` output (`dist/`), `exports` map, `engines: node >= 22`.
- MIT license file with attribution to Feross Aboukhadijeh and WebTorrent, LLC
  (protocol/code lineage) and Victor Nogueira.
- README: what it is, why (zero deps), install from git, API docs, browser +
  Node examples, protocol notes.
- CI: GitHub Actions running `tsc --noEmit`, build, `node --test`.

## Open questions for reviewers

1. Transport-level reconnect (single backoff per URL) vs the original's
   per-tracker reconnect: any observable downside?
2. `destroy(): Promise<void>` vs keeping the `cb` style: right call for a
   from-scratch replacement?
3. Announce-without-offers + one warning when `RTCPeerConnection` is missing:
   better than the original's crash, or should it be opt-in?
4. Anything in the original's behavior that this spec drops or changes silently
   that should not be?
