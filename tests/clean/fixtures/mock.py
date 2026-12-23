import os,json,time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=os.environ['FIX']; count=0
h=lambda kind,val:{'kind':kind,**({'valueJson':json.dumps(val)} if kind=='hypothetical' else {'receiptId':val})}
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  global count
  x=json.loads(self.rfile.read(int(self.headers['content-length']))); count+=1
  with open(root+'/wire.jsonl','a') as f:f.write(json.dumps({'i':count,'messages':x.get('messages',[]),'tools':x.get('tools',[])})+'\n')
  if count==1:
   tool=('fixture_echo',{'variant':'receipt_text','herdBet':{'assertH0':{'op':'contains','value':'expected'},'k':8}})
  elif count==2:
   tool=('fixture_echo',{'variant':'next','herdBet':{'assertH0':{'op':'contains','value':'window'},'k':6}})
  elif count==3:
   tool=('reframe',{'badId':'B1','finding':{'kind':'instrument','receiptId':'B1','quote':'unobserved claim','conclusion':'unproven'}})
  elif count==4:
   tool=('fixture_echo',{'variant':'first','herdBet':{'assertH0':{'op':'contains','value':'window'},'k':6,'reviewProbeFor':'B1'}})
  elif count==5:
   tool=('reframe',{'badId':'B2','phi':'delay < window','separate':{'ref':h('hypothetical',{'delay':0,'window':10})},'collapse':{'u':h('hypothetical',{'delay':1,'window':10}),'v':h('hypothetical',{'delay':2,'window':20}),'sameOutcomeBecause':'both in window'},'transfer':{'wNew':h('hypothetical',{'delay':10,'window':20}),'assertH0':{'op':'contains','value':'window'},'k':6}})
  elif count==6:
   tool=('fixture_echo',{'variant':'new','herdBet':{'assertH0':{'op':'contains','value':'window'},'k':6,'transferOf':'A3'}})
  elif count==7:
   tool=('fixture_echo',{'variant':'receipt_text','herdBet':{'assertH0':{'op':'contains','value':'completed total'},'k':8}})
  elif count==8:
   tool=('reframe',{'badId':'B5','finding':{'kind':'instrument','receiptId':'B5','quote':'stopped before reporting totals','conclusion':'The instrument did not report the total; no product conclusion.'}})
  else:tool=None
  delta={'role':'assistant','tool_calls':[{'index':0,'id':f'call_{count}','type':'function','function':{'name':tool[0],'arguments':json.dumps(tool[1])}}]} if tool else {'role':'assistant','content':'Fixture completed.'}
  finish='tool_calls' if tool else 'stop'
  def pack(d,f=None):return {'id':f'fixture-{count}','object':'chat.completion.chunk','created':int(time.time()),'model':x.get('model'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (pack(delta),pack({},finish),{**pack({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}): self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);open(root+'/port','w').write(str(s.server_port));s.serve_forever()
