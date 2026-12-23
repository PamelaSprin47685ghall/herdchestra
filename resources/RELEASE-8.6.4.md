# Herdchestra 8.6.4: clarify when to start work

This bug-fix release is based directly on 8.6.2. The old reminder was attached to each historical G2 view and could be mistaken for an instruction not to explore while already working inside a scope.

MAIN now receives a short advisory when no foreground work scope is active: **When no work scope is active, consider entering one before starting work.** It does not repeat on every call, in a sync scope, or in a child worker. A return to MAIN after a foreground scope can issue the advisory again. Previous advisories stay at their original positions in the conversation; they are not added to hindsight snapshots.

There is no TODO ablation in 8.6.4. The shared future plan, per-item planning points, required `for` attribution on chargeable calls, and all existing admission decisions remain as in 8.6.2. G2 shared hindsight and its concurrent PUT/REPLACE rules are unchanged. This advisory does not change any tool's availability, execution, or resource limits.
