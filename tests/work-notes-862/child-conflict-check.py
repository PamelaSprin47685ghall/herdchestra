# Check only this generated invoice fixture's public business notes and receipts.
import json,os
from pathlib import Path
root=Path(os.environ['FIX']);notes={};receipts={}
for f in root.joinpath('sessions').rglob('*.jsonl'):
 for line in f.open():
  row=json.loads(line);msg=row.get('message',{})
  if row.get('customType')=='herdchestra.work-notes.v1':
   d=row['data'];notes[d['call']]=d
  if msg.get('role')=='toolResult':receipts[msg.get('toolCallId')]=msg
G='/hindsight/invoice/gross';N='/hindsight/invoice/net'
assert json.loads((root/'overlap.json').read_text())['waitSucceeded'], 'parent request did not overlap native child commit'
child=notes['child_0'];stale=[notes[k] for k in ('main_4','main_4b')];fresh=notes['followup_0']
assert child['mutationOutcome']=='replace' and N in child['state'] and G not in child['state']
assert len({d['baseRevision'] for d in stale})==1
for d in stale:
 assert d['baseRevision']<child['revision']<d['revision'] and d['mutationOutcome']=='superseded',d
 assert G not in d['state'] and 'combination' not in d and 'Invalid combination' in d['error']
 assert d['call'] in receipts
assert fresh['baseRevision']>=child['revision'] and fresh['mutationOutcome']=='put' and G in fresh['state'] and N in fresh['state'],fresh
assert 'INVOICE-FIXTURE: gross 100' in json.dumps(receipts['followup_0'])
print('Native OMP concurrent invoice: child REPLACE at r%d while parent was in flight; two stale same-batch PUTs based on r%d at r%d and r%d did not revive gross. On restart MAIN observed r%d and added gross at r%d. Original receipts retained.' % (child['revision'],stale[0]['baseRevision'],stale[0]['revision'],stale[1]['revision'],fresh['baseRevision'],fresh['revision']))
