# Development

This page holds the reasoning behind the repository's configuration and tests. The
[README](../README.md#development) lists the tasks.

## Tools

`mise.toml` pins every tool the tasks run, and no task installs a missing one:
`task.run_auto_install` is off, and `mise run install` is the one task that reads the network.
Each step of the check, and the build, runs `scripts/preflight.sh`, which fails naming that command
when a tool the step needs is missing.

- **nats-server** is the NATS adapter's test server, which `test/unit/nats-server.ts` starts per
  suite on the loopback address. mise's registry maps it to `github:nats-io/nats-server`.
- **chrome-headless-shell** is the browser tier's browser. Chrome for Testing publishes no
  checksums, so each bump takes the sha256 and size from the download by hand. mise caches a
  download by its checksum, so a version bumped without its own sha256 installs the old build; the
  preflight compares the installed browser's version with the pin and fails, naming the sha256, when
  they differ.
- **go** builds the browser tier's upload and event server, `test/server`, a Go module of its own
  that requires go-web-sdk. `mise run install` downloads the module into Go's module cache, and the
  browser tier builds it from the cache alone (`GOPROXY=off`), so the check reads no network. The
  browser tier's preflight fails when the installed go isn't the pin, and names `mise run install`
  when go is missing or the module isn't in the cache.
- **The browser tier's machine** needs util-linux's `unshare`, iproute2's `ip`, and unprivileged
  user namespaces: web-tooling's `launch()` runs the browser in a user and network namespace of
  its own, reaching the tier's loopback servers through a proxy, and rejects, naming what is
  missing, before it starts anything. Its
  [README](https://github.com/standards-lab/web-tooling#readme) gives the details.
- **actionlint** shellchecks each workflow's `run:` block too, with the pinned shellcheck.
- The test type-check runs after the build: the tests import the package by its name, which
  resolves to `dist/`'s declarations.

## TypeScript

`tsconfig.json` builds `src/` into `dist/`, and the check's source type-check checks the same
sources with `--noEmit`. `tsconfig.test.json` type-checks the tests and the agent area, `.agent/`,
leaving out its state. `tsconfig.json`'s `lib` includes `esnext.disposable`, which declares
`Symbol.asyncDispose`: `@nats-io/nats-core`'s declarations name it, and `skipLibCheck: false`
checks them. No source uses it. `scripts/build.sh` copies a handwritten `.d.ts`, which tsc never
emits, beside the emitted files.

## Tasks

`mise-tasks/check` runs the step scripts in `scripts/check/` in turn (the linters, the source
type-check, the build, then the steps that read `dist/`) and stops at the first that fails. Under
`MISE_ENV=agent`, which the Claude settings set, `mise.agent.toml` adds a `check:<step>` task in
`.agent/mise-tasks/check/` for each step script, so an agent runs one step alone; a step that reads
`dist/` depends on `build`. ESLint, Prettier, and shellcheck check `.agent/` as they check the rest
of the repository, leaving out `.agent/state/`, and shellcheck also covers the file tasks.

## pnpm

`pnpm-workspace.yaml` lists no packages: the repository is one package.

- `allowBuilds` refuses unrs-resolver's postinstall. unrs-resolver, under eslint-plugin-import-x and
  eslint-import-resolver-typescript, fetches its native binding when the optional dependency
  holding it is missing; pnpm installs that dependency.
- `minimumReleaseAge: 0` is Web Elemental's
  [narrowing](https://github.com/standards-lab/architecture/blob/main/standards/web-elemental/principles/packages-and-releases.md#pins)
  of rolling currency's [Why a release installs the day it
  ships](https://github.com/standards-lab/architecture/blob/main/principles/rolling-currency.md#why-a-release-installs-the-day-it-ships).

## Currency

`scripts/currency.sh` reads mise's outdated report at the error log level: mise warns on every run
that a GitHub release has no assets. A `github:` devDependency, the tooling, is pinned to its
repository's release tag, which the registry doesn't hold, so it is compared with that
repository's latest release. typescript is held to the newest version typescript-eslint's peer
range accepts. An optional peer's caret range must admit its package's latest release, so an app
can install it beside the SDK, by the release test's own rule, `caretAdmits`.

The script reports `mise.toml`'s go as it reports every mise tool. For the test server's module,
it reports each direct requirement behind its latest, as `go list -m -u` finds it, and the go
directive when it isn't the latest Go minor, which `mise latest go` gives. It reads the uploader's
draft revision from `src/upload.ts`'s `DRAFT_REVISION` and compares it with the revision
datatracker gives for draft-ietf-httpbis-resumable-upload, or the RFC once the draft becomes one.
A new revision changes the protocol, so the uploader and go-web-sdk's handler move to it together.

## Lint

`eslint.config.js` lints every `.js` and `.ts` file outside `dist/`, the build, which is
gitignored. The suite and the scripts run on Node; the fixtures a test page loads, `test/`'s
`.js`, run in the browser.

Every suppression carries its reason: eslint-comments' `require-description` fails an ESLint
directive without one, and `ban-ts-comment` allows a TypeScript directive only with a description.

The layer's import rules:

- The layer is an element by its directory, matched from the root (`partialMatch: false`), with a
  second pattern for a file in a directory whose name starts with a dot, which micromatch's `**`
  never enters, so `./.well-known/` and `./..x/` stay in the layer. An adapter is a file of its
  layer with a category of its own.
- The rule's default is disallow, and it checks every origin (a package is external) and local
  files no element holds: an import passes only when a policy names its target. An adapter's
  policies follow the layer's: the first allows its packages from it, and the second refuses an
  import of it from anywhere, overriding the layer's allow. The adapter's packages are optional
  peer dependencies, so a module that doesn't import the adapter loads without them, and nothing
  imports an adapter: an app imports it by its subpath.
- A declaration file (a handwritten `.d.ts`) has no runtime, so an import that resolves to one
  passes only as a type import, `import type` or `export type`, which tsc erases: the last policy
  refuses any other kind, and as the last whose selector matches it overrides the allow before it.
  The dependency's kind is the declaration's, so `import { type X }` is a value import here, as it
  is to `verbatimModuleSyntax`, which keeps it as `import {}` and so loads the file.
  `checkInternals` has the rule judge an import within the layer too, which the layer's policy
  allows.
- The rule judges the file an import resolves to, never the specifier's text, and `no-unresolved`
  fails a specifier that names no file, so no import passes by naming none.
- `no-extraneous-dependencies` judges an import against `package.json`'s dependencies, which hold
  none, in every import form (`includeTypes`); a devDependency ships nothing. It passes the
  package's own name (eslint-plugin-import-x 4.18 passes a self-import in a package whose manifest
  has an exports field, as Node resolves one), so the layer table alone refuses that.
  `no-relative-packages` refuses a relative path into another package's files.

`test/unit/layers.test.ts` lints `test/unit/layers-tree.ts`'s tree, one tree so each case is judged
beside the others, as the package's files are, and passes only when ESLint flags exactly the files
that break a rule, each with exactly the rules its case names.

## Format

Prettier formats the code and the JSON only: its default run would also rewrite the Markdown, the
YAML, and `pnpm-lock.yaml`. `.prettierignore` ignores every file, then lets every directory and the
code and JSON files back in. Prettier also skips what `.gitignore` lists.

## Tests

The tiers test the package as a consumer imports it: by its name, through `package.json`'s exports,
over the `dist/` that `mise run build` writes. The event-stream parser, the SHA-256, and the
structured fields are internal, so their suites import the built modules by their paths in `dist/`.

The tests are TypeScript that `node --test` runs under Node's type stripping, so
`tsconfig.test.json`'s `erasableSyntaxOnly` holds them to syntax the stripping erases. They import
the package by its name, which resolves by self-reference to `dist/`, as Node resolves it:
`nodenext`, with Node's own types. The test support modules, such as the sample documents service
and the in-memory sequence, are test code the package never exports.

- **API client.** A loopback `node:http` server per test writes each kind of body and failure the
  client decodes; its event streams are written in chunks, split mid-line, mid-field, and inside a
  CRLF. An empty status message is written to the socket raw, since Node fills one in. An endless
  stream's tests carry a timeout, so a defect that leaves one unended fails rather than stalls.
  Node has no XMLHttpRequest, so the upload's own cases run in the browser tier, against
  `test/browser/support/upload.ts`'s routes; its 16 MB body, read slowly, is past what the loopback
  socket's buffers take at once, so the browser reports progress several times.
- **Uploader.** The browser tier drives `test/fixtures/uploader.html` against `test/server`, a Go
  test server that mounts go-web-sdk v0.20.0's `upload.Handler`, over its in-memory store, at
  `/uploads`, so the uploader is proven against the handler apps run rather than a
  reimplementation of the draft. The same server serves the repository's `.html`, `.js`, and
  `.css` files, so the fixture and the uploads share an origin. `test/browser/support/server.ts`
  builds it and starts it on a free loopback port. Its controls, under `/control/`, are
  `test/server/main.go`'s: a fault switch that fires on the next requests it applies to (a 503, a
  429, a stall, a creation's connection closed in place of its 201, an append's connection closed
  halfway through its content, a HEAD's garbled Upload-Offset, and a completion answered 422 or
  503); a bearer token every upload request must carry; the handler's max-append-size; the log of
  upload and event-stream requests, each with its headers and arrival time; and an upload's state,
  with the SHA-256 of the bytes it stored. The server keeps no connection alive: Chrome resends a
  request whose reused keep-alive connection closes, so a dropped append would never reach the
  uploader. The reload test throttles the page's network through the DevTools Protocol and reloads
  while an append is in flight. The SHA-256's unit suite checks it against FIPS 180-4's examples,
  NIST's vectors, and `node:crypto`, and the browser tier against `crypto.subtle`.
- **Router.** The browser tier drives `test/fixtures/router.html` with real clicks and history
  traversals through the DevTools Protocol. The server sends the shell page for every path with no
  extension, as an app's server does for each deep link. The browser's own reload never reaches
  the router's navigate listener; a script's does, and the router leaves it to the browser too.
- **Event sequences.** `test/unit/sequence-contract.ts` is the contract any `EventSequence` runs.
  Every test has a timeout, so a read that hangs fails rather than stalls, and an append waits
  briefly so the read it races is waiting when it lands. `test/unit/memory-sequence.ts` is the
  reference implementation: its generator's body runs on the first `next()`, so an unknown cursor
  rejects the iteration.
- **NATS.** `test/unit/nats-server.ts` starts the pinned nats-server on free ports it picks (port
  -1); a restart keeps them, so a client reconnects to the same URL. Its process management
  follows web-tooling's `launch()`. The suite publishes events as go-messaging's `nats/v0.2.0`
  broker does, over go-core v0.10.0's `event.Encode`, and checks the package's other subpaths load
  in a scratch `node_modules/` with no `@nats-io` packages, a copy rather than a link, which would
  resolve from the repository.
- **SSE.** `test/unit/sse-relay.ts` is a fake relay on loopback `node:http` that serves an
  in-memory sequence in the wire format, so the unit suite drives every refusal, cut, and malformed
  event it needs: a one-time answer in place of a request's stream, a stream ended cleanly or
  dropped partway, every connection dropped, and a recreated sequence that no longer knows an old
  cursor. The browser tier drives `test/fixtures/sse.html` against `test/server`'s `GET /events`,
  written by go-web-sdk v0.20.0's `EventStream` with a keepalive comment after 200 ms of silence, so
  the adapter is proven against the stream apps serve. Each event's cursor is the count of events
  appended up to it, and a `Last-Event-ID` that names none is the unknown-cursor problem at 400.
  The server's event controls append events, end every open stream, and log each write to a
  stream with its time, which shows a keepalive written before the next event.
- **Declarations.** The check's own tsc, mise's TypeScript-Go pin, refuses runtime code in a
  declaration file. `skipLibCheck: false` is the guard: with it on, tsc skips every `.d.ts`. Every
  error tsc reports must be one the case expects, so an error outside the scratch tree, a config tsc
  can't read, say, fails rather than passes a case that expects none.
- **Release.** `test/unit/release.test.ts` packs the build with `pnpm pack` and checks it, as it
  stands and in scratch copies with one fault each: the pack is the build and the files every pack
  carries; `exports` lists the public subpaths, each with a `types` and a `default` condition and
  no pattern, which would reach an internal module too; and the manifest has no build script, which
  npm runs to prepare a git dependency.

## Workflows

CI and the release workflow each run `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`
before the check: the browser tier's browser runs in a user and network namespace of its own, which
AppArmor on GitHub's Ubuntu runners refuses until then, and web-tooling's `launch()` rejects without
it.

The release workflow runs from main's copy, dispatched by hand with the tag as the
[README](../README.md#release) gives it. The tag's push doesn't run it, because GitHub reads a tag
push's workflows from the tagged tree, and the pack commit's tree holds only the pack. The workflow
checks that the tag's commit has one parent, a merge commit on main whose `package.json` version
the tag names. It runs the check on that parent, packs it, and holds the tag's tree to the pack,
file for file. It then creates the GitHub release from the version's `CHANGELOG.md` section, with
the tarball attached.

Its release action releases the tag its `ref` names, not the dispatching ref, main: it runs
`gh release create` on that tag with no target, so the release is for the tag the workflow fetched
and checked.
