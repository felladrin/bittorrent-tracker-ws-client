# Specification: bittorrent-tracker-ws-client

A from-scratch TypeScript replacement for `felladrin/bittorrent-tracker-websocket-client`
(v12.0.2), which itself is code distilled from `bittorrent-tracker` (MIT, Feross
Aboukhadijeh and WebTorrent, LLC) to work specifically on browsers.

Spec v2: revised after planning reviews by Claude and OpenCode (model
`iceman-free`); every finding below was verified against the original
`index.js`, simple-peer 9.11.1, and the real consumer `felladrin/LinkedTimer`
(`src/webview/scripts/constants/room.ts`).

The user-facing API reference lives in [api.md](api.md), the full list of
deliberate changes vs the original in [migration.md](migration.md), and the
test inventory in [development.md](development.md). This document is the
design record: constraints, wire protocol, architecture and packaging.

## Hard constraints

1. **Zero runtime dependencies.** The original depends on `events`, `once`,
   `simple-peer`, `simple-websocket`, `uint8-util`. All five are replaced with
   small in-tree code built on platform APIs.
2. **TypeScript, modern.** `strict`, `exactOptionalPropertyTypes`,
   `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedDeclarations`,
   `erasableSyntaxOnly`, `rewriteRelativeImportExtensions` (imports use `.ts`
   specifiers so `node --test` runs sources directly). ESM only. Newest stable
   `target`/`lib` the installed `tsc` supports.
3. **Runs on browsers and Node >= 22.18** (global `WebSocket`; unflagged TS
   type stripping). WebRTC activates where `RTCPeerConnection` exists, or via
   an injected `wrtc`.
4. **Wire-compatible** with the webtorrent WebSocket tracker protocol and with
   webtorrent/simple-peer offer-answer semantics, so webtorrent peers can
   connect and `LinkedTimer` works with a documented migration.
5. Dev dependencies: `typescript` and `@types/node` (types only, not shipped).
   Tests run on `node --test` with native type stripping: no test framework.

## Wire protocol (webtorrent WS tracker)

All messages are JSON text frames. Binary fields are "binary strings": 20-byte
values encoded as strings whose char codes are the raw bytes (same as
`uint8-util.hex2bin`), which `JSON.stringify` then UTF-8 encodes. This quirk is
the protocol; reproduce it exactly.

Client -> tracker announce:

```json
{ "action": "announce", "info_hash": "<bin>", "peer_id": "<bin>",
  "uploaded": 0, "downloaded": 0, "numwant": 5,
  "event": "started" | "stopped" | "completed" | undefined,
  "trackerid": "...",
  "offers": [{ "offer": { "type": "offer", "sdp": "..." }, "offer_id": "<bin>" }] }
```

- Caller options (`uploaded`, `downloaded`, `left`, ...) pass through as provided.
- Defaults: `numwant` 50, `uploaded` 0, `downloaded` 0; `getAnnounceOpts()`
  result overrides caller options (`index.js:476-483`).
- `numwant` is capped at 5 when offers are attached (original behavior).
- Offers are generated only for `started`/no-event announces; `stopped` and
  `completed` send no offers.
- Answer reply: `{ action, info_hash, peer_id, to_peer_id, answer, offer_id, trackerid? }`.

Client -> tracker scrape: `{ "action": "scrape", "info_hash": "<bin>" | "<bin>"[] }`.
`opts.infoHash`: array -> each hex converted; single hex -> converted; absent
-> this client's info hash.

Tracker -> client: `action: "announce"` (with `complete`, `incomplete`,
`interval`, `min interval`, `tracker id`, `failure reason`, `warning message`,
and/or `offer`/`answer` + `peer_id` + `offer_id`) or `action: "scrape"`
(`files: { <bin infohash>: { complete, incomplete, downloaded } }`).

Announce-response handling rules (faithful to `index.js:197-252`):

- Drop if `info_hash` is not ours. **This filter applies to announce responses
  only** — scrape responses have no top-level `info_hash`.
- Drop if `peer_id` equals ours (self).
- `failure reason`: emit `warning`, stop processing this message (no interval,
  no trackerid, no update, no offers).
- `warning message`: emit `warning`, continue.
- `interval || min interval` (seconds) replaces the periodic announce timer.
- `tracker id` is stored and echoed as `trackerid` on later announces.
- `update` is emitted only when `complete != null`, with `announce` (the URL)
  and `infoHash` (hex) added to the payload.
- Incoming `offer` + `peer_id`: create a receiver peer, set its `id`, emit
  `peer` **before** signaling the offer; the peer's answer goes back as an
  announce with `to_peer_id`, `answer`, `offer_id`.
- Incoming `answer` + `peer_id`: look up the pending offer by `offer_id`
  (hex); unknown `offer_id` is silently ignored; on match: set `id`, emit
  `peer`, signal the answer, clear the offer timeout, remove from pending.
- Scrape response: empty `files` -> `warning` "invalid scrape response";
  otherwise one `scrape` event per info hash with `announce` and `infoHash`
  added.

## Architecture (functional core, few files)

```
src/
  index.ts        public exports: Client (default), Peer, types
  client.ts       Client: option normalization, fan-out to trackers
  tracker.ts      per-(client,url) tracker: announce/scrape/interval/trackerid,
                  offer/answer routing, periodic timer
  transport.ts    pooled WebSocket per announce URL (state machine below)
  peer.ts         minimal WebRTC data-channel peer over RTCPeerConnection
  emitter.ts      small typed event emitter
  protocol.ts     message types as discriminated unions + encode/decode
  binary.ts       hex/bin/text/bytes conversions, randomBytes
```

State machines are plain closures/objects, not class hierarchies. `Client` and
`Peer` stay classes because they are event emitters (platform-shaped).

