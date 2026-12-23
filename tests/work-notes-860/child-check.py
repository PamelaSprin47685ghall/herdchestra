import os,json
from pathlib import Path
root=Path(os.environ['FIX'])
rows=[json.loads(line) for line in (root/'wire.jsonl').read_text().splitlines()]
children=[row['request'] for row in rows if row['actor']=='child']
followup=[row['request'] for row in rows if row['actor']=='followup']
assert children,'native async child never requested local model'
assert len(followup)>=3,'MAIN did not issue shared-state followup and repeated-tuple work'
print('native child requests:',len(children),'MAIN followup requests:',len(followup),'initial MAIN requests:',sum(r['actor']=='main' for r in rows))
def contexts(row):return json.dumps([m.get('content') for m in row['messages'] if m.get('role')!='assistant'],ensure_ascii=False)
hint='When no work scope is active, consider entering one before starting work.'
mainrows={r['i']: r['request'] for r in rows if r['actor']=='main'}
assert contexts(mainrows[2]).count(hint)==1,'pre-scope MAIN missing unique hint'
assert contexts(mainrows[3]).count(hint)==1,'MAIN emitted a new hint inside its sync scope'
assert contexts(mainrows[4]).count(hint)==2,'MAIN exit did not receive exactly one new hint'
assert all(contexts(row).count(hint)<=1 for row in children),'active child added its own no-scope hint'
assert all('Avoid work outside the current scope.' not in contexts(r['request']) for r in rows)
assert 'invoice/gross' in contexts(children[0]) and 'invoice/net' in contexts(children[0]),'child missing visible parent work notes'
assert any('INVOICE-FIXTURE: gross 100' in contexts(row) for row in children[1:]),'child did not read synthetic invoice'
notes={};snapshots={};headers={}
for f in root.joinpath('sessions').rglob('*.jsonl'):
 for line in f.open():
  row=json.loads(line)
  if row.get('type')=='session':headers[row.get('id')]=row.get('parentSession')
  if row.get('customType') in ('herdchestra.work-notes.v1','herdchestra.work-notes-snapshot.v1'):
   data=row['data'];sid=data['session']
   (notes if row['customType']=='herdchestra.work-notes.v1' else snapshots).setdefault(sid,[]).append(data)
G='/hindsight/invoice/gross';N='/hindsight/invoice/net';C='/hindsight/rounding/child-amount'
owner=[sid for sid,xs in notes.items() if any(x.get('call')=='child_0' for x in xs)]
assert len(owner)==1,('missing child ordinary journal',notes.keys())
owner=owner[0]
assert any(C in x.get('state',{}) and x.get('combination')==[G,C] and not x.get('error') for x in notes[owner]),'child ordinary combination was not accepted'
mains=[sid for sid,xs in notes.items() if any(x.get('call')=='main_1' for x in xs)]
assert len(mains)==1 and mains[0]!=owner
main=mains[0]
assert 'child-amount' in contexts(followup[0]),'resumed MAIN cannot see child-created shared dimension'
accepted=next((x for x in notes[main] if x.get('call')=='followup_0'),None)
assert accepted and accepted.get('combination')==[N,C] and C in accepted.get('state',{}) and not accepted.get('error'),('MAIN did not register a new tuple from the shared axes',accepted)
repeat=next((x for x in notes[main] if x.get('call')=='followup_1'),None)
assert repeat and 'combination' not in repeat and 'Invalid combination' in (repeat.get('error') or ''),('child-accepted tuple became novel in MAIN',repeat)
print('Native child inherited MAIN axes; MAIN subsequently accepted the sibling tuple including the child-created axis, and rejected the child-already-considered tuple. Separate audit receipts, one shared working geometry and novelty history.')
