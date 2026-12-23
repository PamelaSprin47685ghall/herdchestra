import {appearsAtOrigin,originalsRemain,receiptView,digest} from './delivery.mjs';
import {make,schema,check,accept,calls,key,anchor,measure,project} from './core.mjs';
const J='herd-slug-c-journal-v2';
const names=new Set(['read','write','edit','ast_edit','ast_grep','bash','grep','find','glob','lsp','eval','task','wait','todo','goal','debug','fixture_business']);
const protocol='On each ordinary tool call, use axisHindsight to name what previous evidence actually distinguishes and what it lets you treat alike; predict a fresh case. Cite task or an already completed tool receipt rN.M (response N, call M, starting at 1). Expand, revise or contract an axis. Quotient equivalent axes or split one conflated axis only with a reason grounded in prior observations. A new slug anchors that whole response; revising it never moves its original anchor. An optional amend(slug,text) replaces a certified contiguous span from that past response through the preceding response, never this response or its siblings.';
function augment(p){
 if(!p||typeof p!=='object'||p.properties?.axisHindsight||p.required?.includes('axisHindsight'))return null;
 const n={...p};let variants=false;
 for(const k of ['oneOf','anyOf','allOf'])if(Array.isArray(n[k])){variants=true;n[k]=n[k].map(augment);if(n[k].some(x=>!x))return null;}
 if(!variants||p.properties||p.additionalProperties===false){n.properties={...p.properties,axisHindsight:schema};n.required=[...(p.required??[]),'axisHindsight'];}return n;
}
export function activateC(pi,{certify,receiverDigest}={}){
 const sent=new WeakMap();
 const byMgr=new WeakMap(),frames=new WeakMap(),agents=new WeakMap(),patched=new WeakSet(),rosters=new WeakMap();
 const proto=pi?.pi?.AgentSession?.prototype,d=proto&&Object.getOwnPropertyDescriptor(proto,'extensionRunner');
 if(d?.get)Object.defineProperty(proto,'extensionRunner',{...d,get(){const out=d.get.call(this);if(this.sessionManager)agents.set(this.sessionManager,this);return out;}});
 const session=c=>c?.session?.agent?c.session:agents.get(c?.sessionManager),mgr=c=>session(c)?.sessionManager??c?.sessionManager;
 const history=m=>(m?.getBranch?.()??[]).filter(e=>e.type==='message').map(e=>e.message);
 function state(m){if(!m)return null;const sid=m.getSessionId?.();if(!sid)return null;let x=byMgr.get(m);
  if(!x||x.sid!==sid){const last=(m.getBranch?.()??[]).findLast(e=>e.type==='custom'&&e.customType===J&&e.data?.session===sid);
   x={sid,s:last?structuredClone(last.data.state):make()};byMgr.set(m,x);}
  if(!x.s.sources.task&&history(m).some(v=>v.role==='user'))x.s.sources.task={kind:'task'};return x.s;
 }
 function bind(_e,c){const a=session(c)?.agent;if(!a)return;const found=[];
  for(const t of a.state?.tools??[]){if(!names.has(t.name))continue;
   if(!patched.has(t)){let p=t.parameters;if(typeof p==='function'&&typeof p.toJsonSchema==='function')p=p.toJsonSchema({target:'draft-2020-12',fallback:v=>v.base});const q=augment(p);if(!q||typeof t.execute!=='function')continue;
    const original=t.execute;Object.defineProperty(t,'parameters',{value:q,configurable:true,enumerable:true,writable:true});
    t.execute=function(id,args,...rest){const {axisHindsight,...native}=args;return original.call(this,id,native,...rest);};patched.add(t);}
   found.push(t.name);
  }rosters.set(a,found);
 }
 for(const evt of ['session_start','before_agent_start'])pi.on(evt,bind);
 for(const evt of ['session_switch','session_branch','session_clear'])pi.on(evt,(e,c)=>{const m=mgr(c);if(m)byMgr.delete(m);bind(e,c);});
 pi.on('context',(e,c)=>{bind(e,c);const m=mgr(c),s=state(m);if(!s||!Array.isArray(e.messages))return;
  return {messages:[{role:'custom',customType:'slug-c-protocol',display:false,content:protocol,timestamp:0},...receiptView(s,project(s,e.messages,certify,m))]};
 });
 // Read-only observation of the outbound payload. Never modify a provider request,
 // permission, result, or raw conversation. Match the receiver's actual body to
 // this particular candidate; a context hook or a mere HTTP 200 is not delivery proof.
 if(typeof receiverDigest==='function'){
  pi.on('before_provider_request',(e,c)=>{
   const m=mgr(c),s=state(m),w=e.payload?.messages;if(!s?.folds.length||!Array.isArray(w))return;
   const pending=s.folds.filter(f=>f.delivery?.state!=='not-applied');if(!pending.length)return;
   const raw=history(m),d=digest(w),q=sent.get(m)??new Map();
   q.set(d,pending.map(f=>({f,visible:appearsAtOrigin(s,f,w,raw),original:originalsRemain(s,f,w,raw)})));sent.set(m,q);
  });
  pi.on('after_provider_response',(e,c)=>{
   const m=mgr(c),s=state(m),q=sent.get(m);if(!s||!q?.size)return;
   const acknowledged=e.status>=200&&e.status<300?receiverDigest(e):null,rows=acknowledged&&q.get(acknowledged);
   function remember(f,next){if(next!==f.delivery?.state)(s.deliveryNotices??=[]).push({slug:f.slug,state:next});}
   if(rows){
    for(const {f,visible,original} of rows){const seen=f.delivery?.confirmedRequests??0;
     const state=visible?'verified':original?'not-applied':'unverified';remember(f,state);f.delivery={state,confirmedRequests:seen+(visible?1:0),lastDigest:acknowledged};
    }q.delete(acknowledged);
   }else if(q.size===1){const group=q.values().next().value;q.clear();
    for(const {f} of group){remember(f,'unverified');f.delivery={...f.delivery,state:'unverified'};} // no attestation; do not label it applied.
   }else return;
   m.appendCustomEntry(J,{session:m.getSessionId(),state:structuredClone(s)});
  });
 }
 pi.on('assistant_message',(e,c)=>{const m=mgr(c),s=state(m);if(!s||e.message?.role!=='assistant')return;
  const list=calls(e.message),ordinary=rosters.get(session(c)?.agent)??[],frame={accepted:new Map(),denied:new Map(),amends:new Map(),message:e.message};
  const next=structuredClone(s);
  for(const call of list){if(!ordinary.includes(call.name))continue;const h=call.arguments?.axisHindsight;
   const why=check(s,h)||accept(next,h,s.turns.length,call.id);
   if(why)frame.denied.set(call.id,why);else frame.accepted.set(call.id,h);
  }frames.set(m,frame);
 });
 pi.on('tool_call',(e,c)=>{if(!rosters.get(session(c)?.agent)?.includes(e.toolName))return;const f=frames.get(mgr(c));
  if(f?.accepted.has(e.toolCallId))return;return {block:true,reason:f?.denied.get(e.toolCallId)||'Ordinary call needs a valid axisHindsight in this response.'};
 });
 const result=(text,err=false)=>({...(err?{isError:true}:{}),content:[{type:'text',text}]});
 const z=pi.zod;
 pi.registerTool({name:'amend',label:'Revise from an axis',loadMode:'essential',description:'Replace complete certified ordinary responses starting with an earlier axis slug, inclusive. All siblings of this response stay intact. The last applicable amendment in response order wins.',parameters:z.object({slug:z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),text:z.string().min(1).max(2000)}),async execute(id,a,_sig,_upd,c){
  const m=mgr(c),s=state(m),f=frames.get(m);if(!s||!f||!calls(f.message).some(x=>x.id===id&&x.name==='amend'))return result('No native amendment call in the current response.',true);
  const {n,problem}=anchor(s,a.slug);if(problem)return result(problem,true);
  const through=s.turns.length-1,raw=history(m),before=key(f.message);
  if(!measure(s,raw,n,through,before,certify,m))return result('No replacement: interval is mixed, unmarked or not available in full. Its working history stays intact.',true);
  if(typeof receiverDigest!=='function')return result('No replacement confirmed: no receiver proof is configured for this business session.',true);
  f.amends.set(id,{from:n,through,before,slug:a.slug,text:a.text,delivery:{state:'pending',confirmedRequests:0}});return result('Pending, not applied yet: eligible past interval selected. Only the last eligible request in this response is attempted; current siblings stay.');
 }});
 pi.on('turn_end',(e,c)=>{const m=mgr(c),s=state(m),f=frames.get(m);if(!s||!f||e.message?.role!=='assistant')return;
  frames.delete(m);const k=key(e.message);if(s.turns.some(t=>t.key===k))return;const raw=history(m),i=raw.findLastIndex(x=>x.role==='assistant'&&key(x)===k);
  if(i<0)return;const results=new Map();for(let j=i+1;j<raw.length&&raw[j].role==='toolResult';j++)results.set(raw[j].toolCallId,raw[j]);
  const t=s.turns.length,observed=[],order=calls(e.message);let winner;
  for(const [idx,call] of order.entries()){
   const r=results.get(call.id),h=f.accepted.get(call.id);
   if(h&&r&&!r.isError&&!f.denied.has(call.id)){const why=accept(s,h,t,call.id);if(!why){const ref='r'+(t+1)+'.'+(idx+1);s.sources[ref]={turn:t,call:call.id};observed.push(ref);}}
   if(f.amends.has(call.id)&&r&&!r.isError)winner=f.amends.get(call.id);
  }
  if(winner)s.folds.push(winner);
  for(const n of s.deliveryNotices??[])if(!n.after)n.after=k;
  const amendments=order.filter(c=>c.name==='amend').map(c=>({id:c.id,state:!f.amends.has(c.id)?'not-applied':f.amends.get(c.id)===winner?'selected':'superseded'}));
  s.turns.push({key:k,observed,...(amendments.length?{amendments}:{})});m.appendCustomEntry(J,{session:m.getSessionId(),state:structuredClone(s)});
 });
}
export default pi=>activateC(pi);
