# Behavior notes

## Socket pooling

One WebSocket per announce URL is shared by every client using it. Reconnect and exponential backoff (10 s to 1 h, plus jitter) are handled once per URL, not once per client. A client that joins a pooled socket while it is still connecting gets its announces queued and sent on open. An announce attempted while the socket is down and waiting out its backoff is dropped, as in the original.

## Announce timers

`start()` arms a periodic announce timer (default 30 s). The tracker's `interval` (or `min interval`) replaces it after a successful announce. `setInterval(0)` disables the periodic announce; `setInterval(null)` or omitting the argument restores the 30 s default. A value returned by `getAnnounceOpts` wins over the client's own defaults, including on periodic and reconnect announces.

## destroy()

`destroy()` releases every tracker and pooled socket this client held and resolves once each socket is detached. Peers already emitted to the caller are not destroyed; the caller owns them.

## WebRTC rules

- `webrtc: false` never sends offers, even in a browser. Without it, the constructor throws where no `RTCPeerConnection` exists.
- A `wrtc` bundle (or a factory returning one) overrides the global `RTCPeerConnection`.
- Data-channel payloads are `Uint8Array` (the old simple-peer based version delivered `Buffer`).
- If some offer peers fail before signaling, the announce goes out with the offers that did signal, instead of hanging.
- An unanswered outgoing offer is dropped after 50 s (configurable with `offerTimeoutMs`).

## Error handling

The client never emits `error`. Problems surface as `warning` events: tracker failure reasons, malformed responses, socket errors, and pre-connect peer errors. A listener that throws during message dispatch surfaces as a `warning`; the shared socket keeps working, and a `peer` listener that throws destroys that peer.

## Wire protocol

All messages are JSON text frames. Binary fields are "binary strings": 20-byte values encoded as strings whose char codes are the raw bytes (same as the original's `uint8-util.hex2bin`), which `JSON.stringify` then UTF-8 encodes. This quirk is the protocol; reproduce it exactly.

Client -> tracker announce:

```json
{ "action": "announce", "info_hash": "<bin>", "peer_id": "<bin>",
  "uploaded": 0, "downloaded": 0, "numwant": 5,
  "event": "started" | "stopped" | "completed" | undefined,
  "trackerid": "...",
  "offers": [{ "offer": { "type": "offer", "sdp": "..." }, "offer_id": "<bin>" }] }
```

- Caller options (`uploaded`, `downloaded`, `left`, ...) pass through as provided.
- Defaults: `numwant` 50, `uploaded` 0, `downloaded` 0; `getAnnounceOpts()` result overrides caller options.
- `numwant` is capped at 5 when offers are attached.
- Offers are generated only for `started`/no-event announces; `stopped` and `completed` send no offers.
- Answer reply: `{ action, info_hash, peer_id, to_peer_id, answer, offer_id, trackerid? }`.

Client -> tracker scrape: `{ "action": "scrape", "info_hash": "<bin>" | "<bin>"[] }`. `opts.infoHash`: array -> each hex converted; single hex -> converted; absent -> this client's info hash.

Tracker -> client: `action: "announce"` (with `complete`, `incomplete`, `interval`, `min interval`, `tracker id`, `failure reason`, `warning message`, and/or `offer`/`answer` + `peer_id` + `offer_id`) or `action: "scrape"` (`files: { <bin infohash>: { complete, incomplete, downloaded } }`).

Announce-response handling rules:

- Drop if `info_hash` is not ours. **This filter applies to announce responses only** — scrape responses have no top-level `info_hash`.
- Drop if `peer_id` equals ours (self).
- `failure reason`: emit `warning`, stop processing this message (no interval, no trackerid, no update, no offers).
- `warning message`: emit `warning`, continue.
- `interval || min interval` (seconds) replaces the periodic announce timer.
- `tracker id` is stored and echoed as `trackerid` on later announces.
- `update` is emitted only when `complete != null`, with `announce` (the URL) and `infoHash` (hex) added to the payload.
- Incoming `offer` + `peer_id`: create a receiver peer, set its `id`, emit `peer` **before** signaling the offer; the peer's answer goes back as an announce with `to_peer_id`, `answer`, `offer_id`.
- Incoming `answer` + `peer_id`: look up the pending offer by `offer_id` (hex); unknown `offer_id` is silently ignored; on match: set `id`, emit `peer`, signal the answer, clear the offer timeout, remove from pending.
- Scrape response: empty `files` -> `warning` "invalid scrape response"; otherwise one `scrape` event per info hash with `announce` and `infoHash` added.
