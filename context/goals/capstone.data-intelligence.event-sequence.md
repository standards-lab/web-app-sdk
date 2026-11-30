# goal · capstone.data-intelligence.event-sequence

- **State:** idle
- **Task:** none
- **Branch:** none

## Tasks

1. [x] sse-event-sequence

## Decisions

- sse-event-sequence: `event-relay` writes each event's CloudEvents JSON-format document itself.
- sse-event-sequence: `event-relay`'s client builds its `sseSequence` with `attempts` 10 and
  `delay` 2000.

## Pending edits

- capstone-data-intelligence · `context/events.md`, "The browser's transport": link the relay's
  wire contract at web-app-sdk `v0.3.0`'s `docs/events.md#wire-contract` and `sseSequence` at
  `v0.3.0`, in place of stating the contract; state that `event-relay` writes the JSON-format
  document itself and that its client passes `attempts` 10 and `delay` 2000.
- coordinator · `context/web-client.md`, the web-app-sdk entry: name the event sequence's NATS and
  SSE adapters, the SSE adapter (`./events/sse.js`) needing no peer.
