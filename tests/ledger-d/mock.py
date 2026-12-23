import os,json,time
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=Path(os.environ['FIX']); i=0
def put(path,text,**kw): return dict(op='PUT',path=path,body=dict(text=text,**kw))
def delete(path): return dict(op='DELETE',path=path)
seq=[
 "read-ok","read-get","read-missing",
 put('/todo/rounding','Rounding work'),
 put('/todo/rounding/tie','Verify ties',status='open'),
 dict(op='DIM',sub=[put('/hindsight/rounding/even','Rounding distinction'),put('/hindsight/rounding/odd','Odd ties')]),
 put('/hindsight/rounding/even','Half ties go to even'),
 dict(op='MERGE',sub=[put('/hindsight/rounding/combined','Half ties go to even'),delete('/hindsight/rounding/even')]),
 dict(op='SPLIT',sub=[put('/hindsight/rounding/positive','Positive tie'),put('/hindsight/rounding/negative','Negative tie'),delete('/hindsight/rounding/combined')]),
 put('/todo/rounding/tie','Verified ties',status='done'),
 dict(op='GET',path='/todo'),
 None,
 dict(op='GET',path='/hindsight'),
 None]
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
   n='ledger'; args=dict(item,i='Ledger fixture',hindsight=put('/hindsight/invoice/round-'+str(i),'Prior observation '+str(i))) if isinstance(item,dict) else {}
   if isinstance(item,str):
    n='read';args={'path':'invoice.txt','i':'Read the synthetic invoice'}
    if item=='read-ok':args['hindsight']=dict(op='DIM',sub=[put('/hindsight/invoice/gross','Gross 100'),put('/hindsight/invoice/net','Net 100')])
    if item=='read-get':args['hindsight']=put('/hindsight/invoice/gross/deep','Invalid third level')
    if item=='read-missing':args['hindsight']=put('/hindsight/empty','Invalid empty axis')
   if i==4:args['hindsight']=put('/hindsight/invoice/new','New observation')
   args['trickiestUnconsideredCombination']=(['/hindsight/invoice/'+('new' if i==4 else 'round-'+str(i))] if i>=4 else ['/hindsight/invoice/gross'])+([] if i<=6 else ['/hindsight/rounding/'+('even' if i<=8 else 'combined' if i==9 else 'positive')])
   if i==5:args['trickiestUnconsideredCombination']=['/hindsight/invoice/gross']
   args['trickiestElaboration']='Check the boundary between two settlement cases.'
   d['tool_calls']=[{'index':0,'id':f'c_{i}','type':'function','function':{'name':n,'arguments':json.dumps(args)}} for n in [n]]
   if i==1:
    sibling=dict(path='invoice.txt',i='Second synthetic invoice read',hindsight=put('/hindsight/invoice/net','Net 100'),trickiestUnconsideredCombination=['/hindsight/invoice/net'],trickiestElaboration='Check the boundary between two settlement cases.')
    d['tool_calls'].append({'index':1,'id':'c_1_sibling','type':'function','function':{'name':'read','arguments':json.dumps(sibling)}})
    exhausted=dict(path='invoice.txt',i='All current coordinates exhausted',hindsight=put('/hindsight/invoice/gross','Gross 100'),trickiestUnconsideredCombination=['/hindsight/invoice/gross'],trickiestElaboration='Check the boundary between two settlement cases.')
    d['tool_calls'].append({'index':2,'id':'c_1_exhausted','type':'function','function':{'name':'read','arguments':json.dumps(exhausted)}})

  def packet(d,f=None):return {'id':f'c{i}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (packet(d),packet({},'stop' if item is None else 'tool_calls'),{**packet({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):
   self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);(root/'port').write_text(str(s.server_port));s.serve_forever()
