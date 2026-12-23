# Herdchestra 9.0.4

Herdchestra is an OMP/pi extension for keeping a working ledger while solving software tasks. The default extension is `src/host/main.mjs`, which loads the G2 implementation from `experiments/ledger-d/`. The directory name is historical. The normal entry does not require an arm selector and does not activate the old amend/axis experiment.

## How G2 works

- `/todo` holds phases and their tasks. Use the `ledger` tool for ordinary task bookkeeping. GET can read either book.
- `/hindsight` holds observed distinctions as axes and values. The `hindsight` field on a supported ordinary tool call takes `{op:"PUT",path:"/hindsight/<axis>/<value>"}` to append a value, `{op:"REPLACE",axes:{"axis":["value"]}}` to replace the entire working distinction set atomically, or the literal `"sorry"` to leave it unchanged. An existing value is not overwritten by PUT. A single value is valid, and REPLACE with an empty map clears only the working hindsight set.
- Two further fields record a candidate combination and the concrete check it suggests. The combination is checked against the **post-update** working set. Receipts and previous records keep their original history, including after a restart. No numerical exploration score is shown to the model.
- In an explicit tool selection, include `ledger` for the working ledger, not the stock `todo` tool. Independent native tool validation and execution stay with the host. This release adds no model calls.

9.0.0 release record:

The research source and schema are byte-for-byte those of **G2 `fdef5a6661833d241a1182c39020c75f99af98bf`**. The historical rounds API remains available explicitly; it is not the package default.

9.0.4 starts directly from 9.0.0. It retains every sentence of the original method verbatim, placing each instruction next to a concrete lunar observation or counterexample. It also retains the 9.0.3 worked distinction, full transfer example, legal ledger call and closing ladder; the original schema descriptions remain intact. The schema structure, runtime and errors are unchanged.

## Verify locally

Run `bun run test` and `TMPDIR=/var/tmp bash tests/ledger-d/wire.sh`. The latter runs the normal extension entry with a local fake provider, checks the exposed schemas and actual tool receipts, and verifies the ledger after reopening the session. No paid model is needed.
