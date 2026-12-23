# Synthetic provider only: no upstream traffic or user session.
import os,json,time
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=Path(os.environ['FIX']); i=0
def call(n,args,h,c):return (n,{**args,'hindsight':h,'trickiestUnconsideredCombination':c,'trickiestElaboration':'Check whether net and gross invoice totals differ.'})
seq=[
 call('todo',{'op':'init','list':[{'phase':'Invoice','items':[{'content':'Report invoice amount; verify gross total in invoice.txt','budget':10}]}]},'sorry',[]),
 call('read',{'path':'invoice.txt','for':'T1'},{'op':'PUT','path':'/hindsight/invoice/gross'},['/hindsight/invoice/gross']),
 call('todo',{'op':'view'},{'op':'REPLACE','axes':{'invoice':['gross','net']}},['/hindsight/invoice/net']),
 None,None]
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  global i
  req=json.loads(self.rfile.read(int(self.headers['content-length'])))
  with (root/'wire.jsonl').open('a') as f:f.write(json.dumps(req)+'\n')
  item=seq[i] if i<len(seq) else None;i+=1
  d={'role':'assistant'}
  if item is None:d['content']='Fixture completed.'
  else:
   n,args=item
   args={'i':'Inspect a synthetic invoice',**args}
   d['tool_calls']=[{'index':0,'id':f'c_{i}','type':'function','function':{'name':n,'arguments':json.dumps(args)}}]
  def packet(d,f=None):return {'id':f'c{i}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (packet(d),packet({},'stop' if item is None else 'tool_calls'),{**packet({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):
   self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);(root/'port').write_text(str(s.server_port));s.serve_forever()
