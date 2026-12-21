# Herdchestra 8.5.6

Persists solver-side SSOT blog broadcast notices instead of injecting them
ephemerally into a single request context, preventing prefix cache misses on
the following turn:

- `withSolverBlogBroadcast()` persists each drained batch via
  `sessionManager.appendMessage(notice)` and appends it to the live
  `agent.state.messages` array (deduping when `live === messages`).
- Delivery is strictly gated on persistence: if `appendMessage` is missing or
  throws, the error is recorded and the notice is neither injected into the
  request nor popped from `pending`, so an unpersisted notice can never enter
  the conversation and disappear on the next turn.
- Audited all other context and message-injection paths (`advisor-steer.mjs`,
  `criticizer-presentation.mjs`, `blogger-bridge.mjs`, `wiring.mjs`,
  `steward-station.mjs`, `worker-station.mjs`); they already route through
  persisted host channels or perform pure deterministic transforms on persisted
  messages.
