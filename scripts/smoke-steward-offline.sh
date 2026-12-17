#!/usr/bin/env bash
# Real-omp, no-network offline smoke for the wait / sync / single-level rules.
#
# Usage: scripts/smoke-steward-offline.sh [/path/to/omp] [--case NAME|--all]
# Every case runs with an isolated HOME and the in-process fixture provider.
# Assertions judge the host's own tool_execution_end evidence, not the
# fixture's plan: a sole wait has no following model call to carry its result.
set -uo pipefail

repo=$(cd -- "$(dirname -- "$0")/.." && pwd)
selected=${HERD_OFFLINE_CASE:-all}
bin=

while (($#)); do
	case "$1" in
	--case)
		shift
		(($#)) || { echo 'Usage: --case NAME' >&2; exit 64; }
		selected=$1
		;;
	--all) selected=all ;;
	-h | --help)
		echo 'Usage: smoke-steward-offline.sh [/path/to/omp] [--case NAME|--all]'
		exit 0
		;;
	-*) echo "Unknown option: $1" >&2; exit 64 ;;
	*)
		[[ -z $bin ]] || { echo 'Usage: at most one omp path' >&2; exit 64; }
		bin=$1
		;;
	esac
	shift
done

if [[ -z $bin ]]; then
	if command -v omp >/dev/null 2>&1; then
		bin=$(command -v omp)
	elif [[ -x $HOME/.local/bin/omp ]]; then
		bin=$HOME/.local/bin/omp
	else
		echo 'omp binary not found; pass its path as the first argument' >&2
		exit 64
	fi
fi
[[ -x $bin ]] || { echo "omp binary is not executable: $bin" >&2; exit 64; }

case $selected in
wait-sole | wait-multi | sync | nested-dry | all) ;;
*)
	echo "Unknown case: $selected (use wait-sole|wait-multi|sync|nested-dry|all)" >&2
	exit 64
	;;
esac

run_case() {
	local scenario=$1 home trace terminal rc py_rc
	home=$(mktemp -d)
	trace=$home/trace.ndjson
	terminal=$home/terminal

	cat >"$home/models.yml" <<'JSON'
{"providers":{"steward-fixture":{"baseUrl":"http://127.0.0.1:1/v1","api":"openai-completions","apiKey":"fixture-not-a-credential","models":[{"id":"herd-offline","name":"Herdchestra offline fixture","reasoning":false,"input":["text"],"contextWindow":100000,"maxTokens":4096,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}
JSON

	local prompt="Run the offline Herdchestra fixture case $scenario."
	case $scenario in
	wait-sole) prompt="Engage Herdchestra with one sync task, yield out, then end with one sole wait." ;;
	wait-multi) prompt="Engage Herdchestra with one sync task, yield out, then wait and run one bash marker in the same turn." ;;
	sync) prompt="Use one sync task in this same session, then yield and continue here." ;;
	nested-dry) prompt="Dispatch one worker, then end this turn with one sole wait while it runs." ;;
	esac

	local -a cmd=(
		env -i
		"HOME=$home"
		"PATH=/usr/bin:/bin"
		"TERM=xterm-256color"
		"PI_CODING_AGENT_DIR=$home"
		"OMP_CODING_AGENT_DIR=$home"
		"HERD_OFFLINE_CASE=$scenario"
		"HERD_OFFLINE_TRACE=$trace"
		timeout --kill-after=2 30 "$bin"
		--offline
		--provider steward-fixture
		--model herd-offline
		--no-session
		--no-extensions
		--approval-mode yolo
		--extension "$repo/scripts/steward-fixture-provider.mjs"
		--extension "$repo/src/host/main.mjs"
		--print "$prompt"
	)

	cd "$repo" || return 1
	if unshare -Urn true >/dev/null 2>&1; then
		unshare -Urn "${cmd[@]}" >"$terminal" 2>&1
		rc=$?
	else
		echo "note: user namespaces unavailable; running without unshare (fixture provider is loopback-only)" >&2
		"${cmd[@]}" >"$terminal" 2>&1
		rc=$?
	fi

	python3 - "$scenario" "$trace" "$terminal" "$rc" <<'PY'
import json, pathlib, re, sys

case = sys.argv[1]
trace_path, terminal_path, rc = pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), int(sys.argv[4])


def fail(message):
    print(f"FAIL[{case}]: {message}", file=sys.stderr)
    if terminal_path.exists():
        text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", terminal_path.read_text(errors="replace"))
        print(text[-3000:], file=sys.stderr)
    raise SystemExit(1)


if rc != 0:
    fail(f"omp exited {rc}")
if not trace_path.exists():
    fail("fixture produced no trace")

rows = []
for line in trace_path.read_text(errors="replace").splitlines():
    if not line.strip():
        continue
    try:
        rows.append(json.loads(line))
    except json.JSONDecodeError as exc:
        fail(f"invalid trace JSON: {exc}")

