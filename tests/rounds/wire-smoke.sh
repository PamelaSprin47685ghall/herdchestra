#!/bin/bash
set -euo pipefail
umask 077
R=$(cd "$(dirname "$0")/../.." && pwd)
F=$(mktemp -d "${TMPDIR:-/tmp}/round-ab-wire.XXXXXXXX")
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
FIX="$F" python3 "$R/tests/rounds/mock.py" >"$F/mock.log" 2>&1 & M=$!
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
TOOLS=fixture_business; if [[ ${HERD_ROUND_ARM:-A} == A ]]; then TOOLS=$TOOLS,amend,axis; fi
EXT="$R/tests/rounds/fixture.mjs"; TOOLFLAGS=(--tools "$TOOLS"); if [[ -n ${ROUND_SHELL:-} ]]; then TOOLFLAGS=(); EXT="$R/src/rounds/entry.mjs"; fi
run_omp(){ ROUND_TEST_COUNTER="$F/work/actual-calls" HOME="$F/home" XDG_CONFIG_HOME="$F/xdg" PI_CODING_AGENT_DIR="$F/agent" omp --cwd "$F/work" --session-dir "$F/sessions" --model fixture/fixture --thinking off --no-extensions -e "$EXT" --no-skills --no-rules --no-context-files --no-lsp "${TOOLFLAGS[@]}" --print "$@" >"$F/omp.log" 2>&1 || { cat "$F/omp.log";exit 1; }
}
run_omp 'Run ordinary synthetic fixture only'
if [[ ${ROUND_SHELL:-} == followup ]]; then run_omp --continue 'Separate second user request.'; fi
FIX="$F" python3 - <<'PY2'
import json,pathlib,os
r=pathlib.Path(os.environ['FIX']);arm=os.getenv('HERD_ROUND_ARM','A')
w=[json.loads(l) for l in (r/'wire.jsonl').read_text().splitlines()]
native=os.getenv('ROUND_SHELL')
invalid=bool(os.getenv('ROUND_NATIVE_INVALID'));assert len(w)==(8 if native=='followup' else 7 if invalid else 6),len(w)
data='bash' if native else 'fixture_business'
for q in w:
 roster={t['function']['name']:t['function'] for t in q['tools']};schema=roster[data]['parameters']
 assert ('amend' in roster)==('axis' in roster)==(arm=='A')
 assert all((k in schema.get('required',[]))==(arm=='B') for k in ('amend','axis'))
 if native and arm=='B':
  for n in ('task','wait','todo'):
   if n in roster: assert {'amend','axis'}<=set(roster[n]['parameters'].get('required',[])),(n,roster[n]['parameters'])
 if arm=='A':
  assert 'axis' not in roster['amend']['parameters']['properties'] and 'final' not in roster['axis']['parameters']['properties']
 else:
  assert all(schema['properties'][k]['anyOf'][0]=={'type':'string','enum':['metoo']} for k in ('amend','axis'))
 assert str(q['messages']).count('Capture the interesting distinction now')==1
 assert 'You are in an AXIS SCOPE' not in str(q['messages'])
assert 'Work batch not run' in str(w[2]['messages']) and 'Work batch not run' in str(w[3]['messages'])
assert 'X1 (provisional): Only quantity is known.' in str(w[4]['messages'])
if not native: assert 'BUSINESS-ORIGINAL' in str(w[1]['messages']) and 'BUSINESS-ORIGINAL' not in str(w[4]['messages'])
rows=[json.loads(l) for f in (r/'sessions').glob('*.jsonl') for l in f.read_text().splitlines()]
s=[x['data'] for x in rows if x.get('customType')=='herd-cognitive-round-v2'][-1]
assert s['events'][0]['kind']=='first-work'
assert [x['kind'] for x in s['events'][1:3]]==['work-blocked','work-blocked'],s['events']
assert all(x['compliant'] is False for x in s['events'][1:3])
assert s['events'][3]['compliant'] is True and s['events'][3]['applied']==['amend','axis']
assert s['events'][4]['kind']==('recorded' if arm=='A' else 'work-recorded')
if native=='followup':assert s['events'][6]['kind']=='work-blocked',s['events']
assert s['events'][-1]['kind']=='delivered' and 'phase' not in s and 'scope' not in s
assert len(s['revisions'])==1 and s['revisions'][0]['text']=='A quantity is not a price.'
assert s['axes']['X1']['text']=='Price remains unmeasured.' and [e['kind'] for e in s['axisEvents']]==['recorded','revised']+(['confirmed'] if invalid else [])
rs=[x['message'] for x in rows if x.get('type')=='message' and x['message'].get('role')=='toolResult' and x['message'].get('toolName')==data]
expected=['ticket','inventory','total','reread']+(['reread'] if arm=='B' else [])
assert (r/'work'/'actual-calls').read_text().splitlines()==expected, (r/'work'/'actual-calls').read_text()
assert sum(not x.get('isError') for x in rs)==len(expected)
assert sum(bool(x.get('isError')) for x in rs)==3+(1 if native=='followup' or invalid else 0)
if invalid:
 assert rs[-1].get('isError') and 'Work batch not run' not in str(rs[-1]['content']),rs[-1]['content']

if not native:assert 'BUSINESS-ORIGINAL' in str(rs[0])
print(arm, 'PASS:',len(w),'local requests;',len(expected),'executed native actions; last of each, both together, revision, missing choice, terminal delivery verified.')
PY2
