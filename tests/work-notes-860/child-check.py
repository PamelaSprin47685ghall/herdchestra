import os,json
from pathlib import Path
root=Path(os.environ['FIX'])
rows=[json.loads(line) for line in (root/'wire.jsonl').read_text().splitlines()]
children=[row['request'] for row in rows if row['actor']=='child']
assert children,'native async child never requested local model'
print('native child requests:',len(children),'main requests:',len(rows)-len(children))
def contexts(row):return json.dumps([m.get('content') for m in row['messages'] if m.get('role')!='assistant'],ensure_ascii=False)
assert 'Working hindsight at this context boundary:' in contexts(children[0]) and 'invoice/gross' in contexts(children[0]) and 'invoice/net' in contexts(children[0]),'child missing visible parent work notes'
assert any('INVOICE-FIXTURE: gross 100' in contexts(row) for row in children[1:]),'child did not read synthetic invoice'
notes={};snapshots={};headers={}
for f in root.joinpath('sessions').rglob('*.jsonl'):
 for line in f.open():
  row=json.loads(line)
  if row.get('type')=='session':headers[row.get('id')]=row.get('parentSession')
  if row.get('customType') in ('herdchestra.work-notes.v1','herdchestra.work-notes-snapshot.v1'):
   data=row['data'];sid=data['session']
   (notes if row['customType']=='herdchestra.work-notes.v1' else snapshots).setdefault(sid,[]).append(data)
owner=[sid for sid,xs in notes.items() if any(x.get('call')=='child_0' for x in xs)]
assert len(owner)==1,('missing child ordinary journal',notes.keys())
owner=owner[0]
assert any('/hindsight/rounding/child-amount' in x.get('state',{}) and x.get('combination')==['/hindsight/invoice/gross','/hindsight/rounding/child-amount'] and not x.get('error') for x in notes[owner]),'child ordinary combination was not accepted'
assert any('/hindsight/invoice/gross' in x.get('state',{}) and x.get('history')==[[],['/hindsight/invoice/gross'],['/hindsight/invoice/net']] for x in snapshots.get(owner,[]) if x.get('kind')=='fork'),'child inherited no complete fork note snapshot/history'
mains=[sid for sid,xs in notes.items() if any(x.get('call')=='main_1' for x in xs)]
assert len(mains)==1 and mains[0]!=owner
assert all('/hindsight/rounding/child-amount' not in x.get('state',{}) for x in notes[mains[0]]),'child note directly mutated MAIN'
print('native child read original invoice, inherited frozen ordinary notes, and new child note remains in independent journal')

assert any('Herdchestra G2 working-note update' in contexts(row['request']) and 'child-amount' in contexts(row['request']) for row in rows if row['actor']=='main'),'child note was not broadcast to parent'
print('Parent received the child working-note broadcast without a local axis overwrite.')
