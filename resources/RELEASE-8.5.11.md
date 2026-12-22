# Herdchestra 8.5.11

Fixes the Web Workbench freezing whenever an in-process subagent starts: each
extension binding now owns its session runtime, so omp rebinding the UI
extension to a subagent session no longer replaces the main bridge.

Subagent tabs in the Web Workbench now show the subagent's live conversation
through the same transcript view as the main session, with a composer that
sends messages to that subagent (steer, follow up, or interrupt), aborts its
turn, and revives parked subagents through omp's agent lifecycle. Completed
subagents without a live session fall back to their persisted transcript, and
tool-card inspect buttons resolve to the spawned subagent by parent tool call
id.
