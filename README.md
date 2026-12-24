# Herdchestra

Herdchestra is an OMP/pi extension (`src/host/main.mjs`) for orchestrating async sub-tasks via the official `task` tool while tracking working distinctions via `hindsight`.

## Design

- **Official `todo` preserved**: no custom `ledger` tool shadows the host `todo` tool.
- **Short `hindsight` paths**: `hindsight` accepts `{op:"PUT",path:"/<axis>/<value>"}`, `{op:"REPLACE",axes:{"axis":["value"]}}`, or `"sorry"` (normalized internally under `/hindsight/<axis>/<value>`). `trickiestUnconsideredCombination` takes one existing `/<axis>/<value>` path per axis.
- **Lifecycle (#1 + #2 + #7)**:
  - Outer `task` calls are tracked in the scope ledger; nested async `task` calls from bound child sessions are refused.
  - `dispatchAsync` delegates strictly through the official `task` callback.
  - Projected parent prefixes are attached lazily in memory and during child compaction (`session_before_compact`), then retired after compaction (`session_compact`) or shutdown (`session_shutdown`).
  - Parent and child sessions share one CAS ledger tree.

## Verification

Run `bun run test` (runs `bun test tests/core`).
