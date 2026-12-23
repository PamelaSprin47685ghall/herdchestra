// Model-facing ordinary work-note metadata. This adapter does not perform native
// tool work; it decorates tools already supplied by the session and forwards them.
import { record } from './diagnostics.mjs';
import { queueWorkNoteBroadcast } from './blog-broadcast.mjs';
import { managerOf, sessionOf, jsonSchemaOf } from './adapter.mjs';
import { makeHindsight, reflect, renderHindsight, checkNovelCombination } from '../core/domain/work-hindsight.mjs';

export const ENTRY='herdchestra.work-notes.v1', SNAP='herdchestra.work-notes-snapshot.v1';
export const COMBO='trickiestUnconsideredCombination', ELAB='trickiestElaboration';
const ordinary=new Set(['read','write','edit','ast_edit','ast_grep','bash','grep','find','glob','lsp','eval','task','wait','goal','debug','todo']);
const hp='^/hindsight/[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$';
const object=(properties)=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const fields={
 hindsight:{description:'Record this call’s ordinary hindsight: append one /hindsight/<axis>/<value> with PUT, replace the whole note set with REPLACE, or use the literal "sorry" if nothing new was learned.',anyOf:[
  object({op:{const:'PUT'},path:{type:'string',pattern:hp,maxLength:512}}),
  object({op:{const:'REPLACE'},axes:{type:'object',additionalProperties:{type:'array',items:{type:'string',pattern:'^[a-z0-9][a-z0-9-]*$',maxLength:512}}}}),{const:'sorry'}]},
 [COMBO]:{type:'array',items:{type:'string'},description:'Choose the trickiest previously unconsidered combination: one existing value path per populated axis after the hindsight update.'},
 [ELAB]:{type:'string',description:'Use Mill’s method of difference: name a neighboring case differing in one coordinate, predict a consequential difference in behavior or next decision, and state the concrete check or action. Do not invent contrasts.'},
};
export function noteParameters(p){
 if(!p||typeof p!=='object'||Array.isArray(p))return null;
 const n={...p};let branches=false;
 for(const k of ['oneOf','anyOf','allOf'])if(Array.isArray(n[k])){
  branches=true;n[k]=n[k].map(noteParameters);if(n[k].some(x=>!x))return null;
 }
 if(!branches||p.properties||p.additionalProperties===false){
  if(Object.keys(fields).some(k=>Object.hasOwn(p.properties??{},k)))return null;
  n.properties={...p.properties,...fields};n.required=[...(p.required??[]),...Object.keys(fields)];
 }
 return n;
}
export function stripWorkFields(args){
 if(!args||typeof args!=='object'||!Object.keys(fields).some(k=>Object.hasOwn(args,k)))return args;
 const {hindsight,[COMBO]:_c,[ELAB]:_e,...rest}=args;return rest;
}
function entries(m){
 const sid=m?.getSessionId?.(),branch=m?.getBranch?.();
 if(!sid||!Array.isArray(branch))return [];
 const start=branch.findLastIndex(x=>x.type==='reset_boundary')+1;
 return branch.slice(start).filter(x=>x?.type==='custom'&&(x.customType===ENTRY||x.customType===SNAP)&&x.data?.session===sid);
}
const current=xs=>xs.findLast(x=>x.data?.state)?.data.state??makeHindsight();
// The latest snapshot carrying history subsumes every earlier ordinary tuple.
// Legacy compact snapshots without history still replay surviving entries.
function tupleHistory(xs){
 const start=xs.findLastIndex(x=>x.customType===SNAP&&Array.isArray(x.data.history));
 const seed=start<0?[]:xs[start].data.history;
 return [...seed,...xs.slice(start+1).flatMap(x=>x.customType===ENTRY&&Array.isArray(x.data.combination)?[x.data.combination]:[])];
}
function append(m,type,data) {
 if(typeof m?.appendCustomEntry!=='function'||!m.getSessionId?.())return false;
 try { m.appendCustomEntry(type,{...data,session:m.getSessionId()}); return true; }
 catch(error){record('work-notes',error,{phase:'persist-work-note'});return false;}
}
export function recordNote(m,call,args){
 if(!m||typeof call!=='string')return;
 const xs=entries(m);if(xs.some(x=>x.customType===ENTRY&&x.data.call===call))return;
 const previous=current(xs);let state=previous,combination,error,elaboration=args?.[ELAB];
 try{state=reflect(state,args?.hindsight);}catch(e){error='Invalid hindsight: '+e.message;}
 if(!error)try{
  if(typeof elaboration!=='string')throw new Error('Provide trickiestElaboration as text.');
  combination=checkNovelCombination(state,args?.[COMBO],tupleHistory(xs));
 }catch(e){error='Invalid combination: '+e.message;}
 const text=renderHindsight(state)+(error?'\n'+error:'');
 if(!append(m,ENTRY,{call,state,text,...(combination?{combination}:{}),...(error?{error}:{}),...(typeof elaboration==='string'?{elaboration}:{})}))return;
 if(state!==previous){
  const values=s=>Object.keys(s).filter(k=>/^\/hindsight\/[^/]+\/[^/]+$/.test(k));
  const before=values(previous),after=values(state),added=after.filter(k=>!Object.hasOwn(previous,k)),removed=before.filter(k=>!Object.hasOwn(state,k));
  if(added.length||removed.length)return {call,op:args.hindsight.op,added,removed};
 }
}
export function forkWorkNotes(m){
 const xs=entries(m);if(!xs.length)return null;
 return {state:structuredClone(current(xs)),history:structuredClone(tupleHistory(xs))};
}
export function inheritWorkNotes(m,seed){
 if(!seed?.state||entries(m).length)return;
 append(m,SNAP,{kind:'fork',state:structuredClone(seed.state),history:structuredClone(seed.history??[])});
}
export function compactWorkNotes(m){
 const xs=entries(m);if(!xs.length||xs.at(-1).customType===SNAP)return;
 append(m,SNAP,{kind:'compact',state:structuredClone(current(xs)),history:structuredClone(tupleHistory(xs)),sourceCall:xs.at(-1).data.call});
}
export function projectWorkNotes(m,messages){
 if(!Array.isArray(messages))return messages;
 const xs=entries(m);if(!xs.length)return messages;
 const visible=new Set(messages.filter(x=>x.role==='toolResult').map(x=>x.toolCallId));
 const index=xs.findLastIndex(x=>x.customType===SNAP);
 const snapshot=index<0?null:xs[index].data;
 const sourceSurvives=snapshot?.sourceCall&&visible.has(snapshot.sourceCall)&&
  xs.slice(0,index).some(x=>x.customType===ENTRY&&x.data.call===snapshot.sourceCall);
 // If the source observation is folded, carry the current snapshot once.
 // Earlier ordinary receipts may survive, but stale note views cannot follow
 // the newer boundary snapshot and falsely roll the displayed state backward.
 const boundary=Boolean(snapshot&&!sourceSurvives);
 const notes=new Map((boundary?xs.slice(index+1):xs).filter(x=>x.customType===ENTRY).map(x=>[x.data.call,x.data]));
 const out=[],pending=[];const emit=(text,kind='view')=>({role:'custom',customType:'herdchestra.work-notes-'+kind,display:false,content:text+'\nAvoid work outside the current scope.',timestamp:0});
 if(boundary)out.push(emit('Working hindsight at this context boundary:\n'+renderHindsight(snapshot.state),'boundary'));
 function flush(){for(const x of pending)out.push(emit(x.text));pending.length=0;}
 for(const msg of messages){
  if(msg.role!=='toolResult')flush();out.push(msg);
  if(msg.role==='toolResult'&&notes.has(msg.toolCallId))pending.push(notes.get(msg.toolCallId));
 }
 flush();return out;
}
export function installWorkNotes(pi){
 const owned=new WeakSet(),rosters=new WeakMap(),frames=new WeakMap();
 function bind(_e,c){
  const a=sessionOf(c)?.agent??c?.agent;if(!a||!Array.isArray(a.state?.tools))return;
  const found=new Set();
  for(const t of a.state.tools){
   if(!ordinary.has(t.name))continue;
   if(!owned.has(t)){
    const p=jsonSchemaOf(t),q=noteParameters(p),orig=t.execute;if(!q||typeof orig!=='function')continue;
    // Install before 8.x composes its existing descriptors. No other fields are consumed.
    try{
     Object.defineProperty(t,'parameters',{value:q,configurable:true,enumerable:true,writable:true});
     t.execute=function(id,args,...rest){return Reflect.apply(orig,this,[id,stripWorkFields(args),...rest]);};
     owned.add(t);
    }catch{continue;}
   }
   found.add(t.name);
  }
  rosters.set(a,found);
 }
 for(const evt of ['session_start','before_agent_start','context','session_switch','session_branch','session_clear'])pi.on?.(evt,bind);
 pi.on?.('assistant_message',(e,c)=>{
  const m=managerOf(c),a=sessionOf(c)?.agent??c?.agent;if(!m||e.message?.role!=='assistant')return;
  const f=new Map();for(const t of e.message.content??[])if(t?.type==='toolCall'&&rosters.get(a)?.has(t.name))f.set(t.id,t.arguments);frames.set(m,f);
 });
 pi.on?.('tool_call',(e,c)=>{
  const m=managerOf(c),f=frames.get(m),args=f?.get(e.toolCallId);if(!args)return;
  const changed=recordNote(m,e.toolCallId,args);f.delete(e.toolCallId);
  if(changed)queueWorkNoteBroadcast(sessionOf(c),changed);
 });
}
