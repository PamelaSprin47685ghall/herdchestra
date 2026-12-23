import os,json,time
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=Path(os.environ['FIX']); i=0
def put(path,text,**kw): return dict(op='PUT',path=path,body=dict(text=text,**kw))
def delete(path): return dict(op='DELETE',path=path)
import re
mode=re.search(r"hindsightMode = '([^']+)'",(Path(__file__).parents[2]/'experiments/ledger-d/core.mjs').read_text()).group(1)
def note(axis,value, prior=None):
 if mode=='replace': return dict(op='REPLACE',axes={axis: (prior or [])+[value]})
 return dict(op='PUT',path=f'/hindsight/{axis}/{value}')
def r(h,c):
 return ('read', {'path':'invoice.txt','hindsight':h,'trickiestUnconsideredCombination':c})
def l(op,h='sorry',c=None):
 return ('ledger',{**op,'hindsight':h,'trickiestUnconsideredCombination':c or ['/hindsight/invoice/gross']})
seq=[
 r(note('invoice','gross'),['/hindsight/invoice/gross']),
 r(note('invoice','net',['gross']),['/hindsight/invoice/net']),
 r('sorry',['/hindsight/invoice/gross']),
 r(dict(op='PUT',path='/todo/wrong') if mode!='replace' else dict(op='REPLACE',axes={'bad/path':['x']}), []),
 l(put('/todo/rounding','Rounding work')),
 l(put('/todo/rounding/tie','Verify ties',status='open',budget=3)),
 l(put('/todo/rounding/tie','Verified ties',status='done',budget=3)),
 r(dict(op='REPLACE',axes={'new':['a']}) if mode!='append' else note('invoice','tax'), ['/hindsight/new/a'] if mode!='append' else ['/hindsight/invoice/tax']),
 l(dict(op='GET',path='/todo')),
 None,
 l(dict(op='GET',path='/hindsight')),
 None
]
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  global i
  req=json.loads(self.rfile.read(int(self.headers['content-length'])))
  with (root/'wire.jsonl').open('a') as f:f.write(json.dumps(req)+'\n')
  item=seq[i];i+=1
  d={'role':'assistant'}
  if item is None:d['content']='Fixture completed.'
  else:
   n,args=item
   args={**args,'i':'Ordinary invoice fixture','trickiestElaboration':'Check neighboring settlement cases.'}
   d['tool_calls']=[{'index':0,'id':f'c_{i}','type':'function','function':{'name':n,'arguments':json.dumps(args)}}]
  def packet(d,f=None):return {'id':f'c{i}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (packet(d),packet({},'stop' if item is None else 'tool_calls'),{**packet({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):
   self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);(root/'port').write_text(str(s.server_port));s.serve_forever()
