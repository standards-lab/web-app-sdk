import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { describe, test } from "node:test";

import { createClient, StreamError, type Client } from "@standards-lab/web-app-sdk/api.js";
import type { TokenProvider } from "@standards-lab/web-app-sdk/auth.js";
import type { CloudEvent, Cursor } from "@standards-lab/web-app-sdk/events.js";
import { sseSequence } from "@standards-lab/web-app-sdk/events/sse.js";

import { memorySequence } from "./memory-sequence.ts";
import {
  cloudEvent,
  forged,
  otherFailure,
  sequenceContract,
  take,
  unknownCursor,
} from "./sequence-contract.ts";
import { sendProblem, startRelay, startStream, type Cut, type Relay } from "./sse-relay.ts";

const policy = { attempts: 1, delay: 0 };
const timeout = 5000;

const clientOf = (relay: Relay, auth?: TokenProvider): Client =>
  createClient({ base: `${relay.origin}/api`, auth });

sequenceContract("the SSE sequence", async (events, options) => {
  const memory = memorySequence(events, options);
  const relay = await startRelay(memory.sequence);
  return {
    sequence: sseSequence({ client: clientOf(relay), path: "events", ...policy }),
    append: memory.append,
    close: () => relay.close(),
  };
});

const sequenceOn = (target: Relay, auth?: TokenProvider) =>
  sseSequence({ client: clientOf(target, auth), path: "/events", ...policy });

async function fresh(
  body: (relay: Relay, append: (event: CloudEvent) => Promise<void>) => Promise<void>,
  events: CloudEvent[] = [1, 2, 3].map((n) => cloudEvent(n)),
) {
  const memory = memorySequence(events);
  const own = await startRelay(memory.sequence);
  try {
    await body(own, memory.append);
  } finally {
    await own.close();
  }
}

function raw(text: string) {
  return fresh(async (own) => {
    own.once((_, res) => {
      startStream(res);
      res.write(text);
    });
    await assert.rejects(take(sequenceOn(own).read(), 5), otherFailure());
  });
}

const encoded = (document: object, id = "1") => `id: ${id}\ndata: ${JSON.stringify(document)}\n\n`;

describe("sseSequence's options", () => {
  const client = createClient();
  for (const attempts of [0, -1, 1.5, Number.NaN, Infinity, "2"]) {
    test(`attempts ${String(attempts)} is a RangeError`, () => {
      assert.throws(
        () => sseSequence({ client, path: "events", attempts: attempts as number, delay: 0 }),
        RangeError,
      );
    });
  }
  for (const wait of [-1, Number.NaN, Infinity, "0"]) {
    test(`delay ${String(wait)} is a RangeError`, () => {
      assert.throws(
        () => sseSequence({ client, path: "events", attempts: 1, delay: wait as number }),
        RangeError,
      );
    });
  }
  test("a positive integer attempts and a non-negative delay make a sequence", () => {
    for (const [attempts, wait] of [
      [1, 0],
      [10, 2000],
      [3, 0.5],
    ]) {
      assert.equal(
        typeof sseSequence({ client, path: "e", attempts, delay: wait }).read,
        "function",
      );
    }
  });
});

describe("the SSE sequence's requests", { timeout }, () => {
  test("a read sends a GET for the path under the client's base, asking for an event stream", () =>
    fresh(async (own) => {
      await take(sequenceOn(own).read(), 1);
      const [request] = own.requests;
      assert.equal(request.method, "GET");
      assert.equal(request.path, "/api/events");
      assert.equal(request.accept, "text/event-stream");
      assert.equal(request.lastEventId, undefined);
      assert.deepEqual(request.types, []);
    }));

  test("a read given after carries it as Last-Event-ID", () =>
    fresh(async (own) => {
      const [, second] = await take(sequenceOn(own).read(), 2);
      const [resumed] = await take(sequenceOn(own).read({ after: second.cursor }), 1);
      assert.deepEqual(resumed.event, cloudEvent(3));
      assert.equal(own.requests[1].lastEventId, second.cursor);
    }));

  test("a read sends one type parameter per entry of its types", () =>
    fresh(async (own) => {
      const types = ["lab.a", "lab.b c", "lab.test.created"];
      const [delivery] = await take(sequenceOn(own).read({ types }), 1);
      assert.deepEqual(delivery.event, cloudEvent(1));
      assert.deepEqual(own.requests[0].types, types);
    }));

  test("a read carries the provider's bearer token, refreshed once on a 401", async () => {
    let current = "stale";
    const auth: TokenProvider = {
      token: async () => current,
      refresh: async () => (current = "fresh"),
    };
    await fresh(async (own) => {
      own.once((_, res) =>
        sendProblem(res, { type: "about:blank", status: 401, title: "Unauthorized" }),
      );
      const [delivery] = await take(sequenceOn(own, auth).read(), 1);
      assert.deepEqual(delivery.event, cloudEvent(1));
      assert.deepEqual(
        own.requests.map(({ authorization }) => authorization),
        ["Bearer stale", "Bearer fresh"],
      );
    });
  });
});

