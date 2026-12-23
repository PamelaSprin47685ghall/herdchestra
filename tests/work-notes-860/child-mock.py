# Local synthetic provider; no upstream traffic or user session.
import os,json,time,threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=Path(os.environ['FIX']); counts={'main':0,'child':0,'followup':0,'utility':0};lock=threading.Lock()
G='/hindsight/invoice/gross'; N='/hindsight/invoice/net'; C='/hindsight/rounding/child-amount'
def call(name,args,h=None,c=None):
 if h is not None:args={**args,'hindsight':h,'trickiestUnconsideredCombination':c,'trickiestElaboration':'Check neighboring invoice totals.'}
 return name,args
main=[
 call('todo',{'op':'init','list':[{'phase':'Invoice','items':[{'content':'Report invoice amount; verify gross total in invoice.txt','budget':10}]}]},'sorry',[]),
 call('todo',{'op':'view'},{'op':'PUT','path':G},[G]),
 call('task',{'context':'A synthetic invoice is available in invoice.txt. Return only the observed amount.',
              'sync':{'agent':'side','name':'InvoiceFront','task':'FOREGROUND-INVOICE-FIXTURE: coordinate the invoice check.','solutionSpace':'Coordinate only'},
              'async':[{'agent':'scout','name':'InvoiceChild','task':'CHILD-INVOICE-FIXTURE: read invoice.txt and report gross amount.','solutionSpace':'Read invoice and report only'}]},
      {'op':'PUT','path':N},[N]),
 call('yield',{'data':{'coordinated':True}}),
 None,None,None,None,None]
child=[
 call('read',{'path':'invoice.txt','for':'T1'},{'op':'PUT','path':C},[G,C]),
 call('yield',{'data':{'gross':100}}),
 None,None]
# The resumed MAIN must use the child-created dimension, then must recognize
# that the child already considered the other tuple.
followup=[
 call('todo',{'op':'view'},'sorry',[N,C]),
 call('todo',{'op':'view'},'sorry',[G,C]),
 None,None]
# Optional 8.6.2 causality case, same local OMP runtime and existing business tools.
conflict=os.environ.get('INVOICE_CASE')=='concurrent-replace'
child_committed=threading.Event()
if conflict:
 child[0]=call('read',{'path':'invoice.txt','for':'T1'},{'op':'REPLACE','axes':{'invoice':['net']}},[N])
 main[4]=call('todo',{'op':'view'},{'op':'PUT','path':G},[G])
 followup[0]=call('read',{'path':'invoice.txt','for':'T1'},{'op':'PUT','path':G},[G])
 followup[1]=None

class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  req=json.loads(self.rfile.read(int(self.headers['content-length'])))
  # Only synthetic system/user prompts label the actor; assistant task args never count.
  labels=json.dumps([m.get('content') for m in req.get('messages',[]) if m.get('role') in ('user','system','developer')],ensure_ascii=False)
  has_work=any(t.get('function', {}).get('name') in ('todo','read') for t in (req.get('tools') or []))
  who=('utility' if not has_work else 'followup' if 'FOLLOWUP-INVOICE-FIXTURE:' in labels else
       'child' if 'CHILD-INVOICE-FIXTURE:' in labels else 'main')
  with lock:
   i=counts[who];counts[who]+=1
   with (root/'wire.jsonl').open('a') as f:f.write(json.dumps({'actor':who,'i':i,'request':req})+'\n')
  seq=child if who=='child' else followup if who=='followup' else [] if who=='utility' else main
  if conflict and who=='child' and i==1:child_committed.set()
  if conflict and who=='main' and i==4:
   # Require both requests in flight. If the real scheduler cannot overlap,
   # let it finish and fail the event-order assertion rather than hang.
   (root/'overlap.json').write_text(json.dumps({'waitSucceeded':child_committed.wait(8)}))
  item=seq[i] if i<len(seq) else None
  d={'role':'assistant'}
  if item is None:d['content']='Fixture completed.'
  else:
   n,args=item
   args={'i':'Inspect a synthetic invoice',**args}
   d['tool_calls']=[{'index':0,'id':f'{who}_{i}','type':'function','function':{'name':n,'arguments':json.dumps(args)}}]
   if conflict and who=='main' and i==4:
    d['tool_calls'].append({'index':1,'id':'main_4b','type':'function','function':{'name':n,'arguments':json.dumps(args)}})
  def packet(d,f=None):return {'id':f'{who}{i}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (packet(d),packet({},'stop' if item is None else 'tool_calls'),{**packet({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):
   self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);(root/'port').write_text(str(s.server_port));s.serve_forever()
