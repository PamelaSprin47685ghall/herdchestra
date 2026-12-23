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
TOOLS=fixture_business,axis
if [ "${HERD_ROUND_ARM:-A}" = A ]; then TOOLS="$TOOLS,amend"; fi
EXT="$R/tests/rounds/fixture.mjs"; TOOLFLAGS=(--tools "$TOOLS"); if [[ -n ${ROUND_SHELL:-} ]]; then TOOLFLAGS=(); [[ $ROUND_SHELL != native && $ROUND_SHELL != followup ]] || EXT="$R/src/host/main.mjs"; fi
run_omp(){ HOME="$F/home" XDG_CONFIG_HOME="$F/xdg" PI_CODING_AGENT_DIR="$F/agent" omp --cwd "$F/work" --session-dir "$F/sessions" --model fixture/fixture --thinking off --no-extensions -e "$EXT" --no-skills --no-rules --no-context-files --no-lsp "${TOOLFLAGS[@]}" --print "$@" >"$F/omp.log" 2>&1 || { cat "$F/omp.log";exit 1; }
}
run_omp 'Run ordinary synthetic fixture only'
if [[ ${ROUND_SHELL:-} == followup ]]; then run_omp --continue 'Separate second user request.'; fi
FIX="$F" python3 - <<'PY2'
import json,pathlib,os
r=pathlib.Path(os.environ['FIX']);arm=os.getenv('HERD_ROUND_ARM','A')
w=[json.loads(l) for l in (r/'wire.jsonl').read_text().splitlines()]
if os.getenv('ROUND_SHELL'):
 rows=[json.loads(l) for f in (r/'sessions').glob('*.jsonl') for l in f.read_text().splitlines()]
 s=[x['data'] for x in rows if x.get('customType')=='herd-cognitive-round-v1'][-1]
 print('shell trace', [(x.get('round'),x['kind']) for x in s['events']])
 # No new copy of the full protocol at the tail: exactly one stable occurrence
 # in each complete serialized history. Unamended histories grow by append only.
 prefix=lambda q: [(i,m) for i,m in enumerate(q['messages']) if 'Discard the scaffolding' in str(m.get('content'))]
 assert len(prefix(w[0]))==1 and all(prefix(q)==prefix(w[0]) for q in w)
 assert all(b['messages'][:len(a['messages'])]==a['messages'] for a,b in zip(w,w[1:])), 'earlier wire prefix changed'
 if os.environ['ROUND_SHELL'] in ('native','followup'):
  roster={t['function']['name']:t['function'] for t in w[0]['tools']}
  assert set(roster['axis']['parameters']['properties'])>={'text','basis','ref','final'} and 'In AXIS SCOPE' in roster['axis']['description']
  assert ('amend' in roster)==(arm=='A')
  if arm=='A':assert set(roster['amend']['parameters']['properties'])>={'text','axis'}
  else:assert 'amend' in roster['bash']['parameters']['required']
  expected=['no-amend','scope-exit','delivered']
  if os.environ['ROUND_SHELL']=='followup':
   assert 'Separate second user request.' in str(w[3]['messages'][-1]) and 'Answer the user' not in str(w[3]['messages'][-1])
   expected=expected*2
  assert [x['kind'] for x in s['events']]==expected and len(w)==len(expected)
  assert 'Answer the user' in str(w[2]['messages'][-1]) and 'Find the useful distinction' not in str(w[2]['messages'][-1])
  print('Default wire schema and natural handoff PASS',arm,len(w));raise SystemExit

 mode=os.environ['ROUND_SHELL'];expected={'amend':7,'batch':7,'amend-only':6,'more-work':8,'mixed':6}.get(mode,5)
 assert len(w)==expected,len(w)
 assert [e['kind'] for e in s['events']][:4]==['no-amend','scope-continues','scope-continues','scope-exit']
 assert s['phase']=='work' and s['events'][-1]['kind']=='delivered'
 assert 'You are in an AXIS SCOPE.' in str(w[1]['messages'][-1])
 assert w[2]['messages'][-1]['role']==w[3]['messages'][-1]['role']=='tool', 'scope activity re-injected identical steering'
 def instruction(i):return str(w[i]['messages'][-1]['content'])
 def quiet(i):return ('answer the user' in instruction(i).lower() and 'Find the useful distinction' not in instruction(i) and 'Discard the scaffolding' not in instruction(i))
 assert quiet(4),'work guidance leaked into delivery: '+instruction(4)
 if mode in ('amend-only','more-work','mixed'):
  assert quiet(5),'amend generated recursive steering: '+instruction(5)
  assert len(s['beats'])==({'amend-only':1,'more-work':2,'mixed':2}[mode]),s['beats']
  assert s['revisions'][0]['target']=='R1'
  if mode=='more-work':assert 'You are in an AXIS SCOPE.' in instruction(6) and quiet(7)
 if os.getenv('ROUND_SHELL')=='batch':assert s['revisions'][-1]['text']=='Last correction in the response',s['revisions']
 assert len(s['revisions'])==(0 if mode=='1' else 1)
 results=[x['message'] for x in rows if x.get('type')=='message' and x['message'].get('role')=='toolResult']
 assert all(x['toolName']=='bash' for x in results) and any('Distinction received' in str(x['content']) for x in results)
 print('Shell routing PASS',arm,len(w));raise SystemExit
assert len(w)==5,len(w)
for q in w:
 tools={t['function']['name']:t['function'] for t in q['tools']}; p=tools['fixture_business']['parameters']
 assert ('amend' in tools)==(arm=='A') and ('amend' in p.get('required',[]))==(arm=='B') and 'axis' in tools and 'herdBet' not in str(p)
wire=lambda i: json.dumps(w[i]['messages'])
assert 'You are in an AXIS SCOPE.' in wire(1)
assert 'BUSINESS-ORIGINAL' in wire(2)
assert 'BUSINESS-ORIGINAL' not in wire(3) and 'AMENDED-HOST: quantity seven' in wire(3), 'certified original not projected'
rows=[json.loads(l) for f in (r/'sessions').glob('*.jsonl') for l in f.read_text().splitlines()]
states=[x['data'] for x in rows if x.get('customType')=='herd-cognitive-round-v1']
assert states,'no persisted rounds'
s=states[-1];assert len(s['beats'])==2 and len(s['revisions'])==1 and s['revisions'][0]['text'].startswith('AMENDED-HOST'),s['events']
assert len(s['axes'])==1 and len(s['axisEvents'])==2 and not s['axisEvents'][-1]['fresh']
assert s['phase']=='work' and s['events'][-1]['kind']=='delivered',s['events']
messages=[x['message'] for x in rows if x.get('type')=='message']
results=[m for m in messages if m.get('role')=='toolResult' and m.get('toolName')=='fixture_business']
assert len(results)==4 and all(not x.get('isError') for x in results)
assert results[0]['content'][0]['text'].startswith('BUSINESS-ORIGINAL')
print(arm,'PASS: 5 loopback mock requests, 4 actual native calls exactly once, immutable raw record, one last correction, scope confirmed and terminal delivery')
PY2