describe("the SSE sequence's refusals", { timeout }, () => {
  const unknownCursorType = "urn:standards-lab:problem:unknown-cursor";
  const retrying = { attempts: 3, delay: 0 };
  const patientOn = (target: Relay, auth?: TokenProvider) =>
    sseSequence({ client: clientOf(target, auth), path: "/events", ...retrying });

  const refuse = (own: Relay, problem: Record<string, unknown> & { status: number }) =>
    own.once((_, res) => sendProblem(res, problem));

  const carrying = (expected: Record<string, unknown>) => (error: unknown) => {
    assert.ok(error instanceof StreamError, `${error} isn't a StreamError`);
    otherFailure()(error);
    for (const [member, value] of Object.entries(expected)) {
      assert.equal(error.problem[member], value, member);
    }
    return true;
  };

  for (const [status, title] of [
    [400, "Bad Request"],
    [404, "Not Found"],
    [410, "Gone"],
    [422, "Unprocessable Entity"],
  ] as const) {
    test(`an unknown-cursor problem at ${status} fails a read given after with an UnknownCursorError for it`, () =>
      fresh(async (own) => {
        refuse(own, { type: unknownCursorType, status, title });
        await assert.rejects(
          take(patientOn(own).read({ after: forged("7") }), 1),
          unknownCursor("7"),
        );
        assert.equal(own.requests.length, 1);
        assert.equal(own.requests[0].lastEventId, "7");
      }));
  }

  test("the relay's own unknown-cursor refusal fails the read with an UnknownCursorError", () =>
    fresh(async (own) => {
      await assert.rejects(
        take(patientOn(own).read({ after: forged("nowhere") }), 1),
        unknownCursor("nowhere"),
      );
      assert.equal(own.requests.length, 1);
    }));

  for (const [status, title] of [
    [400, "Bad Request"],
    [403, "Forbidden"],
    [404, "Not Found"],
    [410, "Gone"],
  ] as const) {
    test(`a ${status} with another problem type fails a read given after with a StreamError, at once`, () =>
      fresh(async (own) => {
        const problem = {
          type: "urn:example:problem:other",
          status,
          title,
          detail: `refused at ${status}`,
          reason: "chosen",
        };
        refuse(own, problem);
        await assert.rejects(
          take(patientOn(own).read({ after: forged("2") }), 1),
          carrying(problem),
        );
        assert.equal(own.requests.length, 1);
      }));
  }

  test("an about:blank 4xx fails a read with no after with a StreamError carrying its problem", () =>
    fresh(async (own) => {
      refuse(own, { type: "about:blank", status: 403, title: "Forbidden" });
      await assert.rejects(
        take(patientOn(own).read(), 1),
        carrying({ type: "about:blank", status: 403, title: "Forbidden" }),
      );
      assert.equal(own.requests.length, 1);
    }));

  test("a 401 the refresh doesn't cure fails the read with the 401's problem, after the one refresh", async () => {
    let current = "stale";
    let refreshes = 0;
    const auth: TokenProvider = {
      token: async () => current,
      refresh: async () => {
        refreshes++;
        return (current = "fresh");
      },
    };
    await fresh(async (own) => {
      const unauthorized = {
        type: "urn:example:problem:token",
        status: 401,
        title: "Unauthorized",
        detail: "the token is revoked",
      };
      refuse(own, unauthorized);
      refuse(own, unauthorized);
      await assert.rejects(take(patientOn(own, auth).read(), 1), carrying(unauthorized));
      assert.equal(refreshes, 1);
      assert.deepEqual(
        own.requests.map(({ authorization }) => authorization),
        ["Bearer stale", "Bearer fresh"],
      );
    });
  });

  for (const contentType of ["application/json", "text/plain", undefined]) {
    test(`a 200 of ${contentType ?? "no content type"} fails the read with the decode problem, at once`, () =>
      fresh(async (own) => {
        own.once((_, res) => {
          res.writeHead(200, contentType === undefined ? {} : { "Content-Type": contentType });
          res.end(`id: 1\ndata: {}\n\n`);
        });
        await assert.rejects(
          take(patientOn(own).read({ after: forged("1") }), 1),
          carrying({ type: "urn:standards-lab:problem:decode", status: 200 }),
        );
        assert.equal(own.requests.length, 1);
      }));
  }
});

