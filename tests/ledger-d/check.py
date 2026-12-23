import json,os,re
from pathlib import Path
p=Path(os.environ['FIX']);rows=[json.loads(line) for line in (p/'wire.jsonl').open()]
mode=re.search(r"hindsightMode = '([^']+)'",(Path(__file__).parents[2]/'experiments/ledger-d/core.mjs').read_text()).group(1)
assert len(rows)==12,len(rows)
expected={'PUT'} if mode=='append' else {'REPLACE'} if mode=='replace' else {'PUT','REPLACE'}
def check(s):
 for k in ('oneOf','anyOf','allOf'):
  if k in s:return all(check(x) for x in s[k])
 required=s.get('required',[]);assert all(x in required for x in ('hindsight','trickiestUnconsideredCombination','trickiestElaboration')),s
 properties=s['properties']; h=properties['hindsight']['anyOf']
 assert any(x.get('const')=='sorry' for x in h)
 assert {x['properties']['op']['const'] for x in h if x.get('type')=='object'}==expected,h
 assert properties['trickiestUnconsideredCombination']['type']=='array'
 assert 'Mill’s method of difference' in properties['trickiestElaboration']['description']
 for branch in h:
  op=branch.get('properties',{}).get('op',{}).get('const')
  if op=='PUT':assert set(branch['required'])=={'op','path'}
  if op=='REPLACE':assert set(branch['required'])=={'op','axes'} and branch['properties']['axes']['type']=='object'
 return True
roster=[x['function'] for x in rows[0]['tools']]
assert all(x['parameters'].get('type')=='object' and not any(k in x['parameters'] for k in ('oneOf','anyOf','allOf')) for x in roster), [(x['name'],x['parameters'].get('type'),list(x['parameters'])) for x in roster]
assert all(check(x['parameters']) for x in roster)
assert not any(x['name']=='todo' for x in roster)
ld=next(x for x in roster if x['name']=='ledger')['description']
assert 'Ashby’s Law' in ld and 'Klein' not in ld and 'squeeze theorem' not in ld
entries=[json.loads(l) for f in (p/'sessions').glob('*.jsonl') for l in f.open()]
records=[e['data'] for e in entries if e.get('customType')=='herd-ledger-d-v1']
bycall={r['call']:r for r in records if 'call' in r}
assert bycall['c_1']['state']['/hindsight/invoice/gross']=={'text':'gross'}
assert bycall['c_2']['state']['/hindsight/invoice/net']=={'text':'net'}
assert bycall['c_3']['state']==bycall['c_2']['state']
bad=[e['data'] for e in entries if e.get('customType')=='herd-ledger-d-invalid-hindsight-v1']
assert len(bad)==1 and bad[0]['call']=='c_4',bad
assert records[-1]['state']['/todo/rounding/tie']['status']=='done'
if mode=='append':
 assert '/hindsight/invoice/tax' in records[-1]['state']
 assert '/hindsight/invoice/gross' in records[-1]['state']
else:
 assert '/hindsight/new/a' in records[-1]['state']
 assert '/hindsight/invoice/gross' not in records[-1]['state']
assert records[-1]['state']==bycall['c_8']['state']
assert any(r.get('exploration','').startswith('Exploration:') for r in records)
assert 'INVOICE-FIXTURE: gross 100' in json.dumps(rows[4]['messages'])
def views(row):
 def visit(v):
  if isinstance(v,str) and v.startswith('\x00\ufeff'):yield v
  elif isinstance(v,dict):
   for x in v.values():yield from visit(x)
  elif isinstance(v,list):
   for x in v:yield from visit(x)
 return list(visit(row['messages']))
v0=views(rows[1]);assert v0
for before,after in zip(rows,rows[1:]):
 v=views(before);assert views(after)[:len(v)]==v
assert all('Exploration:' not in v for row in rows for v in views(row))
print('12 actual local OMP requests, exact metadata schemas, unchanged native receipt, persisted ordinary note geometry and independent todo, immutable snapshots, no visible exploration number')
