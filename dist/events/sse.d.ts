import type { Client } from "../api.ts";
import type { EventSequence } from "../events.ts";
/** How an SSE sequence is made: the client its requests go through, the path of the relay's event
 * stream under the client's base, and its reconnect policy: `attempts`, a positive integer, the
 * most tries in a row a read makes that fail to keep its stream, and `delay`, a non-negative finite
 * number, the milliseconds it waits before each reconnect. */
export interface SseSequenceOptions {
    client: Client;
    path: string;
    attempts: number;
    delay: number;
}
/** An EventSequence over the relay's event stream at `options.path`, read through
 * `options.client`. Each read sends a GET for the path, which carries the client's base, its bearer
 * token, and its one refresh on a 401, with one `type` query parameter per entry of the read's
 * `types`, and, given `after`, that cursor as its `Last-Event-ID`. Each event's `data:` is a
 * CloudEvents 1.0 JSON-format document and its `id:` the delivery's cursor; its `event:` is
 * ignored. A top-level extension attribute moves into `extensions`, its value in its string form;
 * `data` stays the JSON value under a JSON `datacontenttype`, or none, and is the string under any
 * other; and `data_base64` becomes a Uint8Array. The read checks each event's type against its
 * `types` too. An event with no `id:` of its own, one whose `id:` is the cursor its request
 * resumed from, or one whose data isn't a valid document, fails the read with an Error.
 *
 * A read reconnects when the network fails before its stream or partway through it, when the relay
 * ends the stream, and when the relay refuses it with a 429 or a 5xx. Each reconnect waits `delay`
 * first, then sends the GET again with the last event's cursor as its `Last-Event-ID`, or with the
 * read's `after`, or none, before any event, so the read goes on with no gap and no duplicate. Each
 * of these failures counts against `attempts`, and each 2xx text/event-stream response starts the
 * count again; when the attempts run out, the read fails with a StreamError carrying the last
 * failure's problem, the network problem when the relay ended the stream.
 *
 * A refusal whose problem type is `urn:standards-lab:problem:unknown-cursor`, at a 4xx status,
 * fails a request that carried a `Last-Event-ID` with an UnknownCursorError for that cursor: the
 * read's `after`, or the cursor a reconnect resumed from (after the relay's stream was recreated,
 * say). Any other refusal, a 401 the client's one refresh didn't cure among them, and a 2xx
 * response that isn't text/event-stream, the client's decode problem, fail the read at once with a
 * StreamError carrying its problem.
 *
 * A read ends quietly, and frees its connection, when its signal aborts or its iterator's return()
 * is called, whether it is connecting, waiting for an event, or waiting to reconnect. Throws a
 * RangeError when `attempts` isn't a positive integer or `delay` isn't a non-negative finite
 * number. */
export declare function sseSequence<T = unknown>(options: SseSequenceOptions): EventSequence<T>;
