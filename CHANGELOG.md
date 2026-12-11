# Changelog

All notable changes to `@standards-lab/web-app-sdk` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The repository's tasks take the agent-separation layout: `check` is a file task in `mise-tasks/`
  that runs the step scripts in `scripts/check/` in order, stopping at the first failure; the
  `lint`, `types`, `test`, and `preflight` tasks are gone, and under `MISE_ENV=agent`, which the
  Claude settings set, `mise.agent.toml` adds a `check:<step>` task for each step. The tools check
  `.agent/`, leaving out `.agent/state/`.
- The browser tier takes `@standards-lab/web-tooling` 0.2.0, whose `launch()` runs the browser in
  a user and network namespace of its own, reaching the tier's loopback servers through a proxy,
  so a link or address change on the machine no longer aborts the tier's page loads with
  `ERR_NETWORK_CHANGED`. The browser tier now needs `unshare`, `ip`, and unprivileged user
  namespaces, and CI and the release workflow allow them with
  `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` before the check.
- The browser tier takes `@standards-lab/web-tooling` 0.2.1, which adds macOS support to
  `launch()`, unisolated there; this repository's development stays Linux-only, its Chrome pin
  linux-x64.
- The repository's tooling takes marathon 0.27.0, Node 26.15.0, pnpm 12.29.0, ShellCheck 0.12.0,
  Go 1.27.5, chrome-headless-shell 159.0.8154.59, `@types/node` 26.6.12,
  eslint-import-resolver-typescript 4.4.6, eslint-plugin-import-x 4.20.0, globals 17.15.0,
  Prettier 3.10.2, typescript-eslint 8.75.0, and jdx/mise-action v5.6.0.
- `pnpm-lock.yaml` takes cross-spawn 7.1.2 and minimatch 11.0.12, which clear the advisories
  published against 7.0.6 and 11.0.9. Only ESLint's tooling depends on either package, so neither
  reaches a consumer.
- `test/server` takes go-core v0.15.0 and go-web-sdk v0.22.0. go-web-sdk v0.21.0 accepts an
  upload creation with no `Content-Type`, so the browser tier provokes the server's 415 problem
  with one that isn't `type/subtype`.

## [0.3.0] - 2026-11-29

### Added

- `./events/sse.js`: `sseSequence`, an `EventSequence` over a relay's server-sent event stream,
  read through the API client with its base, bearer token, and one refresh on a 401. Each event's
  `id:` is its cursor, and its `data:` is a CloudEvents 1.0 JSON-format document, with its
  extensions as top-level members and binary data as `data_base64`. A read sends one `type` query
  parameter per type and resumes with `Last-Event-ID`. A network failure before or partway through
  the stream, a clean end of its body, a 5xx, and a 429 each reconnect after `delay`, resuming
  after the last event delivered with no gap or duplicate. Each counts against `attempts`, and each
  2xx `text/event-stream` response starts the count again. The relay's
  `urn:standards-lab:problem:unknown-cursor` problem at a 4xx fails the read with an
  `UnknownCursorError` for the cursor the request sent. Any other 4xx, a 401 the refresh didn't
  cure, a 2xx that isn't `text/event-stream`, and running out of attempts fail it with a
  `StreamError`. The adapter imports no package, so it needs no peer.
- The browser tier runs the SSE adapter against `test/server`'s `GET /events`, written by
  go-web-sdk v0.20.0's `EventStream`, through a keepalive comment, a server-ended stream it
  resumes after, and an unknown cursor; the server's controls append events, end the open
  streams, and log the writes to them.

### Changed

- A read also fails with `UnknownCursorError` partway through, when a reconnecting sequence resumes
  from a cursor that a recreated stream no longer knows; the error's `cursor` is the cursor the
  sequence refused. `EventSequence.read`'s documentation names that failure. `StreamError` is also
  the error an SSE sequence's read fails with, carrying the refusal's or the last failure's
  problem.
- Currency: marathon 0.25.0, mise-action v5.4.0, and test/server's go-web-sdk v0.20.0 and go-core
  v0.14.0.

## [0.2.0] - 2026-11-27

### Added

