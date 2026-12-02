# Development

```sh
npm ci
npm run check   # typecheck + build + tests
```

Tests run on `node --test` with native TypeScript execution, no test framework. They include a hand-rolled RFC 6455 tracker, a scripted WebRTC fake, and one live smoke test against `wss://tracker.webtorrent.dev` (skipped when the network is down or the tracker stays silent).

For a real-browser interop check, serve `examples/browser.html` over `https:` or `localhost` and open it in two tabs.

The full design, protocol decisions and deliberate changes vs the original live in [SPEC.md](../SPEC.md).
