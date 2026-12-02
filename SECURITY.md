# Security Policy

## Supported versions

Security fixes target the latest release. The package is installed from git and is not published to npm, so pin your dependency to a tag (`github:felladrin/bittorrent-tracker-ws-client#v1.0.0`) rather than a moving branch. A fix lands on `main` and ships as a new tag; older tags are not back-patched unless the severity warrants it.

## Reporting a vulnerability

Report suspected vulnerabilities privately through GitHub's [private vulnerability reporting](https://github.com/felladrin/bittorrent-tracker-ws-client/security/advisories/new). Do not open a public issue, and do not post details in a pull request.

You can expect an acknowledgement within a few business days and a fix or a reasoned decline within a month. Coordinated disclosure is welcome: give time for a patch before going public.

## Scope

This covers the client code in this repository. It does not cover the trackers you point it at, the WebRTC implementation of the browser or `wrtc` bundle you run it on, or the security of the peer-to-peer connections it helps establish. Announce and scrape traffic is only as private as the `ws://` or `wss://` URL you configure; prefer `wss://`.
