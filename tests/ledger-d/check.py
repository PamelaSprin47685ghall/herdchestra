import json,os
from pathlib import Path
p=Path(os.environ['FIX']); rows=[json.loads(line) for line in (p/'wire.jsonl').open()]
assert len(rows)==14,len(rows)
tools=[t['function'] for t in rows[0]['tools'] if t['function']['name']=='ledger']
assert len(tools)==1,tools
def mandatory(p):
 for k in ('oneOf','anyOf','allOf'):
  if k in p:return all(mandatory(x) for x in p[k])
 return 'hindsight' in p.get('required',[])
roster=[x['function'] for x in rows[0]['tools']]
assert not any(x['name']=='todo' for x in roster), 'native todo unexpectedly present'
assert all(mandatory(x['parameters']) for x in roster),[(x['name'],mandatory(x['parameters'])) for x in roster]
print('required hindsight verified on wire for:',','.join(x['name'] for x in roster))

sessions=list((p/'sessions').glob('*.jsonl'))
entries=[json.loads(l) for f in sessions for l in f.open()]
states=[e['data']['state'] for e in entries if e.get('customType')=='herd-ledger-d-v1']
err=[e['message'].get('content') for e in entries if e.get('message',{}).get('role')=='toolResult' and e['message'].get('isError')]
assert len(err)==2,err
assert 'INVOICE-FIXTURE' in json.dumps(rows[1]['messages']), 'native read did not return real fixture'
read=next(t['function'] for t in rows[0]['tools'] if t['function']['name']=='read')
assert 'hindsight' in read['parameters']['required'],read
assert len(states)==17,len(states)
assert states[-1]['/todo/rounding/tie']['status']=='done'
assert '/hindsight/rounding/positive' in states[-1] and '/hindsight/rounding/negative' in states[-1]
assert '/hindsight/rounding/combined' not in states[-1]
assert 'Negative tie' in json.dumps(rows[-1]['messages']), 'hindsight not restored'
print('14 actual local OMP requests, 17 state mutations (including required hindsight), persisted across continue')
