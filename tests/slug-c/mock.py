import os,json,time,hashlib
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=Path(os.environ['FIX']);case=os.environ['C_CASE'];i=0
def new(slug):
 return {'slug':slug,'op':'expand','phi':'invoice quantity','separate':{'left':'one unit','right':'two units','why':'counts differ','receipts':['task']},'collapse':{'left':'red label','right':'blue label','why':'a label does not set a price','receipts':['task']},'transfer':{'newCase':'green label','expected':'price still unspecified'}}
def update(slug,receipt):
 return {'slug':slug,'op':'revise','ref':'before','evidence':{'receipt':receipt,'part':'separate','observation':'The earlier invoice reports its recorded quantity.'}}

def ordinary(item,h):return ('fixture_business',{'item':item,'axisHindsight':h})
def amend(slug,text):return ('amend',dict(slug=slug,text=text))
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  global i
  req=json.loads(self.rfile.read(int(self.headers['content-length'])));i+=1
  with (root/'wire.jsonl').open('a') as f:f.write(json.dumps(req)+'\n')
  txt='';seq=[]
  if case=='structure':
   d=json.loads((Path(__file__).resolve().parents[2]/'experiments/slug-c/structure-notebook.json').read_text())
   if i==1:seq=[ordinary('ZERO_A',d['g']),ordinary('ZERO_B',d['n'])]
   elif i==2:seq=[ordinary('KEPT0',{**d['q'],'receipts':['r999.1']})]
   elif i==3:seq=[ordinary('TAX_C',d['q'])]
   elif i==4:seq=[ordinary('KEPT0',{**d['sp'],'children':[d['sp']['children'][0]]*2})]
   elif i==5:txt='Invoice prose TAX_D';seq=[ordinary('TAX_D',d['sp'])]
   elif i==6:txt='Invoice prose SIBLING3';seq=[amend('gross-tax','SPLIT-NOTE: taxable invoices distinguish gross from net.'),ordinary('SIBLING3',d['rv'])]
   elif i==7:seq=[ordinary('KEPT0',d['sp']),ordinary('LATER4',d['ct'])]
   elif i in (8,9):txt='A taxable invoice separates gross and net.'
   else:raise ValueError('extra structural request')
  elif case=='native':
   if i==1:seq=[('read',{'path':'invoice.txt','axisHindsight':new('before')})]
   elif i==2:seq=[amend('before','Should not replace an unmarked native read.')]
   elif i in (3,4):txt='Invoice quantity observed.'
   else:raise ValueError('extra native request')
  elif i==1:txt='Invoice prose KEPT0';seq=[ordinary('KEPT0',new('before'))]
  elif i==2:txt='Invoice prose TARGET1';seq=[ordinary('TARGET1',update('first','r1.1'))]
  elif i==3:
   txt='Invoice prose TARGET2';seq=[ordinary('TARGET2',update('second','r2.1'))]
   if case=='mixed':seq.append(ordinary('missing',{'slug':'missing-case','op':'revise','ref':'before','patch':{'phi':'number of invoice units'}}))
  elif i==4:
   txt='Invoice prose SIBLING3';seq=[amend('second','Superseded interval selection.'),ordinary('SIBLING3',update('current','r3.1')),amend('first','CORRECTION-C-45: quantity is known but unit price is not.'),amend('current','SHOULD NOT APPLY')]
  elif i==5:
   txt='Invoice prose LATER4';seq=[amend('unheard','UNKNOWN-SHOULD-NOT-APPLY'),ordinary('LATER4',update('after','r4.2'))]
   if case in ('fold','unverified'):seq.append(amend('first','ALREADY-FOLDED-SHOULD-NOT-APPLY'))
  elif i==6:txt='The unit price is not determined.'
  elif i==7:txt='The invoice analysis is complete.'
  else:raise ValueError('unexpected recursion')
  d={'role':'assistant',**({'content':txt} if txt else {})}
  if seq:d['tool_calls']=[{'index':j,'id':f'c_{i}_{j}','type':'function','function':{'name':n,'arguments':json.dumps(a)}} for j,(n,a) in enumerate(seq)]
  def packet(d,f=None):return {'id':f'c{i}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close')
  if case!='unverified':self.send_header('X-Invoice-Working-View-SHA256',hashlib.sha256(json.dumps(req['messages'],sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest())
  self.end_headers()
  for o in (packet(d),packet({},'tool_calls' if seq else 'stop'),{**packet({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):
   self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);(root/'port').write_text(str(s.server_port));s.serve_forever()
