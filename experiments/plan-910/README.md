# 9.1.0 planning ledger prototype

Base 9.0.4 (3c54741264d1223bac9b3f630e6b8e8bd658b996). This standalone pure data module models task plans and historical planning observations. The budget is an estimate, unchanged by observations. A demand outside the plan records a separately visible deficit and the Lite 2 warning. The module has no executor or integration with actual tool admission, resource limits or permissions. Hindsight remains untouched. Not a formal 9.1.0 release.

Test with node --test experiments/plan-910/core.test.mjs.
