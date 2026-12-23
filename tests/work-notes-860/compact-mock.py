# Local synthetic provider, separate ordinary work from title/summary utility requests.
import os,json,time,threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=Path(os.environ['FIX']); i=0;counts={'first':0,'second':0,'after':0};lock=threading.Lock()
G='/hindsight/invoice/gross';N='/hindsight/invoice/net';A='/hindsight/invoice/after-compact'
def call(n,args,h,c):return (n,{**args,'hindsight':h,'trickiestUnconsideredCombination':c,'trickiestElaboration':'Check neighboring synthetic invoice totals.'})
first=[
 call('todo',{'op':'init','list':[{'phase':'Invoice','items':[{'content':'Report synthetic invoice amount; verify gross and net totals','budget':10}]}]},'sorry',[]),
 call('todo',{'op':'view'},{'op':'PUT','path':G},[G]),
 call('todo',{'op':'view'},{'op':'PUT','path':N},[N]),
 None]
after=[call('todo',{'op':'view'},{'op':'PUT','path':A},[A]),None]
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  global i
  req=json.loads(self.rfile.read(int(self.headers['content-length'])))
  labels=json.dumps([m.get('content') for m in req.get('messages',[]) if m.get('role')=='user'],ensure_ascii=False)
  has_tools=any(t.get('function',{}).get('name')=='todo' for t in req.get('tools',[]))
  phase='utility' if not has_tools else ('after' if 'AFTER-COMPACT-INVOICE-MARKER' in labels else 'second' if 'SECOND-INVOICE-MARKER' in labels else 'first')
  with lock:
   i+=1;id=i
   item=None
   if phase!='utility':
    k=counts[phase];counts[phase]+=1
    seq=first if phase=='first' else after if phase=='after' else [None]
    item=seq[k] if k<len(seq) else None
   with (root/'wire.jsonl').open('a') as f:f.write(json.dumps({'phase':phase,'request':req})+'\n')
  d={'role':'assistant'}
  if item is None:d['content']='Synthetic invoice gross 100, net 90, fee 10.' if phase=='utility' else 'Ordinary invoice check completed.'
  else:
   n,args=item;args={'i':'Inspect a synthetic invoice',**args}
   d['tool_calls']=[{'index':0,'id':f'{phase}_{k}','type':'function','function':{'name':n,'arguments':json.dumps(args)}}]
  def packet(d,f=None):return {'id':f'r{id}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (packet(d),packet({},'stop' if item is None else 'tool_calls'),{**packet({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):
   self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);(root/'port').write_text(str(s.server_port));s.serve_forever()
