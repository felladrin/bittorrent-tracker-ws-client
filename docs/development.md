# Development

```sh
npm ci
npm run check   # typecheck + build + tests
```

## Tests

Tests run on `node --test` with native TypeScript execution and `node:assert/strict`, no test framework.

- A hand-rolled WebSocket tracker (`node:http` upgrade + RFC 6455 framing with `node:crypto`) stands in for a real tracker: it records every request frame so tests assert on the parsed JSON, drives scripted responses (announce, update, offer, answer, scrape, failure), and can drop connections to exercise reconnect.
- Unit tests cover the binary conversions, the typed emitter, and protocol encode/decode.
- Integration tests against the fake tracker cover the start/stop/complete/update flows, queue-while-connecting and drop-while-backoff, interval handling, trackerid echo, scrape fan-out and the empty-scrape warning, reconnect with backoff (short injected timings), re-announce without `event` after reconnect, socket-error warnings with a single reconnect on the following close, pooling refcounts (destroy one of many, join while connecting, join during backoff), raw-byte ids, missing-`complete` responses, destroy grace, unknown-action warnings, and self/non-matching message filtering.
- WebRTC paths run against a scripted fake `wrtc` (offer/answer exchange, ICE-complete cap, channel config defaults, failure to warning, partial offer failure) and a fake global `RTCPeerConnection` (browser path, `webrtc: false` override).
- One live smoke test runs against `wss://tracker.webtorrent.dev`, skipped when the network is down or the tracker stays silent for 20 s.

For a real-browser interop check, serve `examples/browser.html` over `https:` or `localhost` and open it in two tabs; a fake `wrtc` cannot prove real WebRTC interop.

The design record (constraints, wire protocol, architecture) lives in [spec.md](spec.md).
