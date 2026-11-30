// The SSE adapter: an EventSequence over an API Client's server-sent event stream, read from a relay
// that writes each event's data as a CloudEvents 1.0 JSON-format document and its id as the
// event's cursor, and reconnected to after the last event when the stream fails. It imports no
// package, so it loads with no optional peer installed.

import { StreamError } from "../api.ts";
import type { Client, Problem, ServerSentEvent } from "../api.ts";
import { UnknownCursorError } from "../events.ts";
import type { CloudEvent, Cursor, Delivery, EventSequence, ReadOptions } from "../events.ts";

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

const unknownCursorProblem = "urn:standards-lab:problem:unknown-cursor";
const networkProblem = "urn:standards-lab:problem:network";

const contextAttributes = new Set([
  "specversion",
  "id",
  "source",
  "type",
  "subject",
  "time",
  "datacontenttype",
  "dataschema",
]);
const required = ["id", "source", "type"];
const extensionName = /^[a-z0-9]+$/;

function isJson(contentType: string | undefined): boolean {
  if (contentType === undefined) return true;
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return type === "application/json" || type.endsWith("+json");
}

function bytesOf(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function decode(message: ServerSentEvent, cursor: string): CloudEvent {
  const invalid = (reason: string, cause?: unknown) =>
    new Error(
      `the relay's event at cursor ${JSON.stringify(cursor)} isn't a CloudEvents 1.0 JSON-format document: ${reason}`,
      { cause },
    );
  let document: unknown;
  try {
    document = JSON.parse(message.data);
  } catch (cause) {
    throw invalid("its data isn't JSON", cause);
  }
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw invalid("its data isn't a JSON object");
  }
  const members = document as Record<string, unknown>;
  if (members.specversion !== "1.0") throw invalid("its specversion isn't 1.0");
  for (const name of required) {
    if (typeof members[name] !== "string" || members[name] === "") {
      throw invalid(`its ${name} isn't a non-empty string`);
    }
  }
  if ("data" in members && "data_base64" in members) {
    throw invalid("it carries both data and data_base64");
  }
  const event: Record<string, unknown> = {};
  const extensions: Record<string, string> = {};
  for (const [name, value] of Object.entries(members)) {
    if (name === "data" || name === "data_base64" || value === null) continue;
    if (contextAttributes.has(name)) {
      if (typeof value !== "string") throw invalid(`its ${name} isn't a string`);
      event[name] = value;
    } else if (!extensionName.test(name)) {
      throw invalid(`its member ${JSON.stringify(name)} isn't an attribute name`);
    } else if (typeof value === "string") {
      extensions[name] = value;
    } else if (typeof value === "boolean" || Number.isSafeInteger(value)) {
      extensions[name] = String(value);
    } else {
      throw invalid(`its extension ${name} isn't a string, an integer, or a boolean`);
    }
  }
  const contentType = event.datacontenttype as string | undefined;
  if (members.data_base64 !== undefined && members.data_base64 !== null) {
    if (typeof members.data_base64 !== "string") throw invalid("its data_base64 isn't a string");
    try {
      event.data = bytesOf(members.data_base64);
    } catch (cause) {
      throw invalid("its data_base64 isn't base64", cause);
    }
  } else if (members.data !== undefined && members.data !== null) {
    if (!isJson(contentType) && typeof members.data !== "string") {
      throw invalid(`its data isn't a string, as ${contentType} data is`);
    }
    event.data = members.data;
  }
  if (Object.keys(extensions).length > 0) event.extensions = extensions;
  return event as unknown as CloudEvent;
}

function refusal(problem: Problem, sent: Cursor | undefined): Error {
  if (
    sent !== undefined &&
    problem.type === unknownCursorProblem &&
    problem.status >= 400 &&
    problem.status < 500
  ) {
    return new UnknownCursorError(sent);
  }
  return new StreamError(problem);
}

function retryable(problem: Problem): boolean {
  return problem.type === networkProblem || problem.status === 429 || problem.status >= 500;
}

function ended(path: string): Problem {
  return {
    type: networkProblem,
    status: 0,
    title: "Network error",
    detail: `the relay ended the event stream at ${path}`,
  };
}

function pause(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    const abort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", abort, { once: true });
  });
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
export function sseSequence<T = unknown>(options: SseSequenceOptions): EventSequence<T> {
  const { client, path, attempts, delay } = options;
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new RangeError(`attempts must be a positive integer, not ${String(attempts)}`);
  }
  if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
    throw new RangeError(`delay must be a non-negative number of ms, not ${String(delay)}`);
  }

  async function* deliver(
    { after, types = [] }: ReadOptions,
    signal: AbortSignal,
  ): AsyncGenerator<Delivery<T>, void, undefined> {
    const wanted = new Set(types);
    let resume: string | undefined = after;
    let failures = 0;
    for (;;) {
      if (signal.aborted) return;
      const sent = resume as Cursor | undefined;
      const result = await client.stream(path, undefined, {
        signal,
        query: types.length > 0 ? { type: types } : undefined,
        headers: sent === undefined ? undefined : { "Last-Event-ID": sent },
      });
      if (signal.aborted) return;
      let failed: Problem;
      if (result.ok) {
        failures = 0;
        let started = false;
        try {
          for await (const message of result.data) {
            if (!started && message.id !== undefined && message.id === resume) {
              throw new Error(`the relay sent the event at cursor ${JSON.stringify(resume)} again`);
            }
            if (message.id === undefined || message.id === resume) {
              throw new Error(
                started
                  ? `the relay sent an event with no id after cursor ${JSON.stringify(resume)}`
                  : `the relay sent an event with no id at the start of ${path}`,
              );
            }
            started = true;
            resume = message.id;
            const event = decode(message, message.id);
            if (wanted.size > 0 && !wanted.has(event.type)) continue;
            yield { event: event as CloudEvent<T>, cursor: message.id as Cursor };
          }
          failed = ended(path);
        } catch (error) {
          if (!(error instanceof StreamError)) throw error;
          failed = error.problem;
        }
        if (signal.aborted) return;
      } else {
        if (!retryable(result.problem)) throw refusal(result.problem, sent);
        failed = result.problem;
      }
      if (++failures >= attempts) throw new StreamError(failed);
      await pause(delay, signal);
    }
  }
  function read(readOptions: ReadOptions = {}): AsyncIterableIterator<Delivery<T>> {
    const controller = new AbortController();
    const signal =
      readOptions.signal === undefined
        ? controller.signal
        : AbortSignal.any([readOptions.signal, controller.signal]);
    const deliveries = deliver(readOptions, signal);
    const iterator: AsyncIterableIterator<Delivery<T>> = {
      next: () => deliveries.next(),
      return: async () => {
        controller.abort();
        return deliveries.return(undefined);
      },
      [Symbol.asyncIterator]: () => iterator,
    };
    return iterator;
  }

  return { read };
}
