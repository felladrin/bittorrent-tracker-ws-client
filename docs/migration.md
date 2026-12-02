# Migration from the JavaScript original

This package replaces [bittorrent-tracker-websocket-client](https://github.com/felladrin/bittorrent-tracker-websocket-client) (v12.0.2), itself distilled from [bittorrent-tracker](https://github.com/webtorrent/bittorrent-tracker). The wire protocol is unchanged, so trackers and peers do not care which client you use.

The old runtime dependencies are gone:

- `events` and `once` => a small typed event emitter
- `simple-websocket` => the platform `WebSocket` (browsers, Node >= 22.18)
- `simple-peer` => a minimal WebRTC data-channel peer over the platform `RTCPeerConnection`
- `uint8-util` => in-tree byte conversions

## What changes for callers

- `destroy(cb)` became `destroy(): Promise<void>`. An already-destroyed client resolves immediately and repeat calls return the same promise; it never rejects. It resolves once each pooled socket the client held is detached (after its grace period), without waiting for the close handshake, because a native `close` event can hang.
- `Client.destroy()` actually works now: the original always threw (`this._trackers.foreach` typo at `index.js:470`).
- The `port` option is gone. The original required it outside browsers, stored it, and never sent it.
- The vestigial options `userAgent` and `proxyOpts` are gone (unused by the original).
- The static-style `Client._scrape` helper is gone; instance `scrape()` covers the use case.
- Unknown tracker `action` values in a response emit a `warning` and the message is ignored; the original tore the tracker down and reconnected (`index.js:192`). Tearing down a shared socket over one malformed message is worse under pooling.
- `webrtc: false` never sends offers, even where an `RTCPeerConnection` is available (offerless mode: announces carry no offers, incoming offers are dropped). When one is unavailable and the flag is absent, the constructor throws instead; the original crashed inside simple-peer. An offerless client that never answers incoming offers is a bad swarm citizen, hence opt-in. `scrape()` works in offerless mode.
- Peer `data` events deliver `Uint8Array` (simple-peer delivered `Buffer`), so decode text with `new TextDecoder().decode(data)`.
- `stop()` keeps the periodic announce timer running, exactly like the original (`index.js:405-409`); call `destroy()` to end announces.
- Unknown caller options pass through to the wire verbatim; `left` is not defaulted (trackers read `left: 0` as "seeder"). Known fields are not: the client fills `numwant`/`uploaded`/`downloaded` defaults and the tracker always sets `action`, `info_hash`, `peer_id` and `trackerid`.
- `infoHash` and `peerId` are validated strictly: 40 hex chars or exactly 20 bytes, else the constructor throws; hex input is lowercased for storage. The original accepted any string and used it as-is.
- Announce URLs must be well-formed `ws://`/`wss://` strings, or the constructor throws a `TypeError` before any tracker acquires a socket. The original accepted `Buffer` URLs and let the WebSocket constructor fail later, mid-construction.
- `scrape()` validates and encodes its `infoHash` hex synchronously, so bad hex throws to the caller instead of surfacing from the connect-time queue.
- If some offer peers fail before signaling, the announce goes out with the offers that did signal (partial). The original would never send it.
- A listener that throws during message dispatch surfaces as a `warning` on that client; the shared socket and the other consumers are unaffected. A `peer` listener that throws destroys that peer first, so no open `RTCPeerConnection` is left untracked.
- `numwant` is floored and clamped to `>= 0` on started and periodic announces (non-finite values fall back to the default); `stopped` and `completed` pass the caller's value through, as in the original.
- A socket `error` only warns; the lost transition and reconnect happen on the following `close`, which spec-compliant WebSockets always fire, so one failure produces one reconnect instead of the original's two racing ones (`index.js:273-278`).
- The caller's announce options object is never mutated; the original wrote `numwant`/`uploaded`/`event` onto it and deleted `event` afterwards.
- An answer without `offer_id` is ignored; the original crashed (`bin2hex(undefined)` inside the socket handler, `index.js:241`).
- A peer `error` event with no listener is dropped; simple-peer extends `EventEmitter`, where an unhandled `error` throws.
- ICE completion waits on `iceGatheringState === 'complete'` with the 5 s cap starting at `setLocalDescription`; simple-peer also completes on the null end-of-candidates candidate and starts its cap at the first candidate. Ours can never hang and is never earlier; on a platform that never reports gathering complete the signal is delayed to the cap.
