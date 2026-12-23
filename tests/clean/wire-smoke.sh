#!/bin/bash
set -euo pipefail
umask 077
R=$(cd "$(dirname "$0")/../.." && pwd)
F=$(mktemp -d "${TMPDIR:-/tmp}/clean-break-wire.XXXXXXXX")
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
FIX="$F" python3 "$R/tests/clean/fixtures/mock.py" >"$F/mock.log" 2>&1 & M=$!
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
HOME="$F/home" XDG_CONFIG_HOME="$F/xdg" PI_CODING_AGENT_DIR="$F/agent" omp --cwd "$F/work" --session-dir "$F/sessions" --model fixture/fixture --thinking off --no-extensions -e "$R/src/host/main.mjs" -e "$R/tests/clean/fixtures/fixture.mjs" --no-skills --no-rules --no-context-files --no-lsp --tools fixture_echo,reframe,herdReview --print 'Run ordinary synthetic fixture only' >"$F/omp.log" 2>&1 || { cat "$F/omp.log";exit 1; }
FIX="$F" python3 - <<'PY'
import json,pathlib,os
r=pathlib.Path(os.environ['FIX']);w=[json.loads(l) for l in (r/'wire.jsonl').read_text().splitlines()];assert len(w)==9,len(w)
for q in w:
 f=next(t['function'] for t in q['tools'] if t.get('function',{}).get('name')=='fixture_echo');assert 'herdBet' in f['parameters']['properties'] and 'herdBet' in f['parameters']['required']; b=f['parameters']['properties']['herdBet']; assert set(b['required'])=={'k','assertH0'} and 'p' not in b['properties'] and 'ifRejected' not in b['properties']; k=b['properties']['k']; assert (k['type'],k['minimum'],k['maximum'])==('integer',0,9)
assert all('ifRejected' not in json.dumps(q['tools']) for q in w)
assert '2.74 bits' in str(w[1]['messages']) and 'unexpected rejection' in str(w[1]['messages'])
assert 'You are in a REFRAME SCOPE. Pending: B1.' in str(w[1]['messages'])
assert 'the quoted observation is absent' in str(w[3]['messages'])
assert 'A3' in str(w[5]['messages']) and 'Transfer A3: supported' in str(w[6]['messages'])
assert 'You are in a REFRAME SCOPE. Pending: B5.' in str(w[7]['messages'])
assert 'B5 closed (instrument)' in str(w[8]['messages'])
rows=[json.loads(l) for p in (r/'sessions').glob('*.jsonl') for l in p.read_text().splitlines()]
transitions=[x['data'] for x in rows if x.get('customType')=='herd-clean-break-transition-v1']
notes=[x for x in rows if x.get('message',{}).get('customType')=='herd-clean-break-coach-v1']
assert len(notes)==3,len(notes)
partial=next(d['state'] for d in transitions if (d['state'].get('review') or {}).get('support',{}).get('B2')=='B1')
assert not partial['axes'] and not partial['predictionVerdicts'] and partial['valid']==2
state=transitions[-1]['state'];assert 'status' not in state['axes'][0]; axis=state['axes'][0]['id']; judgment=state['predictionVerdicts'][-1]
assert axis in state['activeIds'] and judgment['axisId']==axis and judgment['status']=='supported'
assert (judgment['commitment']['k'],judgment['commitment']['p'])==(6,.65)
assert state['axes'][0]['originBadId']=='B1' and state['axes'][0]['badId']=='B2'
assert judgment['commitment']['axisId']==axis and judgment['expectedPhi']==judgment['actualPhi']
assert state['valid']==4 and state['review'] is None and not state['investigations']
assert [(r['selected'],r['result']) for r in state['reviewHistory']]==[('B1','reframed'),('B5','closed-local')]
assert state['reviewHistory'][0]['evidence']==['B2'] and state['reviewHistory'][1]['finding']['kind']=='instrument'
assert all(w[i+1]['messages'][:len(w[i]['messages'])]==w[i]['messages'] for i in range(len(w)-1))
print('PASS: 9 synthetic OMP requests; explicit scope; untagged action and false citation held; linked observation; one-call axes and local exit; independent transfer; unchanged prefixes.')

PY
