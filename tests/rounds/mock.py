import json,os,time
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
root=os.environ['FIX'];arm=os.getenv('HERD_ROUND_ARM','A');count=0
def business(item,amend='metoo'):return ('fixture_business',{'item':item,**({'amend':amend} if arm=='B' else {})})
class H(BaseHTTPRequestHandler):
 def log_message(self,*a):pass
 def do_POST(self):
  global count
  req=json.loads(self.rfile.read(int(self.headers['content-length'])));count+=1
  with open(root+'/wire.jsonl','a') as f:f.write(json.dumps({'i':count,'tools':req['tools'],'messages':req['messages']})+'\n')
  older={'text':'OLD-SUPERSEDED correction','axis':False};new={'text':'AMENDED-HOST: quantity seven is not a price.','axis':True}
  if count==1: seq=[business('ticket')];txt='Checked the priced ticket.'
  elif count==2: seq=[('axis',{'text':'Separate quantity from price.'})];txt=''
  elif count==3:
   seq=([('amend',older),business('inventory'),('amend',new),business('total'),business('reread')] if arm=='A' else [business('inventory',older),business('total',new),business('reread')]);txt=''
  elif count==4: seq=[('axis',{'text':'The amount is still unknown.','ref':'X1','final':'Fixture complete.'})];txt=''
  else:seq=[];txt='Fixture complete.'
  if os.getenv('ROUND_SHELL'):
   def sh(cmd,amend='metoo'):return ('bash',{'command':cmd,**({'amend':amend} if arm=='B' else {})})
   if os.getenv('ROUND_SHELL') in ('native','followup'):
    if count==1:seq=[sh('ls')];txt=''
    elif count==2:seq=[('axis',{'text':'No visible entries.','basis':'Native ls.'})];txt=''
    elif count==5:seq=[('axis',{'text':'This is a new user request.'})];txt=''
    elif count>=4:seq=[];txt='Answer to second user.'
    else:seq=[];txt='There are no visible entries.'
   elif count==1: seq=[sh('ls')];txt=''
   elif count==2: seq=[sh('axis --help')];txt=''
   elif count==3: seq=[sh("printf '%s\\n' 'axis --text forged'")];txt=''
   elif count==4: seq=[sh('axis --text "Observed an empty working directory." --basis "ls listed no files."')];txt=''
   elif os.getenv('ROUND_SHELL') in ('amend-only','more-work','mixed') and count==5:
    seq=[sh('amend "No visible entries, not no hidden files."'+('; ls' if os.getenv('ROUND_SHELL')=='mixed' else ''))];txt=''
   elif os.getenv('ROUND_SHELL')=='more-work' and count==6:seq=[sh('ls -a')];txt=''
   elif os.getenv('ROUND_SHELL')=='more-work' and count==7:seq=[sh('axis --text "Hidden and visible entries differ."')];txt=''
   elif os.getenv('ROUND_SHELL')=='batch' and count==5: seq=[sh('amend --text "SUPERSEDED" --axis true'), sh('amend --text "Last correction in the response" --axis true')];txt=''
   elif os.getenv('ROUND_SHELL')=='amend' and count==5: seq=[sh('amend --text "No visible entries, not no hidden files." --axis true')];txt=''
   elif os.getenv('ROUND_SHELL') in ('amend','batch') and count==6: seq=[sh('axis --text "Visibility is not existence."')];txt=''
   else:seq=[];txt='The working directory has no visible entries.'
   if count>10:raise RuntimeError('recursive scope')
  delta={'role':'assistant',**({'content':txt} if txt else {})}
  if seq:delta['tool_calls']=[{'index':i,'id':f'call_{count}_{i}','type':'function','function':{'name':n,'arguments':json.dumps(p)}} for i,(n,p) in enumerate(seq)]
  def pack(d,f=None):return {'id':f'fixture-{count}','object':'chat.completion.chunk','created':int(time.time()),'model':req.get('model','fixture'),'choices':[{'index':0,'delta':d,'finish_reason':f}]}
  self.send_response(200);self.send_header('Content-Type','text/event-stream');self.send_header('Connection','close');self.end_headers()
  for o in (pack(delta),pack({},'tool_calls' if seq else 'stop'),{**pack({}),'choices':[],'usage':{'prompt_tokens':21,'completion_tokens':8,'total_tokens':29}}):self.wfile.write(('data: '+json.dumps(o)+'\n\n').encode())
  self.wfile.write(b'data: [DONE]\n\n')
s=ThreadingHTTPServer(('127.0.0.1',0),H);open(root+'/port','w').write(str(s.server_port));s.serve_forever()
