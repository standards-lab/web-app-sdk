# Event sequences

This page holds how an app reads a relay's events with `./events/sse.js`, and the wire contract the
relay serves. The [README](../README.md#use) lists what each subpath exports, and
[internals.md](internals.md#sse-adapter) holds the reasoning behind the adapter's implementation.

## SSE adapter

`sseSequence` returns an `EventSequence` over a relay's server-sent event stream, read through the
API client. It imports no package, so it needs neither of the optional NATS peers. It takes
`client`, the API `Client` its requests go through, with its base and its `TokenProvider`; `path`,
the relay's event stream under the client's base; `attempts`, a positive integer, the most tries in
a row a read makes that fail to keep its stream; and `delay`, a non-negative finite number, the
milliseconds it waits before each reconnect. Any other `attempts` or `delay` throws a RangeError:

```ts
const client = createClient({ base: "/api", auth });
const events = sseSequence<Order>({ client, path: "/events", attempts: 5, delay: 1000 });
for await (const { event, cursor } of events.read({ after: saved, types: ["order.placed"] })) {
  show(event.data);
  localStorage.setItem("cursor", cursor);
}
```

A read reconnects when the network fails before its stream or partway through it, when the relay
ends the stream's body, and when the relay answers a 5xx or a 429. Each reconnect waits `delay`,
then resumes with the last delivered event's cursor as its `Last-Event-ID` (the read's `after`, or
none, before any event), so the read goes on with no gap and no duplicate. Each of these failures
counts against `attempts`, and each 2xx `text/event-stream` response starts the count again. The
`retry:` field and `Retry-After` aren't honored: every reconnect waits `delay`.

A read fails:

- with an `UnknownCursorError` for the cursor a request sent as its `Last-Event-ID`, the read's
  `after` or a reconnect's, when the relay refuses it with the unknown-cursor problem at a 4xx;
- with a `StreamError` carrying the last failure's `Problem` when its attempts run out (the
  network problem when the relay ended the stream), and at once, carrying its problem, for any
  other 4xx, a 401 the client's one refresh didn't cure among them, and for a 2xx that isn't
  `text/event-stream`, the decode problem;
- with a plain Error for an event with no `id:` of its own, one whose `id:` is the cursor its
  request resumed from, or one whose data isn't a valid CloudEvents 1.0 JSON-format document.

It ends quietly, freeing its connection, when its signal aborts or its loop breaks, whether it is
connecting, waiting for an event, or waiting to reconnect.

An extension arrives in the event's `extensions`, its value in its string form; `data` is the
JSON value under a JSON `datacontenttype`, or none, the string under any other, and a `Uint8Array`
from `data_base64`.

## Wire contract

A relay serves this contract:

- A read is a GET of `path`, with `Accept: text/event-stream`, the client's bearer token, and one
  `type` query parameter per entry of the read's `types`. A request that resumes carries the
  cursor as `Last-Event-ID`.
- Each event's `id:` is its cursor, and its `data:` a CloudEvents 1.0 JSON-format document: the
  context attributes and the extensions as top-level members, and the payload as `data` or, when
  binary, `data_base64`. Its `event:` is ignored. The read drops an event whose type isn't among
  its `types`, so a relay that ignores the parameter is still read correctly.
- A cursor the relay doesn't know, or no longer keeps, is refused with a problem of type
  `urn:standards-lab:problem:unknown-cursor`, best at 400; any 4xx is accepted.