models = [r for r in rows if r.get("kind") == "model" and not r.get("sideChannel")]
events = [r for r in rows if r.get("kind") == "event"]
main = [r for r in models if r.get("actorKind") == "main"]
workers = [r for r in models if r.get("actorKind") == "worker"]
grandchildren = [r for r in models if r.get("actorKind") == "grandchild"]
tool_ends = [e for e in events if e.get("eventType") == "tool_execution_end"]
agent_ends = [e for e in events if e.get("eventType") == "agent_end"]
if not tool_ends:
    fail("host produced no tool_execution_end evidence")


def names(row):
    return row.get("nextNames", [])


def ended(tool, needle="", actor_id=None):
    out = [e for e in tool_ends if e.get("toolName") == tool and needle in e.get("resultText", "")]
    if actor_id is not None:
        out = [e for e in out if e.get("actorId") == actor_id]
    return out


def one_main(index):
    found = [r for r in main if r.get("index") == index]
    if len(found) != 1:
        fail(f"expected exactly one main model call at index {index}, saw {len(found)}")
    return found[0]


def engagement():
    """Herd must be in charge before any wait is judged."""
    task_row = one_main(1)
    if names(task_row) != ["task"] or '"sync"' not in json.dumps(task_row.get("nextArgs", [])):
        fail("first main call was not the engaging sync task")
    task_ends = ended("task", "sync")
    if len(task_ends) != 1 or task_ends[0].get("isError"):
        fail("engaging sync task never produced one successful same-session result")
    yield_row = one_main(2)
    if names(yield_row) != ["yield"]:
        fail("second main call was not the sync yield")
    yield_ends = ended("yield", "Exited sync")
    if len(yield_ends) != 1 or yield_ends[0].get("isError"):
        fail("sync yield never produced its local exit result")
    details = yield_ends[0].get("details") or {}
    if details.get("status") != "success" or details.get("type") != ["herd-sync"]:
        fail(f"sync yield details are not the non-terminal section: {details!r}")
    result = details.get("result") or {}
    if result.get("sameSession") is not True or result.get("exitedScope") is not True:
        fail(f"sync yield result does not mark a same-session exit: {result!r}")
    for wait_end in ended("wait"):
        if wait_end["seq"] < task_ends[0]["seq"]:
            fail("wait executed before Herd engaged (native wait path)")
    return task_ends[0]


if case == "wait-sole":
    engagement()
    waits = ended("wait", "no-op")
    if len(waits) != 1 or waits[0].get("isError"):
        fail(f"expected exactly one successful no-op wait execution, saw {waits!r}")
    if (waits[0].get("details") or {}).get("noOp") is not True:
        fail(f"wait execution details do not mark noOp: {waits[0].get('details')!r}")
    wait_row = one_main(3)
    if names(wait_row) != ["wait"]:
        fail("third main model call was not the sole wait")
    expected_id = (wait_row.get("nextToolCalls") or [{}])[0].get("id")
    if not expected_id or waits[0].get("toolCallId") != expected_id:
        fail("executed wait event does not match the sole wait tool call")
    if [r.get("index") for r in main] != [1, 2, 3]:
        fail(f"main model calls continued after sole wait: {[r.get('index') for r in main]}")
    if not any(e["seq"] > waits[0]["seq"] for e in agent_ends):
        fail("no agent_end followed the sole wait")
elif case == "wait-multi":
    engagement()
    pair_row = one_main(3)
    if set(names(pair_row)) != {"wait", "bash"} or len(names(pair_row)) != 2:
        fail("third main model call was not wait+bash in one turn")
    waits = [e for e in ended("wait", "no-op") if not e.get("isError")]
    if len(waits) != 1 or (waits[0].get("details") or {}).get("noOp") is not True:
        fail("multi-turn wait was not exactly one successful no-op execution")
    bashes = ended("bash", "MULTI_BASH_OK")
    if len(bashes) != 1 or bashes[0].get("isError"):
        fail("bash sibling in the multi-tool turn did not execute successfully")
    final_row = one_main(4)
    if final_row.get("nextText") != "MULTI_WAIT_COMPLETED":
        fail("loop did not continue past the multi-tool turn to its final text")
    if final_row["seq"] < waits[0]["seq"] or final_row["seq"] < bashes[0]["seq"]:
        fail("final text was planned before both multi-tool results executed")
elif case == "sync":
    engagement()
    if not any(r.get("syncReceipt") for r in main):
        fail("no sync-role receipt (DEVOPS + stewardMode: sync) ever reached the model")
    if len(ended("bash", "SYNC_CONTINUED_OK")) != 1:
        fail("the same session did not continue with bash after sync yield")
    if one_main(4).get("nextText") != "SYNC_COMPLETED":
        fail("sync case did not reach its final text after yielding")
