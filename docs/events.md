# Event sequences

This page holds how an app reads a relay's events with `./events/sse.js`, and the wire contract the
relay serves. The [README](../README.md#use) lists what each subpath exports, and
[internals.md](internals.md#sse-adapter) holds the reasoning behind the adapter's implementation.

## SSE adapter

`sseSequence` returns an `EventSequence` over a relay's server-sent event stream, read through the
API client. It imports no package, so it needs neither of the optional NATS peers. It takes four
options:

- `client`: the API `Client` its requests go through, with its base and its `TokenProvider`.
- `path`: the relay's event stream, under the client's base.
- `attempts`: a positive integer, the most tries in a row a read makes that fail to keep its
  stream.
- `delay`: a non-negative finite number, the milliseconds a read waits before each reconnect.

Any other `attempts` or `delay` throws a RangeError:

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
then sends the last delivered event's cursor as its `Last-Event-ID`; before any event, it sends the
read's `after`, or no cursor when the read has none. The read goes on with no gap and no duplicate.
Each of these failures counts against `attempts`, and each 2xx `text/event-stream` response starts
the count again. The adapter ignores a stream's `retry:` field and a 429's `Retry-After`: every
reconnect waits `delay`.

A read fails:

- with an `UnknownCursorError` when the relay refuses the cursor a request sent as its
  `Last-Event-ID`, the read's `after` or a reconnect's, with the unknown-cursor problem at a 4xx.
  The error's `cursor` is the cursor sent.
- with a `StreamError` carrying the last failure's `Problem` when its attempts run out. When the
  relay ended the stream, that problem is the network problem.
- at once, with a `StreamError` carrying the response's problem, for any other 4xx, including a
  401 that the client's one refresh didn't cure, and for a 2xx that isn't `text/event-stream`,
  whose problem is the client's decode problem.
- with a plain Error for an event with no `id:` of its own, an event whose `id:` is the cursor its
  request resumed from, or an event whose data isn't a valid CloudEvents 1.0 JSON-format document.

It ends quietly, freeing its connection, when its signal aborts or its loop breaks, whether it is
connecting, waiting for an event, or waiting to reconnect.

Each event arrives as a `CloudEvent`. Its extensions are in `extensions`, each value in its string
form. Its `data` is the JSON value when the `datacontenttype` is JSON or absent, the string under
any other `datacontenttype`, and a `Uint8Array` when the document carries `data_base64`.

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
  `urn:standards-lab:problem:unknown-cursor`, preferably at 400; the adapter accepts it at any 4xx.
