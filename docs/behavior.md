# Behavior notes

## Socket pooling

One WebSocket per announce URL is shared by every client using it. Reconnect and exponential backoff (10 s to 1 h, plus jitter) are handled once per URL, not once per client. A client that joins a pooled socket while it is still connecting gets its announces queued and sent on open.

## Announce timers

`start()` arms a periodic announce timer (default 30 s). The tracker's `interval` replaces it after a successful announce. `setInterval(0)` disables the periodic announce; `setInterval(null)` or omitting the argument restores the 30 s default.

## WebRTC rules

- `webrtc: false` never sends offers, even in a browser. Without it, the constructor throws where no `RTCPeerConnection` exists.
- A `wrtc` bundle (or a factory returning one) overrides the global `RTCPeerConnection`.
- Data-channel payloads are `Uint8Array` (the old simple-peer based version delivered `Buffer`).
- If some offer peers fail before signaling, the announce goes out with the offers that did signal, instead of hanging.
- An unanswered outgoing offer is dropped after 50 s.

## Error handling

The client never emits `error`. Problems surface as `warning` events: tracker failure reasons, malformed responses, socket errors, and pre-connect peer errors. A listener that throws during message dispatch surfaces as a `warning`; the shared socket keeps working, and a `peer` listener that throws destroys that peer.
