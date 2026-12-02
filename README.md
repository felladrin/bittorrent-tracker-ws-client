# BitTorrent Tracker WebSocket Client (TypeScript)

A BitTorrent tracker WebSocket client for the webtorrent wire protocol, rewritten from scratch in TypeScript with zero runtime dependencies.

This replaces [bittorrent-tracker-websocket-client](https://github.com/felladrin/bittorrent-tracker-websocket-client) (JavaScript, 5 runtime dependencies). The protocol is the same, so it talks to any webtorrent-compatible WebSocket tracker and connects with webtorrent peers.

What it replaces:

- `events` and `once` => a small typed event emitter
- `simple-websocket` => the platform `WebSocket` (browsers, Node >= 22.18)
- `simple-peer` => a minimal WebRTC data-channel peer over the platform `RTCPeerConnection`
- `uint8-util` => in-tree byte conversions

## Install

The package is not on npm. Install it from GitHub:

```sh
npm install github:felladrin/bittorrent-tracker-ws-client
```

npm runs the package's `prepare` script on git installs, so `dist` is built during installation and ready to import.

## Usage

```ts
import Client from 'bittorrent-tracker-ws-client'

const client = new Client({
  infoHash: '9c384bf2cd5b5d455c07832523cb26f596fe23cc', // 40 hex chars
  peerId: 'ffffffffffffffffffffffffffffffffffffffff', // 40 hex chars
  announce: ['wss://tracker.webtorrent.dev'],
})

client.on('update', (data) => console.log('swarm:', data.complete, 'seeders'))
client.on('peer', (peer) => {
  peer.on('connect', () => peer.send('hello'))
  peer.on('data', (chunk) => console.log('peer said:', new TextDecoder().decode(chunk)))
})

client.start()
```

That example runs as-is in a browser. On Node the constructor throws without `webrtc: false` or a `wrtc` bundle.

`infoHash` and `peerId` also accept 20-byte `Uint8Array` values.

On Node there is no `RTCPeerConnection`, so pass `webrtc: false` to announce without WebRTC offers (useful for announce/scrape tooling), or inject a `wrtc` bundle. The offerless form:

```ts
const client = new Client({ infoHash, peerId, announce, webrtc: false })
client.scrape({ infoHash: otherHash })
client.on('scrape', (data) => console.log(data.infoHash, data.complete))
```

## API

- `new Client(opts)`: `infoHash`, `peerId`, `announce` (string or array), optional `getAnnounceOpts`, `rtcConfig`, `wrtc`, `webrtc: false`, `timings`
- `client.start(opts?)`, `stop(opts?)`, `complete(opts?)`, `update(opts?)`: announce with the matching event (`update` sends none)
- `scrape(opts?)`: ask for swarm stats, results arrive as `scrape` events
- `setInterval(ms?)`: replace the periodic announce interval, `0` disables it, `null`/omitted restores the 30 s default
- `destroy()`: releases every tracker and pooled socket, returns a promise
- Events: `peer`, `update`, `scrape`, `warning` (the client never emits `error`)

Peers emitted in `peer` events have `id`, `connected`, `destroyed`, `signal()`, `send(string | Uint8Array)`, `destroy()`, and the events `signal`, `connect`, `data` (`Uint8Array`), `close`, `error`, `end`.

## Behavior notes

- One WebSocket per announce URL is shared by every client using it, with reconnect and exponential backoff (10 s to 1 h, plus jitter) handled once per URL.
- The tracker's `interval` replaces the periodic announce timer after `start()`.
- `webrtc: false` never sends offers, even in a browser. Without it, the constructor throws where no `RTCPeerConnection` exists.
- Data-channel payloads are `Uint8Array` (the old simple-peer based version delivered `Buffer`).
- The `port` option is gone. The old client required it outside browsers and never sent it.

## Migration from the JavaScript original

- `destroy(cb)` became `destroy(): Promise<void>`
- `Client.destroy()` actually works now (the original always threw, `foreach` typo)
- Unknown tracker actions emit a `warning` instead of tearing down the socket
- Peer `data` events deliver `Uint8Array`, so decode text with `new TextDecoder().decode(data)`
- `infoHash` and `peerId` are validated strictly: 40 hex chars or exactly 20 bytes, and hex input is lowercased
- Announce URLs must be well-formed `ws://`/`wss://` strings, or the constructor throws a `TypeError` before any socket opens
- `scrape()` throws synchronously on malformed `infoHash` hex instead of failing later
- A listener that throws during message dispatch surfaces as a `warning`; the shared socket keeps working, and a `peer` listener that throws destroys that peer
- If some offer peers fail before signaling, the announce goes out with the offers that did signal

## Development

```sh
npm ci
npm run check   # typecheck + build + tests
```

Tests run on `node --test` with native TypeScript execution, no test framework. They include a hand-rolled RFC 6455 tracker, a scripted WebRTC fake, and one live smoke test against `wss://tracker.webtorrent.dev` (skipped when the network is down or the tracker stays silent).

For a real-browser interop check, serve `examples/browser.html` over `https:` or `localhost` and open it in two tabs.

## License

MIT, with attribution to Feross Aboukhadijeh and WebTorrent, LLC (protocol and code lineage from [bittorrent-tracker](https://github.com/webtorrent/bittorrent-tracker)).