elif case == "nested-dry":
    if grandchildren:
        fail("a grandchild worker ran (multi-level task leaked through)")
    worker_scopes = sorted({r.get("scopeId") for r in workers if r.get("scopeId")})
    if len(worker_scopes) != 1:
        fail(f"expected exactly one worker scope, saw {worker_scopes!r}")
    scope = worker_scopes[0]

    dispatch_row = one_main(1)
    if names(dispatch_row) != ["task"] or "OFFLINE_WORKER_TASK" not in json.dumps(dispatch_row.get("nextArgs", [])):
        fail("main never dispatched the single worker")
    if not ended("bash", "WORKER_BASH_MARKER", actor_id=scope):
        fail("worker bash evidence never executed")

    nested_row = [r for r in workers if r.get("index") == 2]
    if len(nested_row) != 1 or names(nested_row[0]) != ["task"]:
        fail("worker never attempted its nested dispatch as its second call")
    if "GRANDCHILD_SHOULD_NOT_RUN" not in json.dumps(nested_row[0].get("nextArgs", [])):
        fail("worker's second call was not the nested dispatch attempt")
    refusals = [
        e for e in ended("task", actor_id=scope)
        if e.get("isError") and any(m in e.get("resultText", "") for m in ("DISPATCH_OUTSIDE_ONLY", "Only the root", "outer MAIN", "may dispatch"))
    ]
    if len(refusals) != 1:
        fail(f"worker's nested task was not rejected exactly once with a dispatch refusal: {refusals!r}")
    worker_yields = ended("yield", actor_id=scope)
    if len(worker_yields) != 1 or worker_yields[0].get("isError"):
        fail("worker yield never executed successfully exactly once")

    wait_row = one_main(2)
    if names(wait_row) != ["wait"]:
        fail("main's second model call was not the pre-wake sole wait")
    main_waits = [e for e in ended("wait", "no-op", actor_id="Main") if not e.get("isError")]
    if len(main_waits) != 1 or (main_waits[0].get("details") or {}).get("noOp") is not True:
        fail("pre-wake sole wait was not exactly one successful main no-op execution")
    wait_end = main_waits[0]
    if not any(wait_end["seq"] < e["seq"] for e in agent_ends):
        fail("no agent_end followed the pre-wake sole wait")

    wake_rows = [r for r in main if r.get("hasWake")]
    if not wake_rows:
        fail("parent never received the worker wake")
    wake_pos = main.index(wake_rows[0])
    transitions = sum(
        1 for i, row in enumerate(main)
        if row.get("hasWake") and (i == 0 or not main[i - 1].get("hasWake"))
    )
    if transitions != 1:
        fail(f"wake transition occurred {transitions} times, expected exactly once")
    for row in main[:wake_pos]:
        if row.get("dryMarkerCount") != 0:
            fail("dry payload appeared in a parent context before the wake")
    for row in main[wake_pos:]:
        if row.get("dryMarkerCount") != 1:
            fail("dry payload must appear exactly once in every post-wake parent context")
    if wake_rows[0]["seq"] < wait_end["seq"]:
        fail("parent wake context was planned before the sole wait executed")

    entries = wake_rows[0].get("contextEntries") or []
    wake_idx = next(
        (i for i, e in enumerate(entries)
         if e.get("role") == "user" and ("Structured yield" in e.get("text", "") or "DRY_PAYLOAD_MARKER" in e.get("text", ""))),
        None,
    )
    if wake_idx is None:
        fail("first wake context has no wake-prompt entry")
    receipt_idxs = [i for i in range(wake_idx) if entries[i].get("herdSkill")]
    start = (receipt_idxs[-1] + 1) if receipt_idxs else 0
    transplant_slice = entries[start:wake_idx]
    if not transplant_slice:
        fail("first wake context contains no transplanted worker record")
    slice_json = json.dumps(transplant_slice)
    if "WORKER_BASH_MARKER" not in slice_json:
        fail("transplanted worker record lost its bash work evidence")
    if "DRY_PAYLOAD_MARKER" in slice_json:
        fail("transplanted worker record duplicated the yield payload")
    for entry in transplant_slice:
        for call in entry.get("calls", []):
            if call.get("name") in {"yield", "break"}:
                fail("transplant dragged an exit-control call into the parent context")
        result = entry.get("result") or {}
        if result.get("name") in {"yield", "break"}:
            fail("transplant dragged an exit-control result into the parent context")
    if not any(
        (e.get("result") or {}).get("name") == "task" and "DISPATCH_OUTSIDE_ONLY" in e.get("text", "")
        for e in transplant_slice
    ):
        fail("transplanted record does not retain the worker's nested-task refusal")

    if len(ended("bash", "PARENT_AFTER_WAKE_OK")) != 1:
        fail("parent did not execute its post-wake bash exactly once")
    if one_main(4).get("nextText") != "PARENT_NESTED_DRY_COMPLETED":
        fail("parent did not reach its final text after the wake")
else:
    fail(f"unknown case {case}")

print(f"PASS[{case}]")
PY
	py_rc=$?
	if ((py_rc != 0)); then
		echo "artifacts kept at: $home" >&2
		return 1
	fi
	rm -rf -- "$home"
	return 0
}

if [[ $selected == all ]]; then
	failed=0
	for one in wait-sole wait-multi sync nested-dry; do
		run_case "$one" || failed=1
	done
	exit "$failed"
fi

run_case "$selected"
