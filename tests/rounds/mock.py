import json,os,time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=os.environ['FIX'];arm=os.getenv('HERD_ROUND_ARM','A');count=0
def tool(name,args,amend='metoo',axis='metoo'):
 return (name,{**args,**({'amend':amend,'axis':axis} if arm=='B' else {})})
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  global count
  req=json.loads(self.rfile.read(int(self.headers['content-length'])));count+=1
  with open(root+'/wire.jsonl','a') as f:f.write(json.dumps({'i':count,'tools':req['tools'],'messages':req['messages']})+'\n')
  # Both arms execute the same data actions. The scripted terminal reply is sent
  # even on a missed choice: it must never be relaunched by the plugin.
  native=os.getenv('ROUND_SHELL');seq=[];txt=''
  data=lambda item,a='metoo',x='metoo':tool('bash',{'command':"printf '%s\\n' "+item+" >> actual-calls"},a,x) if native else tool('fixture_business',{'item':item},a,x)
  old={'text':'SUPERSEDED edit'};new={'text':'A quantity is not a price.'}
  first={'text':'SUPERSEDED axis'};chosen={'text':'Only quantity is known.','basis':'The ticket lists 7.'}
  changed={'ref':'X1','text':'Price remains unmeasured.','basis':'Second inspection'}
  if count==1:seq=[data('ticket')];txt='Checked the priced ticket.'
  elif count==2:seq=[data('unselected1'),data('unselected2')] if native else [data('inventory'),data('total')]
  elif count==3:
   invalid={'text':'Will be rejected','ref':'X404'}
   seq=[data('total'),('axis',invalid)] if arm=='A' else [data('total','metoo',invalid)]
  elif count==4:
   seq=([data('inventory'),('axis',first),('amend',old),('axis',chosen),('amend',new),data('total'),data('reread')] if arm=='A' else [data('inventory',old,first),data('total',new,chosen),data('reread')])
  elif count==5:
   # B carries the standalone logical revision on a real ordinary call; A
   # separately tests a control-only receipt.
   seq=[('axis',changed)] if arm=='A' else [data('reread','metoo',changed)]
  elif count==6 and os.getenv('ROUND_NATIVE_INVALID'):
   retry={'text':'Price remains unmeasured.','ref':'X1'}
   seq=[data('unlisted-item'),('axis',retry)] if arm=='A' else [data('unlisted-item','metoo',retry)]
  elif count==7 and os.getenv('ROUND_NATIVE_INVALID'):txt='Done after field validation.'
  elif count==6:txt='The price is not established.'
  elif count==7 and native=='followup':seq=[data('inventory')];txt=''
  elif count==8 and native=='followup':txt='This is the reply to the second request.'
  else:raise RuntimeError('unexpected recursive request')
  delta={'role':'assistant',**({'content':txt} if txt else {})}
  if seq:delta['tool_calls']=[{'index':i,'id':f'call_{count}_{i}','type':'function','function':{'name':n,'arguments':json.dumps(p)}} for i,(n,p) in enumerate(seq)]
  def pack(d,f=None):return {'id':f'fixture-{count}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (pack(delta),pack({},'tool_calls' if seq else 'stop'),{**pack({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);open(root+'/port','w').write(str(s.server_port));s.serve_forever()
