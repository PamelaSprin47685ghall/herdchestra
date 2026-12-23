import os,subprocess,json,time,sys,threading,queue
from pathlib import Path
root=Path(os.environ['FIX']); q=queue.Queue()
with (root/'omp.log').open('w') as err:
 p=subprocess.Popen(sys.argv[1:],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=err,text=True,bufsize=1)
 def read():
  for line in p.stdout:
   try:e=json.loads(line)
   except ValueError:continue
   with (root/'rpc.jsonl').open('a') as f:f.write(json.dumps(e)+'\n')
   q.put(e)
 t=threading.Thread(target=read,daemon=True);t.start()
 def send(id,type,**fields):
  p.stdin.write(json.dumps({'id':id,'type':type,**fields})+'\n');p.stdin.flush()
 def wait(predicate,seconds=25):
  deadline=time.monotonic()+seconds
  while time.monotonic()<deadline:
   try:e=q.get(timeout=.5)
   except queue.Empty:
    if p.poll() is not None:raise RuntimeError('OMP exited '+str(p.returncode))
    continue
   if predicate(e):return e
  raise RuntimeError('RPC timed out')
 try:
  invoice_rows='\n'.join(f'Synthetic invoice example row {i}: gross amount 100, net amount 90, fee amount 10.' for i in range(3200))
  send('first','prompt',message='Organize a synthetic invoice rounding case. The following repeated rows are synthetic observations for a long ordinary work transcript.\n'+invoice_rows)
  wait(lambda e:e.get('type')=='agent_end')
  send('second','prompt',message='SECOND-INVOICE-MARKER: finish the ordinary synthetic invoice check.')
  wait(lambda e:e.get('type')=='agent_end')
  send('compact','compact',customInstructions='Summarize synthetic invoice observations.')
  result=wait(lambda e:e.get('type')=='response' and e.get('id')=='compact')
  print('compact response:',{'success':result.get('success'),'error':result.get('error')},flush=True)
  if not result.get('success'):
   print('COMPACT_UNAVAILABLE: '+str(result.get('error')),flush=True);sys.exit(2)
  send('after','prompt',message='AFTER-COMPACT-INVOICE-MARKER: continue ordinary synthetic invoice work after compaction.')
  wait(lambda e:e.get('type')=='agent_end')
 finally:
  p.stdin.close()
  try:p.wait(timeout=5)
  except subprocess.TimeoutExpired:p.terminate();p.wait(timeout=5)
rows=[json.loads(line) for line in (root/'wire.jsonl').open()]
def contexts(row):return json.dumps([m.get('content') for m in row['request']['messages'] if m.get('role')!='assistant'],ensure_ascii=False)
after=[r for r in rows if r['phase']=='after']
assert len(after)>=2,'no actual ordinary work after native compaction'
records=[]
for f in root.joinpath('sessions').rglob('*.jsonl'):
 for line in f.open():records.append(json.loads(line))
native=next((i for i,x in enumerate(records) if x.get('type')=='compaction'),None)
assert native is not None,'native compaction not persisted'
sn=next((i for i,x in enumerate(records) if i>native and x.get('customType')=='herdchestra.work-notes-snapshot.v1' and x['data'].get('kind')=='compact'),None)
assert sn is not None,'no compact working snapshot after native compaction'
# Only actual accepted work records, not speculative provider requests, count.
prior=[x['data'] for x in records[:native] if x.get('customType')=='herdchestra.work-notes.v1']
assert prior,'no ordinary work before compaction'
expected_state=prior[-1]['state'];expected_history=[x['combination'] for x in prior if 'combination' in x]
assert records[sn]['data']['state']==expected_state, 'compact state lost'
assert records[sn]['data']['history']==expected_history, 'compact history lost'
values=[p.removeprefix('/hindsight/') for p in expected_state if p.count('/')==3]
assert values and all(v in contexts(after[0]) for v in values),'no visible compact work notes after compaction'
assert '/hindsight/invoice/after-compact' not in expected_state, 'new note was recorded before compaction'
assert 'invoice/after-compact' in contexts(after[-1]),'new ordinary note not visible'
assert any(i>sn and x.get('customType')=='herdchestra.work-notes.v1' and x['data'].get('call')=='after_0' and '/hindsight/invoice/after-compact' in x['data'].get('state',{}) and x['data'].get('combination')==['/hindsight/invoice/after-compact'] and not x['data'].get('error') for i,x in enumerate(records)), 'new ordinary note/combination was not accepted after compaction'
print('Native headless RPC compaction carried ordinary hindsight into continued work.', 'actual local model requests:',len(rows), 'post-compact work requests:',len(after), 'retained values:',values)