describe("the SSE sequence's reconnects", { timeout }, () => {
  const networkType = "urn:standards-lab:problem:network";
  const reconnecting = (target: Relay, attempts = 3, wait = 5) =>
    sseSequence({ client: clientOf(target), path: "/events", attempts, delay: wait });

  const refuse = (own: Relay, status: number, detail = `refused at ${status}`) =>
    own.once((_, res) =>
      sendProblem(res, { type: "urn:example:problem:busy", status, title: "Busy", detail }),
    );

  const failing = (expected: Record<string, unknown>) => (error: unknown) => {
    assert.ok(error instanceof StreamError, `${error} isn't a StreamError`);
    otherFailure()(error);
    for (const [member, value] of Object.entries(expected)) {
      assert.equal(error.problem[member], value, member);
    }
    return true;
  };

  const lastEventIds = (own: Relay) => own.requests.map(({ lastEventId }) => lastEventId);
  const ids = (deliveries: { event: CloudEvent }[]) => deliveries.map(({ event }) => event.id);
  const events = (...ns: number[]) => ns.map((n) => `event-${n}`);

  const outcomes: Record<string, (own: Relay) => void> = {
    "a body that ends cleanly": (own) => own.cut(0, "end"),
    "a connection dropped partway through the stream": (own) => own.cut(0, "drop"),
    "a network failure before the stream": (own) =>
      own.once((req) => {
        req.socket.destroy();
      }),
    "a 500": (own) => refuse(own, 500),
    "a 503": (own) => refuse(own, 503),
    "a 429": (own) => refuse(own, 429),
  };

  for (const [name, fail] of Object.entries(outcomes)) {
    test(`${name} before any event reconnects from the start, with no Last-Event-ID`, () =>
      fresh(async (own) => {
        fail(own);
        fail(own);
        assert.deepEqual(ids(await take(reconnecting(own).read(), 3)), events(1, 2, 3));
        assert.deepEqual(lastEventIds(own), [undefined, undefined, undefined]);
      }));

    test(`${name} before any event reconnects from the read's after`, () =>
      fresh(async (own) => {
        fail(own);
        fail(own);
        const deliveries = await take(reconnecting(own).read({ after: forged("1") }), 2);
        assert.deepEqual(ids(deliveries), events(2, 3));
        assert.deepEqual(lastEventIds(own), ["1", "1", "1"]);
      }));

    test(`${name} after events reconnects after the last one delivered`, () =>
      fresh(async (own) => {
        own.cut(1, "drop");
        fail(own);
        own.cut(1, "end");
        fail(own);
        const deliveries = await take(reconnecting(own).read(), 3);
        assert.deepEqual(ids(deliveries), events(1, 2, 3));
        assert.deepEqual(lastEventIds(own), [undefined, "1", "1", "2", "2"]);
      }));
  }

  for (const how of ["end", "drop"] as const satisfies readonly Cut[]) {
    test(`a stream cut (${how}) partway resumes after its last event, with no gap and no duplicate`, () =>
      fresh(
        async (own, add) => {
          own.cut(2, how);
          own.cut(2, how);
          const read = reconnecting(own).read({ after: forged("1") });
          const pending = take(read, 6);
          await add(cloudEvent(6));
          await add(cloudEvent(7));
          assert.deepEqual(ids(await pending), events(2, 3, 4, 5, 6, 7));
          assert.deepEqual(lastEventIds(own), ["1", "3", "5"]);
        },
        [1, 2, 3, 4, 5].map((n) => cloudEvent(n)),
      ));
  }

  test("each 2xx stream starts the count again, so a read outlives more drains than attempts", () =>
    fresh(async (own) => {
      for (let n = 0; n < 6; n++) {
        own.cut(0, n % 2 === 0 ? "end" : "drop");
        refuse(own, 503);
      }
      assert.deepEqual(ids(await take(reconnecting(own, 3, 0).read(), 3)), events(1, 2, 3));
      assert.equal(own.requests.length, 13);
    }));

  test("a drained stream counts as the first try of the next run", () =>
    fresh(async (own) => {
      own.cut(1, "end");
      refuse(own, 503, "first");
      refuse(own, 503, "last");
      await assert.rejects(
        take(reconnecting(own, 3, 0).read(), 2),
        failing({ status: 503, detail: "last" }),
      );
      assert.equal(own.requests.length, 3);
    }));

  for (const status of [500, 503, 429]) {
    test(`${status}s on every try fail the read after attempts requests, with the last problem`, () =>
      fresh(async (own) => {
        for (let n = 1; n <= 4; n++) refuse(own, status, `try ${n}`);
        await assert.rejects(
          take(reconnecting(own, 4, 0).read(), 1),
          failing({ type: "urn:example:problem:busy", status, detail: "try 4" }),
        );
        assert.equal(own.requests.length, 4);
      }));
  }

  test("a relay that drops every connection fails the read after attempts requests, with the network problem", () =>
    fresh(async (own) => {
      own.down = true;
      await assert.rejects(
        take(reconnecting(own, 3, 0).read(), 1),
        failing({ type: networkType, status: 0 }),
      );
      assert.equal(own.requests.length, 3);
    }));

  for (const [how, detail] of [
    ["end", /ended the event stream/],
    ["drop", /./],
  ] as const satisfies readonly (readonly [Cut, RegExp])[]) {
    test(`with one attempt, a stream cut (${how}) fails the read with the network problem`, () =>
      fresh(async (own) => {
        own.cut(1, how);
        const deliveries = reconnecting(own, 1, 0).read()[Symbol.asyncIterator]();
        assert.deepEqual((await deliveries.next()).value?.event, cloudEvent(1));
        await assert.rejects(deliveries.next(), (error: unknown) => {
          failing({ type: networkType, status: 0 })(error);
          assert.match((error as StreamError).problem.detail ?? "", detail);
          return true;
        });
        assert.equal(own.requests.length, 1);
      }));
  }

  test("each reconnect waits the delay first", () =>
    fresh(async (own) => {
      const wait = 80;
      refuse(own, 503);
      own.cut(0, "end");
      await take(reconnecting(own, 3, wait).read(), 1);
      const [first, second, third] = own.requests.map(({ at }) => at);
      assert.ok(second - first >= wait - 2, `the first reconnect came after ${second - first}ms`);
      assert.ok(third - second >= wait - 2, `the second reconnect came after ${third - second}ms`);
    }));

  test("a signal that aborts during the delay ends the read quietly, with no reconnect", () =>
    fresh(async (own) => {
      refuse(own, 503);
      const controller = new AbortController();
      const read = reconnecting(own, 3, 60_000).read({ signal: controller.signal });
      const deliveries = read[Symbol.asyncIterator]();
      const next = deliveries.next();
      await delay(50);
      assert.equal(own.requests.length, 1);
      controller.abort();
      assert.deepEqual(await next, { done: true, value: undefined });
      assert.equal(own.requests.length, 1);
      assert.equal(own.open, 0);
    }));

  test("a return() during the delay ends the read quietly and frees the dropped stream", () =>
    fresh(async (own) => {
      own.cut(1, "drop");
      const deliveries = reconnecting(own, 3, 60_000).read()[Symbol.asyncIterator]();
      await deliveries.next();
      const next = deliveries.next();
      await delay(50);
      assert.deepEqual(await deliveries.return?.(), { done: true, value: undefined });
      assert.deepEqual(await next, { done: true, value: undefined });
      assert.equal(own.requests.length, 1);
      await own.drained();
    }));

  test("a reconnect's cursor that a recreated stream doesn't know fails the read with an UnknownCursorError for it", () =>
    fresh(async (own) => {
      own.cut(2, "drop");
      const deliveries = reconnecting(own).read()[Symbol.asyncIterator]();
      await deliveries.next();
      await deliveries.next();
      own.sequence = memorySequence([cloudEvent(1)]).sequence;
      await assert.rejects(deliveries.next(), unknownCursor("2"));
      assert.deepEqual(lastEventIds(own), [undefined, "2"]);
    }));

  for (const [status, title] of [
    [400, "Bad Request"],
    [403, "Forbidden"],
    [404, "Not Found"],
  ] as const) {
    test(`a ${status} to a reconnect fails the read with a StreamError, at once`, () =>
      fresh(async (own) => {
        own.cut(1, "end");
        own.once((_, res) => sendProblem(res, { type: "about:blank", status, title }));
        await assert.rejects(
          take(reconnecting(own).read(), 2),
          failing({ type: "about:blank", status }),
        );
        assert.equal(own.requests.length, 2);
      }));
  }
});

