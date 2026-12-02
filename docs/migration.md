# Migration from the JavaScript original

This package replaces [bittorrent-tracker-websocket-client](https://github.com/felladrin/bittorrent-tracker-websocket-client). The wire protocol is unchanged, so trackers and peers do not care which client you use.

The old runtime dependencies are gone:

- `events` and `once` => a small typed event emitter
- `simple-websocket` => the platform `WebSocket` (browsers, Node >= 22.18)
- `simple-peer` => a minimal WebRTC data-channel peer over the platform `RTCPeerConnection`
- `uint8-util` => in-tree byte conversions

What changes for callers:

- `destroy(cb)` became `destroy(): Promise<void>`
- `Client.destroy()` actually works now (the original always threw, `foreach` typo)
- Unknown tracker actions emit a `warning` instead of tearing down the socket
- Peer `data` events deliver `Uint8Array`, so decode text with `new TextDecoder().decode(data)`
- `infoHash` and `peerId` are validated strictly: 40 hex chars or exactly 20 bytes, and hex input is lowercased
- Announce URLs must be well-formed `ws://`/`wss://` strings, or the constructor throws a `TypeError` before any socket opens
- `scrape()` throws synchronously on malformed `infoHash` hex instead of failing later
- A listener that throws during message dispatch surfaces as a `warning`; the shared socket keeps working, and a `peer` listener that throws destroys that peer
- If some offer peers fail before signaling, the announce goes out with the offers that did signal
- The `port` option is gone. The old client required it outside browsers and never sent it
