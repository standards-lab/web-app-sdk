import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { launch, until, type Browser, type Page } from "@standards-lab/web-tooling/browser.js";

import { startServer, type UploadServer, type Written } from "./support/server.ts";

let server: UploadServer;
let browser: Browser;
let page: Page;

before(async () => {
  server = await startServer();
  browser = await launch();
  page = await browser.open(`${server.origin}/test/fixtures/sse.html`);
});
beforeEach(async () => {
  await server.requests();
  await server.writes();
});
afterEach(async () => {
  await page.evaluate("stop()");
});
after(async () => {
  await browser?.close();
  await server?.stop();
});

const CREATED = "com.example.created";
const UPDATED = "com.example.updated";
const DELETED = "com.example.deleted";
const KEEPALIVE = ": \n";

interface Read {
  after?: string;
  types?: string[];
  attempts?: number;
  delay?: number;
}

interface Received {
  cursor: string;
  id: string;
  type: string;
  data: unknown;
}

interface Reading {
  received: Received[];
  error: { name: string; message: string; cursor: string | null } | null;
  done: boolean;
}

const read = (spec: Read): Promise<void> => page.evaluate(`read(${JSON.stringify(spec)})`);
const reading = (): Promise<Reading> => page.evaluate("reading()");
const received = (count: number): Promise<Reading> =>
  until(page, `reading().received.length >= ${count} && reading()`);

async function keepalive(): Promise<Written[]> {
  const deadline = Date.now() + 5000;
  const writes: Written[] = [];
  while (!writes.some((w) => w.text === KEEPALIVE)) {
    assert.ok(Date.now() < deadline, `no keepalive within 5 s: ${JSON.stringify(writes)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
    writes.push(...(await server.writes()));
  }
  return writes;
}

describe("an SSE read against go-web-sdk's EventStream", () => {
  test("continues past a keepalive comment to the next event appended", async () => {
    const [start] = await server.append([{ type: CREATED, data: { n: 0 } }]);
    await read({ after: start });
    const before = await keepalive();
    assert.equal(before[0].text, KEEPALIVE);
    assert.deepEqual((await reading()).received, []);

    const [next] = await server.append([{ type: CREATED, data: { n: 1 } }]);
    const state = await received(1);
    assert.deepEqual(state.received, [
      { cursor: next, id: `event-${next}`, type: CREATED, data: { n: 1 } },
    ]);
    assert.equal(state.error, null);

    const writes = [...before, ...(await server.writes())];
    const sent = writes.find((w) => w.text.startsWith(`id: ${next}\n`));
    const kept = writes.find((w) => w.text === KEEPALIVE);
    assert.ok(sent && kept, JSON.stringify(writes));
    assert.ok(kept.at < sent.at, `the keepalive at ${kept.at} came after the event at ${sent.at}`);

    const requests = await server.requests();
    assert.deepEqual(
      requests.map((r) => [r.method, r.path, r.headers["last-event-id"]]),
      [["GET", "/events", start]],
    );
  });

  test("resumes after the server ends the stream, with no gap and no duplicate", async () => {
    const [start] = await server.append([{ type: CREATED, data: { n: 0 } }]);
    await read({ after: start, types: [CREATED, UPDATED], delay: 300 });
    const [first, skipped, second] = await server.append([
      { type: CREATED, data: { n: 1 } },
      { type: DELETED, data: { n: 2 } },
      { type: UPDATED, data: { n: 3 } },
    ]);
    await received(2);

    await server.end();
    const [third, fourth] = await server.append([
      { type: UPDATED, data: { n: 4 } },
      { type: CREATED, data: { n: 5 } },
    ]);
    const appendedAt = Date.now();
    const state = await received(4);

    assert.deepEqual(state.received, [
      { cursor: first, id: `event-${first}`, type: CREATED, data: { n: 1 } },
      { cursor: second, id: `event-${second}`, type: UPDATED, data: { n: 3 } },
      { cursor: third, id: `event-${third}`, type: UPDATED, data: { n: 4 } },
      { cursor: fourth, id: `event-${fourth}`, type: CREATED, data: { n: 5 } },
    ]);
    assert.equal(state.error, null);
    assert.equal(state.done, false);

    const requests = await server.requests();
    assert.deepEqual(
      requests.map((r) => [r.method, r.path, r.headers["last-event-id"]]),
      [
        ["GET", "/events", start],
        ["GET", "/events", second],
      ],
    );
    assert.ok(
      requests[1].at > appendedAt,
      `the reconnect at ${requests[1].at} came before the append at ${appendedAt}`,
    );
    const writes = await server.writes();
    assert.ok(!writes.some((w) => w.text.startsWith(`id: ${skipped}\n`)), JSON.stringify(writes));
  });

  test("fails with an UnknownCursorError for a cursor the relay never gave", async () => {
    await read({ after: "999" });
    const state: Reading = await until(page, "reading().done && reading()");
    assert.deepEqual(state.received, []);
    assert.equal(state.error?.name, "UnknownCursorError");
    assert.equal(state.error?.cursor, "999");
    assert.deepEqual(
      (await server.requests()).map((r) => [r.method, r.path, r.headers["last-event-id"]]),
      [["GET", "/events", "999"]],
    );
  });
});
