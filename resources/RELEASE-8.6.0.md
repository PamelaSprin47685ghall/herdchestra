# Herdchestra 8.6.0

8.6.0 brings the G2 working-record method into the mature 8.x orchestration workflow. The experiment’s ordinary hindsight data model is adopted without replacing the existing role lifecycle or budget ledger.

## What's new

- **Past learning:** supported ordinary tool calls carry structured `hindsight`, `trickiestUnconsideredCombination` and `trickiestElaboration`. Hindsight supports append-only value `PUT`, atomic note-set `REPLACE`, and the literal `"sorry"` when there is no new learning. Record meaningful axes and observed values; use the updated geometry for a consequential unexplored combination and explain its neighboring contrast.
- **Future planning:** the original shared, budgeted Todo remains the sole authoritative plan. The native Todo operations still create, start, close, and remove tasks; the read-only `/todo` tree in successful results shows the same task IDs, status and accounting. Required `for` attribution, budgets and prior spend are retained. The separate historical `blogHindsight` field is no longer required or written by normal Todo calls.
- **Persistence:** per-session hindsight is journaled alongside unchanged native tool receipts. A child inherits a fork-time working-note snapshot before maintaining its own record. Compaction carries a frozen note snapshot to the context boundary; this is not a rewrite of the conversation or an unconditional promise of cache hits.
- **Related sessions:** actual note-set changes use the existing persistent broadcast queue to send source-attributed agent notices to other related live sessions. The recipient receives the notice on its normal next request, without an extra turn or automatic modification of its own work notes. Point-to-point advice and report-only async returns remain distinct.

## Workflow clarification

MAIN alone dispatches the existing first-level background workers and foreground slice. A worker treats further subdivision of its own assignment as local synchronous substeps, executes them within its current role and reports the result or blocker through `yield`. This is a working instruction, not a new nested dispatch operation: no grandchildren are created and existing task refusal and tool-role behavior remain in place.

## Compatibility

The established 8.x native workflow, in-place role transitions, and lazy inherited transcript remain the basis of the runtime. Historical Q&A blog entries and archived notices are retained for lookup through read-only `BlogGet`; 8.6.0 does not automatically convert that archive into the new axes. No second future plan is created.

Working-note validation checks the shape of the record and tuple selection. It does not certify that a distinction is true or that a task is correctly solved.

The old per-round language, synthetic console, and mode-summary tails are no longer emitted. G2 work-note views carry just one scope hint: `Avoid work outside the current scope.` Real tool results, runtime failures, and actual tool-availability notices are unaffected.