### Transport: pooled WebSocket per URL

Module-level `Map<url, Transport>`; each transport is one physical socket with
a consumer refcount (replaces the original `socketPool`, and fixes its bug
where a tracker joining a still-connecting socket never got a `connect`
listener and stayed `reconnecting` forever, `index.js:152-156`).

States: `connecting` -> `open` -> (`backoff` -> `connecting`)*; terminal
state `released`. A dead socket notifies consumers `onLost` before entering
`backoff`.

- `acquire(url)`: existing transport: `consumers++`; if it is in `backoff`,
  trigger an immediate connect attempt (the original let a new tracker connect
  at once). New transport: `consumers = 1`, connect immediately.
- `release()`: `consumers--`; on last release **delete the pool entry
  synchronously** (a late `close` on the old socket must never delete a newer
  entry for the same URL), detach all consumer listeners, then close: if a
  response was expected (set on any `send`, cleared on any inbound frame),
  wait up to 1 s for traffic before closing (original `DESTROY_TIMEOUT`),
  else close immediately. A released transport never reconnects.
- Socket `error` while consumers > 0: warn every consumer; the lost
  transition happens on the `close` that a spec-compliant WebSocket always
  fires after an error (the original reconnected on the error itself,
  `index.js:273-278`). Socket `close` while consumers > 0: treat as lost,
  silently. A close whose last consumer releases inside its own `onLost`
  must not arm a reconnect: the transport is released, and a released
  transport never reconnects.
- Lost: schedule reconnect at `min(2^retries * 10s, 1h) + rand(0..5min)`
  (original formula), `retries++` per attempt, reset on successful connect.
  All timers `.unref()` when available (Node).
- On successful connect: notify all consumers (`connect`); each consumer that
  lost a socket re-announces with default opts (no `event`) — faithful to
  `index.js:170-176`. A loss includes a failed first connect, so a client that
  never got a socket still recovers; a first successful connect adds no
  re-announce on top of the queued one.

### Tracker: per (client, URL)

- Acquires the transport on construction; releases on destroy.
- Announce/scrape while `connecting`: queued per call on next connect (the
  original queues every call, `index.js:53-58`). While the transport is in
  `backoff`: dropped (original `reconnecting` early-return, `index.js:52`).
- On transport lost: clear the periodic timer and destroy pending offer peers
  (original `destroy()` side effects on socket loss); `trackerid` survives.
- Offer timeout: an unanswered outgoing offer is destroyed after 50 s
  (original `OFFER_TIMEOUT`).
- Periodic announce timer: default 30 s armed by `start()`; replaced by
  tracker-provided `interval`; `setInterval(0)` disables it.
  `Client.setInterval(null)` or omitted restores the 30 s default (original
  `== null` behavior); the normalization happens in `Client`, the tracker's
  own default parameter fires only for `undefined`.
- URL normalization at Client level: parse with `URL`, require the `ws`/`wss`
  scheme, normalize the href, strip a trailing `/`, dedupe (original
  `index.js:383-390` did trailing-slash stripping and dedupe only).

### WebRTC peer

Matches what simple-peer 9.11.1 does with `trickle: false` and no
`channelConfig` (the original's exact usage), verified against its source:

- Default `rtcConfig` shallow-merged like simple-peer (`Object.assign({},
  default, opts.rtcConfig)`): default is
  `{ iceServers: [{ urls: ['stun:stun.l.google.com:19302',
  'stun:global.stun.twilio.com:3478'] }] }` (simple-peer `Peer.config`).
- Initiator: `createDataChannel(label)` with **no channel config** (ordered,
  reliable — simple-peer default `Peer.channelConfig = {}`), random 40-hex
  label; `createOffer` -> strip `a=ice-options:trickle` lines (simple-peer
  `filterTrickle`) -> `setLocalDescription` -> wait for ICE gathering complete
  with a 5 s cap (simple-peer `ICECOMPLETE_TIMEOUT`) -> emit `signal` with a
  plain `{ type, sdp }`.
- Receiver: `signal(offer)` -> `setRemoteDescription` -> `createAnswer` ->
  strip trickle lines -> `setLocalDescription` -> ICE complete with 5 s cap ->
  emit `signal` with the answer. `signal()` also accepts a JSON string
  (simple-peer compatibility).
- Data: `binaryType = 'arraybuffer'`; inbound frames delivered as
  `Uint8Array`; `send(string)` UTF-8 encodes into a binary frame.
  simple-peer sends strings as text frames instead; interop is unaffected
  because both sides accept either frame type on receive.
- Failure: `connectionState === 'failed'`, `iceConnectionState === 'failed'`
  (some implementations only report failure through the ICE state), or a
  channel error -> `error` event +
  destroy. The tracker wires pre-connect peer errors to a client `warning`
  (`index.js:336-348`).
- `destroy()`: close channel + pc, emit `close` and `end`, idempotent.
- `wrtc` may be an object or a factory function (original `index.js:376`);
  typed structurally (`RtcApi`), not `object`.

## Packaging

- Repo/package name: `bittorrent-tracker-ws-client` (the original repo name is
  taken by the JS project). `private: true` like the original (not on npm).
- `main`/`types` from `tsc` output (`dist/`), `exports` map,
  `engines: node >= 22.18.0`.
- MIT license file with attribution to Feross Aboukhadijeh and WebTorrent, LLC
  (protocol/code lineage) and Victor Nogueira.
- README: short (what it is, features, install, usage, links to the docs); the
  rest lives in `docs/`: `api.md` (type reference), `behavior.md` (runtime
  behavior), `migration.md` (full change list vs the original),
  `development.md` (build and tests), and `spec.md` (this design record).
- CI: GitHub Actions running `tsc --noEmit`, build, `node --test`.
