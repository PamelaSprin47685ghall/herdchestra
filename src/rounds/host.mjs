import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {advance, callsOf, fresh, guidance, protocol, project, wordsOf} from './model.mjs';
const T='herd-cognitive-round-v1', TAG='herd-cognitive-guide';
const ordinary=new Set(['read','write','edit','ast_edit','ast_grep','bash','grep','find','glob','lsp','eval','fixture_business']);
const field={anyOf:[{type:'string',enum:['metoo']},{type:'object',additionalProperties:false,required:['text'],properties:{text:{type:'string',minLength:1,maxLength:2000},axis:{type:'boolean',default:false}}}]};
const textResult=(text,error=false)=>({...(error?{isError:true}:{}),content:[{type:'text',text}]});
const lastUser=b=>b.findLast(x=>x.type==='message'&&x.message?.role==='user')?.id??null;
// This recognizer never executes shell or creates a receipt. Once a real amend
// has already executed, it tells a literal, standalone invocation from a
// mixed shell program. Unknown syntax stays ordinary work.
const bareAmend=/^\s*amend(?:[ \t]+(?:[-a-zA-Z0-9_./:=]+|'[^']*'|"[^"\\`$]*"))+[ \t]*$/;
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function withField(schema){
 if(!schema||typeof schema!=='object'||schema.properties?.amend||schema.required?.includes('amend'))return null;
 const n={...schema};let complex=false;
 for(const k of ['oneOf','anyOf','allOf'])if(Array.isArray(n[k])){complex=true;n[k]=n[k].map(withField);if(n[k].some(x=>!x))return null;}
 if(!complex||schema.properties||schema.additionalProperties===false){n.properties={...schema.properties,amend:field};n.required=[...(schema.required??[]),'amend'];}
 return n;
}
export function activateRoundArm(pi,{arm,certify}){
 if(!['A','B'].includes(arm))throw Error('unknown A/B arm');
 const active=new WeakMap(),carrier=new AsyncLocalStorage(),carried=new WeakSet();
 const managers=new WeakMap(),patched=new WeakSet(),sessions=new WeakMap(),nativeNames=new WeakMap();
 const proto=pi?.pi?.AgentSession?.prototype,d=proto&&Object.getOwnPropertyDescriptor(proto,'extensionRunner');
 if(d?.get)Object.defineProperty(proto,'extensionRunner',{...d,get(){const out=d.get.call(this);if(this.sessionManager)sessions.set(this.sessionManager,this);return out;}});
 function session(c){return c?.session?.agent?c.session:sessions.get(c?.sessionManager);}
 function mgr(c){return session(c)?.sessionManager??c?.sessionManager;}
 function state(m){if(!m)return null;let x=managers.get(m);if(!x||x.sid!==m.getSessionId?.()){
  let last;for(const e of m.getBranch?.()??[])if(e.type==='custom'&&e.customType===T&&e.data?.arm===arm)last=e.data;
  x={sid:m.getSessionId?.(),s:last?structuredClone(last):fresh(arm)};managers.set(m,x);}return x.s;}
 const save=(m,s)=>m.appendCustomEntry(T,structuredClone(s));
 function bind(_e,c){const a=session(c)?.agent;if(!a)return;const roster=a.state?.tools??[],names=[];
  for(const t of roster){
   // Anchor an embedded command to its parent tool call, without inspecting
   // command text, interpreting output or changing native arguments/permissions.
   if((t.name==='bash'||t.name==='eval')&&!carried.has(t)&&typeof t.execute==='function'){
    const orig=t.execute;t.execute=function(id,...args){return carrier.run({id},()=>orig.call(this,id,...args));};carried.add(t);
   }
   if(!ordinary.has(t.name))continue;if(arm==='A'||patched.has(t)){names.push(t.name);continue;}
   let p=t.parameters;if(typeof p==='function'&&typeof p.toJsonSchema==='function')p=p.toJsonSchema({target:'draft-2020-12',fallback:v=>v.base});
   const q=withField(p);if(!q||typeof t.execute!=='function')continue;
   const orig=t.execute;Object.defineProperty(t,'parameters',{value:q,configurable:true,enumerable:true,writable:true});
   t.execute=function(id,args,...rest){const {amend:unused,...actual}=args;return orig.call(this,id,actual,...rest);};patched.add(t);names.push(t.name);
  }nativeNames.set(a,names);
 }
 for(const ev of ['session_start','before_agent_start'])pi.on(ev,bind);
 for(const ev of ['session_switch','session_branch','session_clear'])pi.on(ev,(e,c)=>{const m=mgr(c);if(m)managers.delete(m);bind(e,c);});
 pi.on('turn_start',(_e,c)=>{const m=mgr(c);if(m)active.set(m,[]);});
 // Capture only the SUCCESS path inside the native control itself. --help,
 // quoted command text and validation failures cannot produce these receipts.
 function record(c,id,name,a){const m=mgr(c),q=active.get(m);if(!q)return false;
  q.push({id,outer:carrier.getStore()?.id,name,arguments:structuredClone(a)});return true;}
 // Rebuild an append-only sequence of short state changes at their original
 // boundaries. Repeated requests see the SAME protocol prefix, never a new
 // copy after each tool result. Neither provider messages nor raw audit mutate.
 const custom=(kind,text)=>({role:'custom',customType:TAG+'-'+kind,display:false,content:text,timestamp:0});
 const anchor=m=>JSON.stringify([m.timestamp??null,callsOf(m).map(x=>x.id)]);
 pi.on('context',(e,c)=>{bind(e,c);const m=mgr(c),s=state(m);if(!s||!Array.isArray(e.messages))return;
  const raw=e.messages,changes=new Map(s.events.filter(x=>x.notice).map(x=>[x.at,x.notice]));
  const view=[custom('protocol',protocol(s))];let matched=false;
  for(let i=0;i<raw.length;i++){
   const msg=raw[i];view.push(msg);if(msg.role!=='assistant')continue;
   const note=changes.get(anchor(msg));if(!note)continue;
   const expected=new Set(callsOf(msg).map(x=>x.id));let j=i+1;
   while(j<raw.length&&raw[j].role==='toolResult'&&expected.delete(raw[j].toolCallId))j++;
   if(expected.size)continue;view.push(...raw.slice(i+1,j),custom('state',note));i=j-1;matched=true;
  }
  // Old snapshots and compacted contexts may no longer contain the anchor.
  if(!matched){const now=guidance(s,lastUser(m.getBranch?.()??[]));if(now)view.splice(1,0,custom('restored',now));}
  return {messages:project(s,view,certify)};
 });
 pi.on('turn_end',(e,c)=>{const m=mgr(c),s=state(m);if(!s||!e.message||e.message.role!=='assistant')return;
  const accepted=active.get(m)??[];active.delete(m);
  const results=e.toolResults??[],success=results.filter(r=>!r.isError).map(r=>r.toolCallId);
  const batch=callsOf(e.message);if(s.phase==='work'&&s.sealed&&batch.length===1&&batch[0].name==='goal'&&batch[0].arguments?.op==='complete'&&success.includes(batch[0].id))return;
  const b=m.getBranch?.()??[],calls=callsOf(e.message).map(x=>x.id);
  const entry=b.findLast(x=>x.type==='message'&&x.message?.role==='assistant'&&x.message.timestamp===e.message.timestamp&&JSON.stringify(callsOf(x.message).map(y=>y.id))===JSON.stringify(calls));
  const id=entry?.id??digest([e.message.timestamp??null,calls,wordsOf(e.message)]);
  // ALS normally carries the outer call id. Some native embedded engines
  // detach async context: when only ONE possible carrier exists, its accepted
  // callbacks still belong unambiguously to this response.
  const wrappers=batch.filter(x=>x.name==='bash'||x.name==='eval');
  const buckets=new Map(batch.map(x=>[x.id,[]]));
  for(const r of accepted){
   const same=batch.find(x=>x.id===r.id&&x.name===r.name);
   const carrierId=wrappers.find(x=>x.id===r.outer)?.id;
   const owner=same?.id??carrierId??(wrappers.length===1?wrappers[0].id:null);
   if(owner)buckets.get(owner).push(r);
  }
  const executed=batch.flatMap(x=>buckets.get(x.id));
  const controlOnlyIds=batch.filter(x=>x.name==='bash'&&buckets.get(x.id).some(r=>r.name==='amend')&&bareAmend.test(x.arguments?.command??'')).map(x=>x.id);
  const userKey=lastUser(b);
  if(advance(s,{id,message:e.message,executed,userKey,controlOnlyIds,successfulControls:success,ordinaryNames:nativeNames.get(session(c)?.agent)??[...ordinary]})){
   const event=s.events.at(-1),rev=event?.kind==='amended'?s.revisions.at(-1):null;
   if(event&&!['scope-continues','delivered'].includes(event.kind)){
    const note=[rev?'Revised working account ('+rev.target+'): '+rev.text:'',guidance(s,userKey)].filter(Boolean).join('\n');
    if(note){event.at=anchor(e.message);event.notice=note;}
   }
   save(m,s);
  }
 });
 pi.on('tool_call',(e,c)=>{if(e.toolName==='goal'&&e.input?.op==='complete'){const s=state(mgr(c));if(s&&(s.phase==='axis'||!s.sealed))return {block:true,reason:'Close the cognitive round before declaring the goal complete. A final transport acknowledgment does not open a new scope.'};}});
 pi.on('session_stop',(e,c)=>{if(e.signal?.aborted)return;const m=mgr(c),s=state(m);if(!s||s.phase!=='axis')return;
  if(s.protocolHolds>=2){if(!s.events.some(x=>x.kind==='protocol-incomplete'&&x.origin===s.scope?.origin)){s.events.push({kind:'protocol-incomplete',origin:s.scope?.origin});save(m,s);}return;} // classify as unfinished; never synthesize an axis
  s.protocolHolds++;save(m,s);return {decision:'block',reason:guidance(s)};});
 const z=pi.zod;
 if(arm==='A')pi.registerTool({name:'amend',loadMode:'essential',label:'Amend previous working account',description:'What changed your mind? Revise the previous ordinary working account. Commands and their effects stay. axis:true opens AXIS SCOPE afterwards. If multiple corrections appear, the last actual correction in reply order wins.',parameters:z.object({text:z.string().min(1).max(2000),axis:z.boolean().optional()}),async execute(_id,a,_s,_u,c){const st=state(mgr(c));if(st?.phase==='axis')return textResult('Already in AXIS SCOPE; call axis.',true);return record(c,_id,'amend',a)?textResult('Correction received for this response.'):textResult('No active cognitive response.',true);}});
 pi.registerTool({name:'axis',loadMode:'essential',label:'Record a distinction',description:'In AXIS SCOPE, state the distinction supported by what you saw. Cite evidence in basis if relevant; ref identifies an existing distinction. Optional final carries the exact user-facing delivery. This records your judgment, not proof.',parameters:z.object({text:z.string().min(1).max(2000),basis:z.string().max(1000).optional(),ref:z.string().optional(),final:z.string().max(12000).optional()}),async execute(_id,a,_s,_u,c){const st=state(mgr(c));if(st?.phase!=='axis')return textResult('No active AXIS SCOPE.',true);if(a.ref&&!Object.hasOwn(st.axes,a.ref))return textResult('Unknown distinction reference.',true);return record(c,_id,'axis',a)?textResult('Distinction received. Exit is recorded at the response boundary.'):textResult('No active cognitive response.',true);}});
}
