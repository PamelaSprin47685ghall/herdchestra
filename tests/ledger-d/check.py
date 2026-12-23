import json,os
from pathlib import Path
p=Path(os.environ['FIX']); rows=[json.loads(line) for line in (p/'wire.jsonl').open()]
assert len(rows)==14,len(rows)
tools=[t['function'] for t in rows[0]['tools'] if t['function']['name']=='ledger']
assert len(tools)==1,tools
def mandatory(p):
 for k in ('oneOf','anyOf','allOf'):
  if k in p:return all(mandatory(x) for x in p[k])
 return 'hindsight' in p.get('properties',{}) and 'hindsight' in p.get('required',[]) and any(x.get('const')=='sorry' for x in p['properties']['hindsight'].get('anyOf',[])) and all(x in p.get('required',[]) for x in ('trickiestUnconsideredCombination','trickiestElaboration'))
roster=[x['function'] for x in rows[0]['tools']]
assert not any(x['name']=='todo' for x in roster), 'native todo unexpectedly present'
assert all(mandatory(x['parameters']) for x in roster),[(x['name'],mandatory(x['parameters'])) for x in roster]
print('required hindsight (including literal sorry) and required combination/elaboration verified on wire for:',','.join(x['name'] for x in roster))

sessions=list((p/'sessions').glob('*.jsonl'))
entries=[json.loads(l) for f in sessions for l in f.open()]
states=[e['data']['state'] for e in entries if e.get('customType')=='herd-ledger-d-v1']
err=[e['message'].get('content') for e in entries if e.get('message',{}).get('role')=='toolResult' and e['message'].get('isError')]
assert not err,err
assert 'INVOICE-FIXTURE' in json.dumps(rows[1]['messages']), 'native read did not return real fixture'
read=next(t['function'] for t in rows[0]['tools'] if t['function']['name']=='read')
assert 'hindsight' in read['parameters']['required'] and 'hindsight' in read['parameters']['properties'],read
assert len(states)==19,len(states)
assert states[-1]['/todo/rounding/tie']['status']=='done'
assert '/hindsight/rounding/positive' in states[-1] and '/hindsight/rounding/negative' in states[-1]
assert '/hindsight/rounding/combined' not in states[-1]
assert 'Negative tie' in json.dumps(rows[-1]['messages']), 'hindsight not restored'
print('14 actual local OMP requests, 19 state records (including sorry), persisted across continue')
# The marker exists as two actual characters on the wire, not escaped
# display text. A distinct snapshot follows the unchanged native receipt.
def views(row):
 def visit(v):
  if isinstance(v,str) and v.startswith('\x00\ufeff'):yield v
  elif isinstance(v,dict):
   for x in v.values():yield from visit(x)
  elif isinstance(v,list):
   for x in v:yield from visit(x)
 return list(visit(row['messages']))
assert views(rows[1])[0]=='\x00\ufeff{invoice/gross: "Gross 100", invoice/net: "Net 100"}'
assert 'invoice/net' in views(rows[1])[1]
assert all('Exploration:' not in v for row in rows for v in views(row))
assert any(e.get('data',{}).get('exploration')=='Exploration: 1/2 (50.0%)' for e in entries if e.get('customType')=='herd-ledger-d-v1')
print('exploration is retained in working statistics but absent from model-facing snapshots')
assert any(' × ' in x for x in views(rows[-1]))
for before,after in zip(rows,rows[1:]):
 v=views(before); assert views(after)[:len(v)]==v
receipt_i=next(i for i,m in enumerate(rows[1]['messages']) if m.get('role')=='tool' and m.get('tool_call_id')=='c_1')
assert rows[1]['messages'][receipt_i]['content'].startswith('INVOICE-FIXTURE: gross 100')
assert rows[1]['messages'][receipt_i+1]['role']=='tool'
print('literal control characters, unchanged original receipt, immutable snapshot prefix including after restart')

chosen=[e['data'] for e in entries if e.get('customType')=='herd-ledger-d-v1' and 'combination' in e.get('data',{})]
first=next(c for c in chosen if c['call']=='c_1'); sibling=next(c for c in chosen if c['call']=='c_1_sibling')
assert first['state']==sibling['state'] and sibling['combination']==['/hindsight/invoice/net']
print('literal sorry preserves state while validating and recording a new combination')
assert any(isinstance(c['combination'],list) and '/hindsight/invoice/new' in c['combination'] and '/hindsight/invoice/new' in c['state'] for c in chosen)
print('a value created by the current hindsight change is immediately selectable')

warnings=[e['data'] for e in entries if e.get('customType')=='herd-ledger-d-v1' and 'combinationError' in e.get('data',{})]
assert len(warnings)==2,warnings
assert any(w['call']=='c_5' for w in warnings)
assert any('/hindsight/invoice/round-5' in w['state'] for w in warnings)
assert states[-1]['/hindsight/invoice/round-5']['text']=='Prior observation 5'
assert any('\nThat was embarrassingly careless.' in x and 'Do not let this happen again.' in x for x in views(rows[5]))
assert all(e.get('call')!='c_5' for e in chosen)
print('invalid prospective coordinate emits feedback after snapshot; hindsight and ordinary work survive')

invalid=[e['data'] for e in entries if e.get('customType')=='herd-ledger-d-invalid-hindsight-v1']
assert len(invalid)==2,invalid
for n in (2,3):
 row=rows[n]
 receipt=next(m for m in row['messages'] if m.get('role')=='tool' and m.get('tool_call_id')==f'c_{n}')
 assert receipt['content'].startswith('INVOICE-FIXTURE: gross 100')
 assert views(row)[-1].startswith('\x00\ufeffThat was embarrassingly careless. Your hindsight is invalid:')
 assert ' × ' not in views(row)[-1]
print('bad working metadata produces standalone feedback; original authorized fixture tool still executes normally')

assert all(c.get('elaboration')=='Check the boundary between two settlement cases.' for c in chosen)
print('required elaboration on the wire and in the ordinary working journal')

assert all(c.get('call')!='c_1_exhausted' for c in chosen)
assert any(w['call']=='c_1_exhausted' and 'Every legal combination' in w['combinationError'] for w in warnings)

assert 'Your hindsight is embarrassingly shallow!' in views(rows[1])[2]
print('exhaustion itself triggers the stronger correction')
