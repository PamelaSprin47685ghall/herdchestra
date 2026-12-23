#!/bin/bash
set -euo pipefail
umask 077
R=$(cd "$(dirname "$0")/../.." && pwd)
F=$(mktemp -d "${TMPDIR:-/tmp}/round-slug-c-wire.XXXXXXXX")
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
if [[ -n ${ROUND_SHELL:-} ]]; then sed -i "s/discoveryMode: false/discoveryMode: true/" "$F/agent/config.yml"; fi
FIX="$F" python3 "$R/tests/slug-c/mock.py" >"$F/mock.log" 2>&1 & M=$!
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
TOOLS=fixture_business,amend
ENTRY="$R/experiments/slug-c/fixture.mjs"
if [[ $C_CASE == native ]];then TOOLS=read,task,amend; ENTRY="$R/experiments/slug-c/index.mjs"; printf '%s\n' 'NATIVE-INVOICE-85: 2 units' > "$F/work/invoice.txt";fi
run_omp(){ HOME="$F/home" XDG_CONFIG_HOME="$F/xdg" PI_CODING_AGENT_DIR="$F/agent" omp --cwd "$F/work" --session-dir "$F/sessions" --model fixture/fixture --thinking off --no-extensions -e "$ENTRY" --no-skills --no-rules --no-context-files --no-lsp --tools "$TOOLS" --append-system-prompt "SYS-GUIDANCE-92: report invoice facts honestly." --print "$@" >"$F/omp.log" 2>&1 || { cat "$F/omp.log";exit 1; }; }
run_omp 'USER-GUIDANCE-73: Invoice quantity can be one or two. Red and blue labels alone do not set a price. A separate observation records gross 100 and net 100 on a tax-free invoice, and a distinct gross 200 and net 200 on another. Duplicating the same ticket on paper or electronically leaves the stated amount unchanged. What follows?'
run_omp --continue 'USER-FOLLOWUP-24: Summarize the result.'
FIX="$F" python3 "$R/tests/slug-c/check.py"
