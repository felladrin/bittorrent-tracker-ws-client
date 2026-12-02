# bittorrent-tracker-ws-client

[![CI](https://github.com/felladrin/bittorrent-tracker-ws-client/actions/workflows/ci.yml/badge.svg)](https://github.com/felladrin/bittorrent-tracker-ws-client/actions/workflows/ci.yml)

A BitTorrent tracker WebSocket client for the webtorrent wire protocol, with zero runtime dependencies.

Talks to any webtorrent-compatible WebSocket tracker and connects with webtorrent peers.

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

## Documentation

- [API reference](docs/api.md): the client and peer API as TypeScript declarations
- [Behavior notes](docs/behavior.md): socket pooling, announce timers, WebRTC rules
- [Migration](docs/migration.md): differences from the JavaScript original
- [Development](docs/development.md): build, tests, browser interop check
- [Specification](docs/spec.md): the design record: constraints, wire protocol, architecture
