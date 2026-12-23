# Herdchestra 8.6.2: concurrent working-note changes

8.6.1 ordered all writes, but a delayed PUT could revive a value that another agent had just removed. 8.6.2 tracks which committed working view each agent could actually see. No new tool argument is required.

| Concurrent notes | Result |
| --- | --- |
| PUT + PUT | Set union; adding the same value again never duplicates it. |
| PUT + REPLACE | The replacement wins even if the old PUT arrives second. A later request that has seen the replacement can add the value again. |
| REPLACE + REPLACE | The last valid replacement committed to the tree wins, even if its proposed combination is invalid. |

Every accepted REPLACE is a boundary, including replacement with identical or empty axes. An invalid REPLACE is not. Combination validation always runs on the resulting geometry and the shared history. A real, novel tuple can be recorded even when the proposed PUT was superseded; an invalid or repeated tuple never becomes a new registration. A note conflict does not suppress the ordinary tool action or its receipt.

For each ordinary provider request, the host matches the full working-note snapshots produced by this session’s context projection against the request’s user-content blocks. It does not read the latest head at tool execution and pretend the agent saw it. If the provider payload does not include a recognizable snapshot, the host conservatively uses revision zero. Every call in one assistant response gets the same observed revision; an internal session entry retains that basis for a replay of pending calls. Calls commit in observed transaction order. The SQLite transactions retain the original wall time, author and call, and a monotonic revision breaks ties or clock rollback. Duplicate author/call pairs cannot advance the head twice.

The old 8.6.1 log did not distinguish a no-change replacement from other no-change calls. On first opening an old store, its current head becomes a conservative boundary, without inventing timestamps, causes or metadata for old events. Subsequent requests can observe that head normally. The notes protocol does not alter native tool results, permissions, model configuration, or the budgeted future plan.