describe("the SSE sequence's events", { timeout }, () => {
  const base = {
    specversion: "1.0",
    id: "e-1",
    source: "/relay",
    type: "lab.test.created",
  } as const;

  async function deliver(text: string, count = 1) {
    let deliveries: { event: CloudEvent; cursor: Cursor }[] = [];
    await fresh(async (own) => {
      own.once((_, res) => {
        startStream(res);
        res.write(text);
      });
      deliveries = await take(sequenceOn(own).read(), count);
    });
    return deliveries;
  }

  test("an event's id is its cursor, and its event field is ignored", async () => {
    const deliveries = await deliver(
      `event: other\nid: c-9\ndata: ${JSON.stringify(base)}\n\nid: c-10\ndata: ${JSON.stringify({ ...base, id: "e-2" })}\n\n`,
      2,
    );
    assert.deepEqual(
      deliveries.map(({ cursor }) => cursor),
      ["c-9", "c-10"],
    );
    assert.deepEqual(deliveries[0].event, base);
  });

  test("top-level extension attributes move into extensions, each as its string", async () => {
    const [{ event }] = await deliver(
      encoded({ ...base, traceparent: "00-1", sampled: true, hops: 3, nothing: null }),
    );
    assert.deepEqual(event, {
      ...base,
      extensions: { traceparent: "00-1", sampled: "true", hops: "3" },
    });
  });

  test("JSON data stays its value, and data of any other type its string", async () => {
    const deliveries = await deliver(
      encoded({ ...base, data: { n: [1, 2] } }, "1") +
        encoded({ ...base, datacontenttype: "application/cloudevents+json", data: [true] }, "2") +
        encoded({ ...base, datacontenttype: "text/plain; charset=utf-8", data: "héllo" }, "3"),
      3,
    );
    assert.deepEqual(
      deliveries.map(({ event }) => event.data),
      [{ n: [1, 2] }, [true], "héllo"],
    );
  });

  test("data_base64 becomes a Uint8Array", async () => {
    const bytes = new Uint8Array([0, 1, 254, 255]);
    const [{ event }] = await deliver(
      encoded({
        ...base,
        datacontenttype: "application/octet-stream",
        data_base64: Buffer.from(bytes).toString("base64"),
      }),
    );
    assert.ok(event.data instanceof Uint8Array);
    assert.deepEqual(event.data, bytes);
    assert.equal("data_base64" in event, false);
  });

  test("binary data round-trips through the relay", async () => {
    const binary: CloudEvent = {
      ...cloudEvent(1),
      datacontenttype: "image/png",
      data: new Uint8Array([9, 8]),
    };
    await fresh(
      async (own) => {
        const [{ event }] = await take(sequenceOn(own).read(), 1);
        assert.deepEqual(event, binary);
      },
      [binary],
    );
  });

  test("the read checks each event's type against its types", async () => {
    await fresh(
      async (own, add) => {
        own.honorTypes = false;
        const deliveries = await take(sequenceOn(own).read({ types: ["lab.a"] }), 2);
        await add(cloudEvent(9, "lab.b"));
        assert.deepEqual(
          deliveries.map(({ event }) => event.id),
          ["event-2", "event-4"],
        );
        assert.deepEqual(own.requests[0].types, ["lab.a"]);
      },
      [
        cloudEvent(1, "lab.b"),
        cloudEvent(2, "lab.a"),
        cloudEvent(3, "lab.a.b"),
        cloudEvent(4, "lab.a"),
      ],
    );
  });

  for (const [name, text] of Object.entries({
    "an event with no id": `data: ${JSON.stringify(base)}\n\n`,
    "an event whose id only carries from the one before": `${encoded(base, "1")}data: ${JSON.stringify(base)}\n\n`,
    "data that isn't JSON": encoded({}).replace("{}", "{nope"),
    "data that isn't an object": encoded([base]),
    "a specversion other than 1.0": encoded({ ...base, specversion: "0.3" }),
    "a missing source": encoded({ ...base, source: undefined }),
    "an empty type": encoded({ ...base, type: "" }),
    "a subject that isn't a string": encoded({ ...base, subject: 5 }),
    "both data and data_base64": encoded({ ...base, data: 1, data_base64: "AA==" }),
    "data_base64 that isn't base64": encoded({ ...base, data_base64: "%%%" }),
    "text data that isn't a string": encoded({ ...base, datacontenttype: "text/plain", data: 1 }),
    "an extension that is an object": encoded({ ...base, nested: { a: 1 } }),
    "an extension name that isn't one": encoded({ ...base, "Trace-Parent": "x" }),
  })) {
    test(`${name} fails the read with a plain Error`, () => raw(text));
  }

  test("an event at the cursor its request resumed from fails the read with a plain Error", () =>
    fresh(async (own) => {
      own.once((_, res) => {
        startStream(res);
        res.write(encoded(base, "2"));
      });
      await assert.rejects(take(sequenceOn(own).read({ after: forged("2") }), 1), otherFailure());
    }));
});

