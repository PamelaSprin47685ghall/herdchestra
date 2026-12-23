# 9.1.0 planning ledger prototype

Base 9.0.4 (3c54741264d1223bac9b3f630e6b8e8bd658b996). This standalone pure data module models task plans and historical planning observations. The budget is an estimate, unchanged by observations. A demand outside the plan records a separately visible deficit and the Lite 2 warning. The module has no executor or integration with actual tool admission, resource limits or permissions. Hindsight remains untouched. Not a formal 9.1.0 release.

Test with node --test experiments/plan-910/core.test.mjs.

The 9.1.0 local candidate registers `plan_budget` independently through the existing extension entry point; original ledger and Hindsight remain unmodified. `RECORD` accepts optional `for` only for historical planning bookkeeping. The fake host roundtrip verifies registration, storage and replay; real model calls are not verified. No official benchmark launched.
