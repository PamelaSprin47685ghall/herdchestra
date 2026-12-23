import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {advance, batchDecision, callsOf, restore, protocol, project, wordsOf} from './model.mjs';
const T='herd-cognitive-round-v2', OLD='herd-cognitive-round-v1', TAG='herd-cognitive-guide';
const ordinary=new Set(['read','write','edit','ast_edit','ast_grep','bash','grep','find','glob','lsp','eval','task','wait','todo','goal','debug','fixture_business']);
const small={type:'string',minLength:1,maxLength:2000};
const choice=(properties)=>({anyOf:[{type:'string',enum:['metoo']},{type:'object',additionalProperties:false,required:['text'],properties}]});
const fields={amend:choice({text:small}),axis:choice({text:small,basis:{type:'string',maxLength:1000},ref:{type:'string'}})};
const textResult=(text,error=false)=>({...(error?{isError:true}:{}),content:[{type:'text',text}]});
// This recognizer never executes shell or creates a receipt. Once a real amend
// has already executed, it tells a literal, standalone invocation from a
// mixed shell program. Unknown syntax stays ordinary work.
const bareControl=/^\s*(?:amend|axis)(?:[ \t]+(?:[-a-zA-Z0-9_./:=]+|'[^']*'|"[^"\\`$]*"))+[ \t]*$/;
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function withField(schema){
 if(!schema||typeof schema!=='object'||Object.keys(fields).some(k=>schema.properties?.[k]||schema.required?.includes(k)))return null;
 const n={...schema};let complex=false;
 for(const k of ['oneOf','anyOf','allOf'])if(Array.isArray(n[k])){complex=true;n[k]=n[k].map(withField);if(n[k].some(x=>!x))return null;}
 if(!complex||schema.properties||schema.additionalProperties===false){n.properties={...schema.properties,...fields};n.required=[...(schema.required??[]),...Object.keys(fields)];}
 return n;
}
export function activateRoundArm(pi,{arm,certify}){
 if(!['A','B'].includes(arm))throw Error('unknown A/B arm');
 const active=new WeakMap(),plans=new WeakMap(),carrier=new AsyncLocalStorage(),carried=new WeakSet();
 const managers=new WeakMap(),patched=new WeakSet(),sessions=new WeakMap(),nativeNames=new WeakMap();
 const proto=pi?.pi?.AgentSession?.prototype,d=proto&&Object.getOwnPropertyDescriptor(proto,'extensionRunner');
 if(d?.get)Object.defineProperty(proto,'extensionRunner',{...d,get(){const out=d.get.call(this);if(this.sessionManager)sessions.set(this.sessionManager,this);return out;}});
 function session(c){return c?.session?.agent?c.session:sessions.get(c?.sessionManager);}
 function mgr(c){return session(c)?.sessionManager??c?.sessionManager;}
 function state(m){if(!m)return null;let x=managers.get(m);if(!x||x.sid!==m.getSessionId?.()){
  let last;for(const e of m.getBranch?.()??[])if(e.type==='custom'&&(e.customType===T||e.customType===OLD)&&e.data?.arm===arm&&(e.data.ownerId===m.getSessionId?.()||(e.customType===OLD&&!m.getHeader?.()?.parentSession)))last=e.data;
  x={sid:m.getSessionId?.(),s:restore(arm,last)};managers.set(m,x);}return x.s;}
 const save=(m,s)=>m.appendCustomEntry(T,{...structuredClone(s),ownerId:m.getSessionId?.()});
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
   t.execute=function(id,args,...rest){const {amend:unused,axis:unusedAxis,...actual}=args;return orig.call(this,id,actual,...rest);};patched.add(t);names.push(t.name);
  }nativeNames.set(a,names);
 }
 for(const ev of ['session_start','before_agent_start'])pi.on(ev,bind);
 for(const ev of ['session_switch','session_branch','session_clear'])pi.on(ev,(e,c)=>{const m=mgr(c);if(m)managers.delete(m);bind(e,c);});
 pi.on('turn_start',(_e,c)=>{const m=mgr(c);if(m){active.set(m,[]);plans.set(m,{allowed:false,ids:new Set(),denied:new Set()});}});
 // Decide from the complete native response; a later listed choice applies to
 // earlier calls. Closed on an absent/mismatched frame; never grant permission.
 pi.on('assistant_message',(e,c)=>{const m=mgr(c),s=state(m);if(!s||e.message?.role!=='assistant')return;
  plans.set(m,batchDecision(s,callsOf(e.message),nativeNames.get(session(c)?.agent)??[]));});
 pi.on('tool_call',(e,c)=>{if(arm==='A'&&(e.toolName==='amend'||e.toolName==='axis'))return;
  const g=plans.get(mgr(c));if(g?.allowed&&(g.ids.has(e.toolCallId)||g.ids.has(e.parentToolCallId)))return;
  g?.denied.add(e.toolCallId);return {block:true,reason:'Work batch not run: include a valid amend or provisional axis in this response. The first work batch in a session is exempt.'};
 });
 // Capture only the SUCCESS path inside the native control itself. --help,
 // quoted command text and validation failures cannot produce these receipts.
 function record(c,id,name,a){const m=mgr(c),q=active.get(m);if(!q)return false;
  q.push({id,outer:carrier.getStore()?.id,name,arguments:structuredClone(a)});return true;}
 // Rebuild an append-only sequence of brief recorded findings at their original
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
  if(!matched){const rev=s.revisions.at(-1),axis=s.axes[s.axisEvents.at(-1)?.ref];
   const notes=[rev?'Revised working account ('+rev.target+'): '+rev.text:'',axis?axis.id+' (provisional): '+axis.text:''].filter(Boolean);
   if(notes.length)view.splice(1,0,custom('restored',notes.join('\n')));
  }
  return {messages:project(s,view,certify)};
 });
 pi.on('turn_end',(e,c)=>{const m=mgr(c),s=state(m);if(!s||!e.message||e.message.role!=='assistant')return;
  const accepted=active.get(m)??[],g=plans.get(m);active.delete(m);plans.delete(m);
  const batch=callsOf(e.message);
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
  const controlOnlyIds=batch.filter(x=>x.name==='bash'&&buckets.get(x.id).length>0&&bareControl.test(x.arguments?.command??'')).map(x=>x.id);
  if(advance(s,{id,message:e.message,executed,controlOnlyIds,deniedIds:[...(g?.denied??[])],ordinaryNames:nativeNames.get(session(c)?.agent)??[...ordinary]})){
   const event=s.events.at(-1),notes=[];
   if(event.applied.includes('amend')){const r=s.revisions.at(-1);notes.push('Revised working account ('+r.target+'): '+r.text);}
   if(event.axisRef){const a=s.axes[event.axisRef];notes.push(a.id+' (provisional): '+a.text);}
   if(notes.length){event.at=anchor(e.message);event.notice=notes.join('\n');}save(m,s);
  }
 });
 if(arm!=='A')return;
 const z=pi.zod;
 for(const [name,description,parameters] of [
  ['amend','Replace the previous ordinary working account with the corrected understanding; real actions stay.',z.object({text:z.string().min(1).max(2000)})],
  ['axis','Name a provisional distinction now. Give its basis if useful; supply its existing ref to revise it later.',z.object({text:z.string().min(1).max(2000),basis:z.string().max(1000).optional(),ref:z.string().optional()})]
 ])pi.registerTool({name,loadMode:'essential',label:name==='axis'?'Record a distinction':'Amend the working account',description,parameters,async execute(id,a,_s,_u,c){
  const st=state(mgr(c));if(name==='axis'&&a.ref&&!Object.hasOwn(st?.axes??{},a.ref))return textResult('Unknown distinction reference.',true);
  if(name==='amend'&&!st?.latest)return textResult('No previous ordinary working account to amend.',true);
  return record(c,id,name,a)?textResult('Entry received for this response.'):textResult('No active response.',true);
 }});
}
