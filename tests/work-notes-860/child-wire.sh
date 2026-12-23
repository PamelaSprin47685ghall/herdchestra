#!/bin/bash
set -euo pipefail
umask 077
R=$(cd "$(dirname "$0")/../.." && pwd)
F=$(mktemp -d "${TMPDIR:-/tmp}/herd860-child-XXXXXXXX")
echo "Synthetic fixture: $F"
mkdir -m700 "$F"/{agent,home,work,sessions,xdg}
cat > "$F/agent/config.yml" <<'YAML'
advisor:
  enabled: false
display:
  stepSummaries: false
startup:
  setupWizard: false
mcp:
  namespaceThreshold: 0
  evalNamespaces: false
tools:
  discoveryMode: false
retry:
  enabled: false
inlineToolDescriptors: off
YAML

FIX="$F" python3 "$R/tests/work-notes-860/child-mock.py" >"$F/mock.log" 2>&1 & M=$!
trap 'kill "$M" 2>/dev/null || true' EXIT
for i in $(seq 1 50);do [ -s "$F/port" ] && break;sleep .1;done;PORT=$(cat "$F/port")
cat > "$F/agent/models.yml" <<YAML
providers:
  fixture:
    baseUrl: http://127.0.0.1:$PORT/v1
    api: openai-completions
    auth: none
    models:
      - id: fixture
        name: Fixture
        reasoning: false
        input: [text]
        contextWindow: 16000
        maxTokens: 2000
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}
YAML
TOOLS=read,write,edit,ast_edit,bash,grep,glob,eval,task,wait,goal,debug,todo
printf '%s\n' 'INVOICE-FIXTURE: gross 100' > "$F/work/invoice.txt"
ENTRY="$R/src/host/main.mjs"
run_omp(){ HOME="$F/home" XDG_CONFIG_HOME="$F/xdg" PI_CODING_AGENT_DIR="$F/agent" timeout 90s omp --cwd "$F/work" --session-dir "$F/sessions" --model fixture/fixture --thinking off --no-extensions -e "$ENTRY" --no-skills --no-rules --no-context-files --no-lsp --tools "$TOOLS" --append-system-prompt "SYS-GUIDANCE-92: report invoice facts honestly." --print "$@" >"$F/omp.log" 2>&1 || { cat "$F/omp.log";exit 1; }; }
run_omp --wait-async 'PARENT-INVOICE-FIXTURE: organize and delegate a synthetic invoice amount check.'
run_omp --continue 'FOLLOWUP-INVOICE-FIXTURE: use the result to check the shared invoice and rounding dimensions.'
if [[ "${INVOICE_CASE:-}" == concurrent-replace ]]; then
 FIX="$F" python3 "$R/tests/work-notes-862/child-conflict-check.py"
else
 FIX="$F" python3 "$R/tests/work-notes-860/child-check.py"
fi
