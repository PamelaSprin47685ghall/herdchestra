import os,json
from pathlib import Path
r=Path(os.environ['FIX']);case=os.environ['C_CASE'];w=list(map(json.loads,(r/'wire.jsonl').read_text().splitlines()));assert len(w)==(4 if case=='native' else 9 if case=='structure' else 7)
raw=[json.loads(l) for f in (r/'sessions').glob('*.jsonl') for l in f.read_text().splitlines()]
journ=[e['data']['state'] for e in raw if e.get('customType')=='herd-slug-c-journal-v2'];assert journ, r
if case=='structure':
 s=journ[-1]
 for q in w:
  t={v['function']['name']:v['function'] for v in q['tools']};sch=t['fixture_business']['parameters']['properties']['axisHindsight']
  assert {v['properties']['op']['enum'][0] for v in sch['anyOf']}=={'expand','revise','contract','quotient','split'}
 assert [e['h']['op'] for e in s['events']]==['expand','expand','quotient','split','revise','contract'],s['events']
 assert s['axes']['gross']['successors']==s['axes']['net']['successors']==['zero-tax'] and s['axes']['zero-tax']['origins']==['gross','net']
 assert s['axes']['zero-tax']['successors']==['gross-tax','net-tax'] and s['axes']['gross-tax']['origins']==s['axes']['net-tax']['origins']==['zero-tax']
 assert s['axes']['gross-tax']['activity']=='active' and s['axes']['net-tax']['activity']=='contracted' and s['axes']['zero-tax']['activity']=='retired'
 assert s['anchors']['gross']['turn']==0 and s['anchors']['zero-tax']['turn']==2
 assert all(s['anchors'][k]['turn']==4 for k in ('split-tax','gross-tax','net-tax'))
 assert len(s['folds'])==1 and s['folds'][0]['from']==s['folds'][0]['through']==4
 assert 'Invoice receipt TAX_D' in str(w[5]['messages']) and all('Invoice receipt TAX_D' not in str(q['messages']) and 'Revised working record from gross-tax: SPLIT-NOTE' in str(q['messages']) and 'Invoice receipt SIBLING3' in str(q['messages']) for q in w[6:])
 assert [e['data']['item'] for e in raw if e.get('customType')=='slug-c-issued-invoice-v1']==['ZERO_A','ZERO_B','TAX_C','TAX_D','SIBLING3','LATER4']
 print('structure PASS: actual OMP, 9 wire requests incl. restart; invalid evidence, duplicate child and repeated split no effects; merge/split/lineage, child-anchored amend and siblings verified.');quit()
if case=='native':
 for q in w:
  tools={t['function']['name']:t['function'] for t in q['tools']};assert {'read','task','amend'}<=set(tools)
  for n in ('read','task'):assert 'axisHindsight' in tools[n]['parameters']['required']
  assert set(tools['amend']['parameters']['required'])=={'slug','text'}
 assert not journ[-1]['folds'] and 'NATIVE-INVOICE-85' in str(w[-1]['messages']) and 'No replacement: interval is mixed' in str(w[-1]['messages'])
 print('native PASS: installed OMP ordinary read/task carry C schema; real unmarked read kept after amend and process restart.');quit()
s=journ[-1];issued=[e['data']['item'] for e in raw if e.get('customType')=='slug-c-issued-invoice-v1']
assert issued==['KEPT0','TARGET1','TARGET2','SIBLING3','LATER4'],(issued,s)
assert s['anchors']['first']['turn']==1 and s['anchors']['current']['turn']==3
assert len(s['folds'])==(case in ('fold','unverified','lost-proof')),s['folds']
if case in ('fold','unverified'):assert (s['folds'][0]['from'],s['folds'][0]['through'],s['folds'][0]['slug'])==(1,2,'first')
for q in w:
 roster={v['function']['name']:v['function'] for v in q['tools']};assert {'amend','fixture_business'}<=set(roster) and 'axis' not in roster
 p=roster['fixture_business']['parameters'];assert 'axisHindsight' in p['required'] and 'amend' not in p['properties']
 assert set(roster['amend']['parameters']['required'])=={'slug','text'}
 assert 'USER-GUIDANCE-73' in str(q['messages']) and 'SYS-GUIDANCE-92' in str(q['messages'])
def chk(n,keep_early):
 q=json.dumps(w[n-1])
 for k in ('TARGET1','TARGET2'):
  for m in ['Invoice prose '+k,'Invoice receipt '+k,'\\"item\\":\\"'+k+'\\"']:
   if m.startswith('\\"'):present=any(v.get('function',{}).get('name')=='fixture_business' and json.loads(v['function']['arguments']).get('item')==k for message in w[n-1]['messages'] for v in message.get('tool_calls',[]))
   else:present=m in q
   assert present==keep_early,(n,m,present,q[:80])
 assert 'Invoice receipt KEPT0' in q
chk(4,True)
for n in (5,6,7):
 chk(n,case not in ('fold','unverified'));mm=w[n-1]['messages']
 notes=[(j,m) for j,m in enumerate(mm) if 'Revised working record from first: CORRECTION-C-45' in str(m.get('content',''))];assert len(notes)==(case in ('fold','unverified'))
 if notes:
  j,m=notes[0];assert m['role']=='assistant' and 'Invoice receipt KEPT0' in str(mm[:j]) and 'Invoice prose SIBLING3' in str(mm[j+1:])
 assert 'Invoice receipt SIBLING3' in str(mm) and 'SHOULD NOT APPLY' in str(mm)
assert 'USER-FOLLOWUP-24' in str(w[-1])
if case=='mixed':assert 'INVOICE-MISSING' in str(w[-1]) and 'No replacement: interval is mixed' in str(w[-1])
assert 'No completed anchor' in str(w[-1])
assert all(z in json.dumps(raw) for z in ('Invoice receipt TARGET1','Invoice receipt TARGET2','Invoice prose TARGET1','Invoice prose TARGET2'))
if case in ('fold','unverified','lost-proof'):
 snapshots=[s0['folds'][0]['delivery'] for s0 in journ if s0['folds']]
 assert snapshots[0]['state']=='pending' and snapshots[0]['confirmedRequests']==0,snapshots
 assert 'Pending, not applied yet' in str(w[4]['messages'])
 if case=='fold':
  import hashlib
  h=hashlib.sha256(json.dumps(w[-1]['messages'],sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
  assert snapshots[-1]=={'state':'verified','confirmedRequests':3,'lastDigest':h},snapshots
 elif case=='unverified':assert snapshots[-1]['state']=='unverified' and not any(x['confirmedRequests'] for x in snapshots),snapshots
 else:assert snapshots[-1]['state']=='not-applied' and not any(x['confirmedRequests'] for x in snapshots),snapshots
 expected={'fold':'verified in the request actually received','unverified':'unverified: the receiving side','lost-proof':'not applied: the receiver still got'}[case]
 assert expected in str(w[-1]['messages']),w[-1]['messages'][-2:]
 assert [a['state'] for a in s['turns'][3]['amendments']]==['superseded','selected','not-applied']
print(case,'PASS: 7 OMP provider requests; range incl. slug and excl. sibling reply, durable audit and restore, 5 actual invoice reads.')
