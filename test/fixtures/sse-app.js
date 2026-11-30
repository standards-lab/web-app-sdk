import { createClient } from "@standards-lab/web-app-sdk/api.js";
import { sseSequence } from "@standards-lab/web-app-sdk/events/sse.js";

let reading;

window.read = ({ after, types, attempts = 3, delay = 0 }) => {
  const sequence = sseSequence({
    client: createClient({ base: "/" }),
    path: "events",
    attempts,
    delay,
  });
  const deliveries = sequence.read({ after, types });
  const state = { received: [], error: null, done: false };
  reading = { deliveries, state };
  (async () => {
    try {
      for await (const { event, cursor } of deliveries) {
        state.received.push({ cursor, id: event.id, type: event.type, data: event.data });
      }
    } catch (error) {
      state.error = { name: error.name, message: error.message, cursor: error.cursor ?? null };
    }
    state.done = true;
  })();
};

window.reading = () => reading.state;

window.stop = async () => {
  await reading?.deliveries.return();
};
