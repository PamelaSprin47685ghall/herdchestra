# Herdchestra 8.6.6: panhandle planning-exception accounting & v9 hindsight backport

Based directly on `8.6.4` (`c34baad`), preserving existing `v8.6.5` (`5cec57b`). This release revives `panhandle` accounting on the existing v8 `todo-budget` ledger, recovering the abandoned intent from `exp/865-panhandle-notebook` (`904daa7`), and backports the latest v9 (`9.1.3`) hindsight methodology wording.

- `recordPanhandleOnLedger(ledger, { id, task, points })` compares a planning demand against an open TODO item's remaining budget without granting, debiting, or altering any item's budget or spent points.
- Unassigned demand (`task: null`) and closed/completed/abandoned/removed items have `0` available remaining points, so the full demand counts as shortfall.
- Duplicate event IDs replay idempotently; conflicting `(task, points)` for an existing ID returns `PANHANDLE_EVENT_CONFLICT` without mutating state.
- When shortfalls exist, `todoBudgetSnapshot()` and `projectPlanLedger()` surface `panhandle: { count, points, incidents, warning: "Panhandling is discredit, not rescue." }`.
- `StewardStation.recordPanhandle()` (also on `budgetPort()`) executes synchronously and persists non-duplicate events.
- Backported v9 (`9.1.3`) hindsight guidance wording into `resources/prompts/constitution.md` and `src/host/work-notes.mjs`.
- Zero changes to `for` attribution, centipoint admission, overdraft circuit-breaking, G2 shared hindsight, or the outside-scope advisory.
