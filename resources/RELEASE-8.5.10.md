# Herdchestra 8.5.10

Promotes the tested exp-B implementation unchanged. The main session and
forked workers now share one live todo ledger instead of keeping independent
copies. Tool calls charged to a todo name their target explicitly, and a
worker's yield no longer needs to merge a forked ledger.

In the Ember comparison, exp-B passed both SWE tasks and earned 4/7 on IMO.