describe("the SSE sequence's quiet ends", { timeout }, () => {
  function holding(own: Relay) {
    let closed!: () => void;
    const gone = new Promise<void>((resolve) => (closed = resolve));
    own.once((req) => req.on("close", closed));
    return gone;
  }

  test("a signal that aborts while the read connects ends it, and frees the request", async () => {
    await fresh(async (own) => {
      const gone = holding(own);
      const controller = new AbortController();
      const deliveries = sequenceOn(own).read({ signal: controller.signal });
      const next = deliveries[Symbol.asyncIterator]().next();
      await delay(50);
      controller.abort();
      assert.deepEqual(await next, { done: true, value: undefined });
      await gone;
    });
  });

  test("a return() while the read connects ends it, and frees the request", async () => {
    await fresh(async (own) => {
      const gone = holding(own);
      const deliveries = sequenceOn(own).read()[Symbol.asyncIterator]();
      const next = deliveries.next();
      await delay(50);
      assert.deepEqual(await deliveries.return?.(), { done: true, value: undefined });
      assert.deepEqual(await next, { done: true, value: undefined });
      await gone;
    });
  });

  test("a signal that aborts while the read waits ends it, and frees the stream", async () => {
    await fresh(async (own) => {
      const controller = new AbortController();
      const read = sequenceOn(own).read({ signal: controller.signal });
      const deliveries = read[Symbol.asyncIterator]();
      for (let n = 0; n < 3; n++) await deliveries.next();
      const next = deliveries.next();
      await delay(50);
      assert.equal(own.open, 1);
      controller.abort();
      assert.deepEqual(await next, { done: true, value: undefined });
      await own.drained();
    });
  });

  test("a return() while the read waits ends it, and frees the stream", async () => {
    await fresh(async (own) => {
      const deliveries = sequenceOn(own).read()[Symbol.asyncIterator]();
      for (let n = 0; n < 3; n++) await deliveries.next();
      const next = deliveries.next();
      await delay(50);
      await deliveries.return?.();
      assert.deepEqual(await next, { done: true, value: undefined });
      await own.drained();
    });
  });

  test("a break frees the stream", async () => {
    await fresh(async (own, add) => {
      await take(sequenceOn(own).read(), 2);
      await own.drained();
      await add(cloudEvent(4));
      assert.equal((await take(sequenceOn(own).read(), 4)).length, 4);
      await own.drained();
    });
  });
});