- `./upload.js`: `createUploader`, a resumable upload client for
  draft-ietf-httpbis-resumable-upload-16 at `Upload-Draft-Interop-Version` 11 (`DRAFT_REVISION`,
  `INTEROP_VERSION`), proven against go-web-sdk v0.19.0's upload handler. `create` hashes the file
  with SHA-256 and creates the upload resource; `open` resumes one from its saved location at the
  server's offset, after a reload; an `Upload`'s `send` appends the file in chunks, reporting its
  progress, and `cancel` deletes it. Every operation resolves to a `Result` and never rejects. A
  request that gets no response, a 429, or a 5xx is repeated, within `attempts` and after `delay`,
  and an append resumes from the offset a HEAD reads; a 409 resumes from the offset it names, and
  a 413 that lowers the max-append-size resends a smaller chunk. Each request carries the
  `TokenProvider`'s bearer token, refreshed once on a 401, as the API client's do.
- The browser tier runs the uploader against `test/server`, a Go test server mounting
  go-web-sdk's upload handler, with faults and controls the tests drive.

### Changed

- The development tools pin Go 1.27.4, which the browser tier needs; `mise run install` also
  downloads the test server's Go module. `mise run currency` also reports the test server's Go
  requirements and go directive, and a draft revision newer than `DRAFT_REVISION`.
- Currency: marathon 0.24.1, chrome-headless-shell 158.0.8127.88, @types/node 26.6.11, eslint
  10.16.0, and eslint-plugin-boundaries 7.4.5.

## [0.1.0] - 2026-11-19

### Added

- The application SDK, seeded by copy from spike-html-apps-sdk at df65376 (its v0.4.0 code): a
  runtime with no runtime dependency, written in TypeScript, which tsc builds into `dist/`, each
  module's `.js` with its `.d.ts`. Each public module is a `.js` subpath with a `types` and a
  `default` condition; the internal event-stream parser isn't exported.
- `./api.js`: `createClient`, whose calls resolve to a `Result` and never reject: the decoded
  data, or an RFC 9457 `Problem` with every extension member kept, or one the client made itself
  (`urn:standards-lab:problem:` network, abort, timeout, decode, and encode). `{ as: "text" }`
  gives a body's text; `stream` reads a text/event-stream response's `ServerSentEvent`s by the
  WHATWG parsing rules; `upload` sends a body over XMLHttpRequest and reports its progress.
- `./auth.js`: the `TokenProvider` hook, which puts a bearer token on each request and is asked
  once, shared by the calls in flight, to refresh on a 401; and `anonymous`, which sends none.
- `./router.js`: `createRouter`, routing on `URLPattern` and the Navigation API under its base,
  mounting an eager or lazily loaded route's element in its outlet and the error element when a
  route fails, dispatching `change`, with `start()` and `query()` returning promises.
- `./service.js`: the domain-service types, `Endpoint`, `Service`, and `ServiceFactory`, over a
  `Client`.
- `./events.js`: the event-sequence contract: `EventSequence`, read as `Delivery`s of
  `CloudEvent`s resumable from an opaque `Cursor` by `ReadOptions`, and `UnknownCursorError` for a
  start cursor the sequence never gave out.
- `./events/nats.js`: `natsSequence`, an `EventSequence` over a JetStream stream of go-messaging's
  binary-mode CloudEvents, read over NATS's WebSocket transport, resuming from a cursor with no gap
  or duplicate across a server restart and refreshing a refused token once. It is the one module
  that imports `@nats-io/nats-core` and `@nats-io/jetstream`, the package's optional peers at
  `^3.5.0`.
- The unit tier under `node --test`, the client against a loopback server and the NATS adapter
  against a pinned nats-server, one contract suite passing for an in-memory sequence and for
  `natsSequence`; and the browser tier, the router and the upload, on
  `@standards-lab/web-tooling` v0.1.0 in a pinned chrome-headless-shell.
- Releases by tag: each `v<version>` tag marks a pack commit whose tree is the pack, the build
  included, and whose one parent is main's merge commit; its GitHub release carries the tarball.

[0.3.0]: https://github.com/standards-lab/web-app-sdk/releases/tag/v0.3.0
[0.2.0]: https://github.com/standards-lab/web-app-sdk/releases/tag/v0.2.0
[0.1.0]: https://github.com/standards-lab/web-app-sdk/releases/tag/v0.1.0
