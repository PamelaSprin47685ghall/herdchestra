import json,os
from pathlib import Path
rows=[json.loads(line) for line in (Path(os.environ['FIX'])/'wire.jsonl').read_text().splitlines()]
tool={x['function']['name']:x['function'] for x in rows[0]['tools']}
for name in ['read','todo','task','wait']:
 p=tool[name]['parameters']
 assert all(k in p['required'] for k in ['hindsight','trickiestUnconsideredCombination','trickiestElaboration']), (name,p['required'])
 assert 'blogHindsight' not in p['properties']
assert len(rows)==5,len(rows)
for row in rows:
 tails=json.dumps([m.get('content') for m in row['messages'] if m.get('role')=='user'],ensure_ascii=False)
 for old in ['# System Requirement: 强制以简体中文','Object.keys(tool), ...state','of 4 suggested slots idle','Earlier Herdchestra receipts describe completed work']:
  assert old not in tails,old
def output(row):return json.dumps([m.get('content') for m in row['messages'] if m.get('role')!='assistant'],ensure_ascii=False)
assert 'T1' in output(rows[1]) and '/todo/' in output(rows[1]) and 'Todo budget targets:' not in output(rows[1]),'single-plan view'
assert 'INVOICE-FIXTURE: gross 100' in output(rows[2]),'original read receipt'
assert all(output(row).count('When no work scope is active, consider entering one before starting work.')==1 for row in rows),'one persistent advisory before first scope; no repeats after resume'
assert all('Avoid work outside the current scope.' not in output(row) for row in rows),'obsolete scope hint'
assert 'invoice/gross' in output(rows[2]),'PUT working view'
assert 'invoice/net' in output(rows[3]),'REPLACE working view'
assert 'invoice/net' in output(rows[4]),'resumed working view'
print('5 real OMP requests, local fake model; live todo/read/task/wait descriptors, single plan, invoice receipt, PUT/REPLACE and resumed view OK.')
