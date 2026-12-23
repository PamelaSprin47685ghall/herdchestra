# Herdchestra clean-break: provisional findings

Record the current distinction, then improve it when evidence changes. There is no separate investigation phase, stop hook, Goal gate, reward or extra model call.

The native OMP extension entry is `src/host/main.mjs`. Its default arm is A; set `HERD_ROUND_ARM=B` to select B. Invalid arms fail explicitly. The same reducer underlies both:

* **A** offers two top-level native tools: `amend({text})` and `axis({text,basis?,ref?})`. They may be called together with ordinary work.
* **B** puts those same two choices on each supported ordinary tool as required fields. Each accepts the appropriate object or `"metoo"`. The first ordinary work response in each native session may specify metoo on all calls. From its second work response on, at least one real choice is due. Both may be supplied. The last real amendment and last real axis win independently in original response order, even if later calls say metoo.

An amend targets the preceding ordinary work beat, never the first user message. An axis records a **provisional** finding based on evidence already seen; use its `X…` reference to update it. Confirmations and revisions retain the prior record. On a loaded session, the native complete-response hook checks declared objects and references before the per-tool preflight. After the first working response, a batch with neither valid choice cannot execute ordinary calls; no extra inference or automatic replay is requested. Independent native checks still apply even after our preflight allows a batch. A declaration to an unknown axis or a correction with no previous business beat is not a valid selection. In A, a shell command string that mentions a control is never proof of a valid declaration. Resume does not reset the first work response. Final text needs no tool or choice. A native Goal tool call remains subject to ordinary preflight and its own native validation.

The full protocol occupies a single stable prefix. Raw source transcripts, original authorization and denials, commands, actual files and tool effects remain authoritative. Ordinary, contiguous assistant/tool records may be replaced in the working view only when the host can identify them as entirely ordinary business data. Generic native OMP has no universal provenance flag, so it displays a corrected account while keeping unmarked or mixed originals. Unknown schemas or existing parameter-name collisions are not modified; B is not claimed to cover every third-party tool.

The branch reads historical working accounts, axes and IDs without altering the old journal or reviving prior workflow rules. Current state is isolated per session/branch. CPU, filesystem, network, authorization and native tool availability are not changed by the bookkeeping.

Run `bun test tests/rounds`. For local OMP wire verification run `HERD_ROUND_ARM=A ROUND_SHELL=native bash tests/rounds/wire-smoke.sh` (repeat with B); omit ROUND_SHELL for host-certified synthetic business fixtures. All model replies are supplied by a local fake provider.
