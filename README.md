# bittorrent-tracker-ws-client

[![CI](https://github.com/felladrin/bittorrent-tracker-ws-client/actions/workflows/ci.yml/badge.svg)](https://github.com/felladrin/bittorrent-tracker-ws-client/actions/workflows/ci.yml)

A BitTorrent tracker WebSocket client for the webtorrent wire protocol. Written from scratch in TypeScript, with zero runtime dependencies.

Talks to any webtorrent-compatible WebSocket tracker and connects with webtorrent peers. It replaces [bittorrent-tracker-websocket-client](https://github.com/felladrin/bittorrent-tracker-websocket-client).

## Features

- Zero runtime dependencies, works in browsers and Node.js >= 22.18
- Fully typed client, peers, events and announce options
- One pooled WebSocket per tracker URL, shared across clients, with reconnect and exponential backoff
- WebRTC data-channel peers over the platform `RTCPeerConnection`, or an injectable `wrtc` bundle
- Strict input validation throws at the call; runtime and protocol problems surface as `warning` events, never as unhandled `error` events

## Install

```sh
npm install github:felladrin/bittorrent-tracker-ws-client
```

The package is not on npm. npm builds it during installation (git installs run the `prepare` script).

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

The example runs as-is in a browser. On Node there is no `RTCPeerConnection`, so pass `webrtc: false` to announce without WebRTC offers, or inject a `wrtc` bundle:

```ts
const client = new Client({ infoHash, peerId, announce, webrtc: false })
client.scrape({ infoHash: otherHash })
client.on('scrape', (data) => console.log(data.infoHash, data.complete))
```

`infoHash` and `peerId` also accept 20-byte `Uint8Array` values.

## API

- `new Client(opts)`: `infoHash`, `peerId`, `announce` (string or array), optional `getAnnounceOpts`, `rtcConfig`, `wrtc`, `webrtc: false`, `timings`
- `client.start(opts?)`, `stop(opts?)`, `complete(opts?)`, `update(opts?)`: announce with the matching event (`update` sends none)
- `scrape(opts?)`: ask for swarm stats, results arrive as `scrape` events
- `setInterval(ms?)`: replace the periodic announce interval, `0` disables it, `null`/omitted restores the 30 s default
- `destroy()`: releases every tracker and pooled socket this client held, returns a promise; peers already emitted are yours to destroy
- Events: `peer`, `update`, `scrape`, `warning` (the client never emits `error`)

Peers emitted in `peer` events have `id`, `connected`, `destroyed`, `signal()`, `send(string | Uint8Array)`, `destroy()`, and the events `signal`, `connect`, `data` (`Uint8Array`), `close`, `error`, `end`.

The client and peer API is spelled out in [docs/api.md](docs/api.md); the complete export list is in `src/index.ts`.

## Documentation

- [API reference](docs/api.md): the client and peer API as TypeScript declarations
- [Behavior notes](docs/behavior.md): socket pooling, announce timers, WebRTC rules
- [Migration](docs/migration.md): differences from the JavaScript original
- [Development](docs/development.md): build, tests, browser interop check
- [Specification](docs/spec.md): the design record: constraints, wire protocol, architecture

## License

MIT, with attribution to Feross Aboukhadijeh and WebTorrent, LLC (protocol and code lineage from [bittorrent-tracker](https://github.com/webtorrent/bittorrent-tracker)).
