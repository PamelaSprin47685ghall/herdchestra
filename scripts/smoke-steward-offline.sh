#!/usr/bin/env bash
# No-network offline smoke test against a real omp binary.
set -euo pipefail
repo=$(cd -- "$(dirname -- "$0")/.." && pwd)
if (($# == 0)); then echo 'Usage: smoke-steward-offline.sh /path/to/omp [cli.js]' >&2; exit 64; fi
home=$(mktemp -d)
trap 'rm -rf -- "$home"' EXIT
scenario=${LITE2_FIXTURE_CASE:-sync}
print_case=${LITE2_FIXTURE_PRINT:-0}
session=(--no-session)
if [[ "$scenario" == goal || "$scenario" == async ]]; then session=(--session-dir "$home/sessions"); fi
if [[ "$print_case" == 1 && "$scenario" == async ]]; then
  startup=(--mode rpc)
elif [[ "$scenario" == goal ]]; then
  startup=(--mode rpc)
elif [[ "$print_case" == 1 ]]; then
  startup=(--print "Exercise Steward and DevOps using an offline fixture")
else
  startup=(--goal "Exercise Steward sync and native Goal")
fi
cat > "$home/models.yml" <<'JSON'
{"providers":{"steward-fixture":{"baseUrl":"http://127.0.0.1:1/v1","api":"openai-completions","apiKey":"fixture-not-a-credential","models":[{"id":"herd-offline","name":"Herdchestra offline fixture","reasoning":false,"input":["text"],"contextWindow":100000,"maxTokens":4096,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}
JSON
cd "$repo"
run_omp() {
unshare -Urn env -i HOME="$home" PATH="/usr/bin:/bin" TERM=xterm-256color \
  PI_CODING_AGENT_DIR="$home" LITE2_FIXTURE_TRACE="$home/trace" LITE2_FIXTURE_CASE="$scenario" LITE2_FIXTURE_PRINT="$print_case" LITE2_FIXTURE_WRITE="$home/must-not-write" LITE2_FIXTURE_DEVOPS="$home/devops-wrote" LITE2_FIXTURE_ARTIFACT_DIR="$home" \
  timeout --kill-after=2 16 "$@" --offline --provider steward-fixture --model herd-offline \
  "${session[@]}" --no-extensions --approval-mode yolo --extension "$repo/scripts/steward-fixture-provider.mjs" \
  --extension "$repo/src/host/main.mjs" "${startup[@]}" \
  > "$home/terminal" 2>&1
}
if [[ "$scenario" == goal ]]; then
  {
    printf '%s\n' '{"id":"goal-start","type":"goal","op":"create","objective":"Verify native Goal opt-in with the offline fixture"}'
    sleep 1
    printf '%s\n' '{"id":"fixture","type":"prompt","message":"Complete the current offline Goal"}'
    sleep 4
  } | run_omp "$@" || true
elif [[ "$print_case" == 1 && "$scenario" == async ]]; then
  {
    printf '%s\n' '{"id":"fixture","type":"prompt","message":"Exercise two asynchronous QA workers"}'
    sleep 10
  } | run_omp "$@" || true
else
  run_omp "$@" || true
fi
python3 - "$home" "$scenario" "$print_case" <<'PY'
import json, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
print_case = sys.argv[3] == "1"
trace = [json.loads(l) for l in (root / "trace").read_text().splitlines()] if (root / "trace").exists() else []
steps = [o["step"] for o in trace if o.get("step")]
assert all("continue" not in o.get("tools", []) for o in trace), "retired tool reached the model"
print("Fixture:", [o for o in trace if "startupApi" in o], "Steps:", steps)
terminal = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", (root / "terminal").read_text(errors="replace"))
if sys.argv[2] == "goal":
    assert steps == ["goal"], (steps, terminal[-1700:])
    assert next(r for r in trace if r.get("step") == "goal").get("stewardReceipt"), "user Goal did not opt into Steward"
    assert any("Status: complete" in r.get("text", "") for o in trace for r in o.get("recent", [])), [(o.get("step"), o.get("recent")) for o in trace]
    print("Offline native Goal RPC: host-initiated goal opts in and completes.")
    raise SystemExit(0)
if sys.argv[2] == "native":
    assert steps == ["bash_select"], steps
    assert all(not r.get("stewardReceipt") for r in trace), "native ls received a Steward receipt"
    ls_results = [r for o in trace for r in o.get("recent", []) if r.get("name") == "bash_select"]
    assert any(not r.get("isError") and "AGENTS.md" in r.get("text", "") for r in ls_results)
    assert all(not r.get("warned") for r in ls_results)
    print("Offline native ls: one tool call, one normal reply, no dispatch or break.")
    raise SystemExit(0)
if sys.argv[2] == "async":
    workers = sorted({o["worker"] for o in trace if o.get("worker")})
    complete = any("Status: complete" in r.get("text", "") for o in trace for r in o.get("recent", []))
    reports = {r for o in trace if not o.get("sideChannel") for r in o.get("seenReports", [])}
    if workers != ["ALPHA", "BETA"] or reports != {"ALPHA", "BETA"} or (not print_case and not complete):
        print("Async trace:", [(o.get("step"), o.get("worker"), o.get("recent")) for o in trace if "tools" in o][:15])
        print(terminal[-2000:])
        raise SystemExit("fixture did not launch both async jobs and deliver their reports")
    if print_case:
        for marker in ("ALPHA", "BETA"):
            assert (root / f"qa-{marker}.mjs").is_file(), f"QA {marker} did not write the shared test"
            assert any(r.get("name") == "bash_select" and not r.get("isError") and
                       f"QA test executed: {marker}" in r.get("text", "")
                       for o in trace if not o.get("worker") for r in o.get("recent", [])), f"DevOps did not run QA {marker}'s test"
    # Verify independent child JSONL files were created and contain zero copied parent history!
    session_files = sorted((root / "sessions").rglob("*.jsonl"))
    sub_files = [p for p in session_files if p.parent != (root / "sessions")]
    assert len(sub_files) >= 2, f"Expected >=2 independent QA sub-session JSONLs, found {session_files}"
    for sf in sub_files:
        content = sf.read_text(errors="replace")
        assert "Exercise two asynchronous QA workers" not in content, f"Parent prompt leaked into child JSONL {sf}"
    print(f"Offline asynchronous Steward smoke passed ({len(sub_files)} isolated QA sub-session JSONLs verified).")
    raise SystemExit(0)
expected = ["todo", "break", "bash_select", "read", "rg_select", "write", "todo", "write", "break"]
if not print_case:
    expected.append("goal")
if steps != expected:
    print(terminal[-2000:])
    raise SystemExit(f"fixture steps {steps} != expected {expected}")
if (root / "must-not-write").exists():
    raise SystemExit("Steward write reached the filesystem")
results = [r for o in trace for r in o.get("recent", [])]
if not any(r.get("name") == "bash_select" and not r.get("isError") and "fixture allowed bash" in r.get("text", "") and "outside a scope" in r.get("text", "") for r in results):
    print(results[:12])
    raise SystemExit("outside Bash did not return real output plus a warning")
if not any(r.get("name") == "write" and r.get("isError") for r in results):
    raise SystemExit("native write did not produce a denial")
for name in ("read",):
    if not any(r.get("name") == name and not r.get("isError") and "Ticket Station Method" in r.get("text", "") and r.get("warned") for r in results):
        raise SystemExit(f"Steward {name} did not return actual output plus its warning")
if not any(r.get("name") == "rg_select" and not r.get("isError") and "Ticket Station Method" in r.get("text", "") for r in results):
    raise SystemExit("rg_select did not return verbatim evidence")
if (root / "devops-wrote").read_text() != "devops integration witness":
    raise SystemExit("DevOps could not write in its synchronous scope")
root_turns = [o for o in trace if "todo" in o.get("tools", []) and not o.get("sideChannel")]
if len(root_turns) > 15:
    print("Recent frames:", [o.get("recentFrames") for o in root_turns[-2:]])
    raise SystemExit("fixture drove extra model turns after Goal completion")
if "Offline Steward smoke finished." not in terminal:
    print(terminal[-2000:])
    raise SystemExit("fixture did not finish")
print("Offline Steward smoke passed.")
PY
