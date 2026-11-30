// A fake SSE relay on loopback node:http that serves an EventSequence in the relay's wire format:
// each delivery as an event whose `data:` is the CloudEvents 1.0 JSON-format document and whose
// `id:` is its cursor, a request's `Last-Event-ID` the read's `after` and its repeated `type`
// parameter the read's `types`. A cursor the sequence refuses is the unknown-cursor problem, at
// 400. It records every request, counts its open streams, and takes a one-time answer in place of
// the next request's stream; its controls cut a stream short, drop every connection, and recreate
// the sequence it serves.

import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { UnknownCursorError } from "@standards-lab/web-app-sdk/events.js";
import type { CloudEvent, Cursor, EventSequence } from "@standards-lab/web-app-sdk/events.js";

/** One request the relay received. */
export interface RelayRequest {
  method: string;
  path: string;
  types: string[];
  lastEventId?: string;
  authorization?: string;
  accept?: string;
  /** When the relay received it, in performance.now() milliseconds. */
  at: number;
}

/** An answer the relay gives one request in place of its stream. */
export type Answer = (req: IncomingMessage, res: ServerResponse) => void;

/** How a cut stream ends: "end" ends its body cleanly, and "drop" drops its connection partway
 * through the body. */
export type Cut = "end" | "drop";

/** A running relay: its origin, the requests it received, in order, its open streams, and its
 * controls. `honorTypes`, true at the start, passes a request's `type` parameters to the read;
 * false serves every type. `sequence` is the sequence it serves, which assigning another recreates
 * for each later request. `down`, false at the start, drops each request's connection before any
 * answer, as a relay that stops accepting connections fails a client's request. */
export interface Relay {
  origin: string;
  requests: RelayRequest[];
  open: number;
  honorTypes: boolean;
  sequence: EventSequence;
  down: boolean;
  /** Queues `answer`: each request takes the queue's first answer, while it holds one, in place of
   * its stream. */
  once(answer: Answer): void;
  /** Queues, as `once` does, a stream that ends as `how` says once it has sent `count` events. */
  cut(count: number, how: Cut): void;
  /** Resolves once no stream is open, or rejects after a second. */
  drained(): Promise<void>;
  close(): Promise<void>;
}

/** A CloudEvent in the JSON format: its extension attributes beside its context attributes, and
 * binary data as data_base64. */
export function jsonFormat(event: CloudEvent): Record<string, unknown> {
  const { extensions, data, ...attributes } = event;
  const document: Record<string, unknown> = { ...attributes, ...extensions };
  if (data instanceof Uint8Array) document.data_base64 = Buffer.from(data).toString("base64");
  else if (data !== undefined) document.data = data;
  return document;
}

/** Starts the text/event-stream response `res`. */
export function startStream(res: ServerResponse): void {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  res.flushHeaders();
}

/** Sends `problem` as `res`'s application/problem+json body at its status. */
export function sendProblem(
  res: ServerResponse,
  problem: Readonly<Record<string, unknown>> & { status: number },
): void {
  res.writeHead(problem.status, { "Content-Type": "application/problem+json" });
  res.end(JSON.stringify(problem));
}

const unknownCursor = (detail: string) => ({
  type: "urn:standards-lab:problem:unknown-cursor",
  status: 400,
  title: "Bad Request",
  detail,
});

/** Starts a relay that serves `sequence` at every path. */
export async function startRelay(sequence: EventSequence): Promise<Relay> {
  const answers: Answer[] = [];
  const closes = new Set<() => void>();

  async function serve(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    limit?: { count: number; how: Cut },
  ) {
    const controller = new AbortController();
    const lastEventId = req.headers["last-event-id"];
    const after = typeof lastEventId === "string" ? (lastEventId as Cursor) : undefined;
    const types = url.searchParams.getAll("type");
    const read = { after, types: relay.honorTypes ? types : [], signal: controller.signal };
    const deliveries = relay.sequence.read(read)[Symbol.asyncIterator]();
    let pending = deliveries.next();
    const early = await Promise.race([
      pending.then(
        () => undefined,
        (error: unknown) => error,
      ),
      new Promise<undefined>((resolve) => setImmediate(resolve, undefined)),
    ]);
    if (early instanceof UnknownCursorError) {
      sendProblem(res, unknownCursor(early.message));
      return;
    }
    startStream(res);
    relay.open++;
    const end = () => controller.abort();
    closes.add(end);
    res.on("close", () => {
      relay.open--;
      closes.delete(end);
      controller.abort();
    });
    try {
      for (let sent = 0; ; sent++) {
        if (sent === limit?.count) {
          if (limit.how === "end") {
            res.end();
          } else {
            await new Promise((resolve) => res.write(":\n\n", resolve));
            res.socket?.end();
          }
          break;
        }
        const { done, value } = await pending;
        if (done || res.destroyed) break;
        const data = JSON.stringify(jsonFormat(value.event));
        const text = `event: cloudevent\nid: ${value.cursor}\ndata: ${data}\n\n`;
        await new Promise((resolve) => res.write(text, resolve));
        pending = deliveries.next();
      }
    } catch {
      res.destroy();
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://relay");
    const header = (name: string) => {
      const value = req.headers[name];
      return typeof value === "string" ? value : undefined;
    };
    relay.requests.push({
      method: req.method ?? "",
      path: url.pathname,
      types: url.searchParams.getAll("type"),
      lastEventId: header("last-event-id"),
      authorization: header("authorization"),
      accept: header("accept"),
      at: performance.now(),
    });
    if (relay.down) {
      req.socket.destroy();
      return;
    }
    const answer = answers.shift();
    if (answer !== undefined) answer(req, res);
    else void serve(req, res, url);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const relay: Relay = {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests: [],
    open: 0,
    honorTypes: true,
    sequence,
    down: false,
    once: (answer) => answers.push(answer),
    cut: (count, how) =>
      answers.push((req, res) => {
        const url = new URL(req.url ?? "/", "http://relay");
        void serve(req, res, url, { count, how });
      }),
    async drained() {
      const deadline = Date.now() + 1000;
      while (relay.open > 0) {
        if (Date.now() > deadline) throw new Error(`the relay still has ${relay.open} open`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    async close() {
      for (const end of closes) end();
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
  return relay;
}
