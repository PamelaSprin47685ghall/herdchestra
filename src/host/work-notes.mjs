// Model-facing ordinary work-note metadata. This adapter does not perform native
// tool work; it decorates tools already supplied by the session and forwards them.
import { record } from './diagnostics.mjs';
import { workTreeRef } from './work-note-tree-binding.mjs';
import { projectTreeFeed, sharedSnapshotOf } from './work-note-tree-feed.mjs';
import { managerOf, sessionOf, jsonSchemaOf } from './adapter.mjs';
import { makeHindsight, reflect, renderHindsight, checkNovelCombination } from '../core/domain/work-hindsight.mjs';

export const ENTRY='herdchestra.work-notes.v1', SNAP='herdchestra.work-notes-snapshot.v1';
export const COMBO='trickiestUnconsideredCombination', ELAB='trickiestElaboration';
// Host-owned projection proofs, never accepted from a tool argument.
const localViews=new WeakMap(), projected=new WeakMap(), providerBases=new WeakMap();
const BATCH='herdchestra.work-note-request-basis.v1';
const ordinary=new Set(['read','write','edit','ast_edit','ast_grep','bash','grep','find','glob','lsp','eval','task','wait','goal','debug','todo']);
const hp='^/hindsight/[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$';
const object=(properties)=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const fields={
 hindsight:{description:'Update the single hindsight space shared by this task tree: append one /hindsight/<axis>/<value> with PUT, replace the whole tree’s note set with REPLACE, or use the literal "sorry" if nothing new was learned. A concurrent REPLACE wins over an unseen PUT; add again only if the new shared view warrants it.',anyOf:[
  object({op:{const:'PUT'},path:{type:'string',pattern:hp,maxLength:512}}),
  object({op:{const:'REPLACE'},axes:{type:'object',additionalProperties:{type:'array',items:{type:'string',pattern:'^[a-z0-9][a-z0-9-]*$',maxLength:512}}}}),{const:'sorry'}]},
 [COMBO]:{type:'array',items:{type:'string'},description:'The trickiest previously unconsidered combination, one existing value path per axis after hindsight.'},
 [ELAB]:{type:'string',description:'Use Mill’s method of difference: name a neighboring case differing in one coordinate, predict a consequential difference in behavior or in your next decision, and say which concrete check or action this motivates. If no neighbor exists, state what meaningful distinction you need to discover. Do not invent contrasts. As in Pólya’s lunar parallelogram, name the actual task observation that would distinguish the neighboring cases.'},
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
function append(m,type,data) {
 if(typeof m?.appendCustomEntry!=='function'||!m.getSessionId?.())return false;
 try { m.appendCustomEntry(type,{...data,session:m.getSessionId()}); return true; }
 catch(error){record('work-notes',error,{phase:'persist-work-note'});return false;}
}
function reduceNote(head,args,baseRevision) {
 let state=head.state,combination,error;const elaboration=args?.[ELAB];
 let mutationOutcome='invalid',acceptedReplace=false;
 try{
  const op=args?.hindsight, proposed=reflect(state,op); // Also validate a superseded PUT.
  if(op?.op==='PUT' && baseRevision<head.lastReplaceRevision)mutationOutcome='superseded';
  else {state=proposed;acceptedReplace=op?.op==='REPLACE';mutationOutcome=acceptedReplace?'replace':op?.op==='PUT'?'put':'unchanged';}
 }catch(e){error='Invalid hindsight: '+e.message;}
 if(!error)try{
  if(typeof elaboration!=='string')throw new Error('Provide trickiestElaboration as text.');
  combination=checkNovelCombination(state,args?.[COMBO],head.history);
 }catch(e){error='Invalid combination: '+e.message;}
 const values=s=>Object.keys(s).filter(k=>/^\/hindsight\/[^/]+\/[^/]+$/.test(k));
 const added=values(state).filter(k=>!Object.hasOwn(head.state,k)),removed=values(head.state).filter(k=>!Object.hasOwn(state,k));
 return {state,baseRevision,mutationOutcome,acceptedReplace,history:combination?[...head.history,combination]:head.history,combination,error,elaboration,
  notice:acceptedReplace||added.length||removed.length?{op:args.hindsight.op,added,removed}:null};
}
export function recordNote(m,call,args,baseRevision=0){
 const ref=workTreeRef(m);if(!ref||typeof call!=='string'||!call)return;
 const source=m.getSessionId();
 let commit;
 try{commit=ref.store.transact(source,call,head=>reduceNote(head,args,Number.isSafeInteger(baseRevision)&&baseRevision>=0&&baseRevision<=head.revision?baseRevision:0));}
 catch(error){record('work-notes',error,{phase:'tree-commit'});return;}
 if(!commit.applied)return;
 const {revision,submittedAt,state,combination,error,elaboration}=commit;
 // A session receipt describes its actual committed version; it is not a
 // writeable copy of the authority. Broadcast comes only from the commit log.
 const superseded=commit.mutationOutcome==='superseded'?'\nPUT not added: a concurrent REPLACE won. The view above is current at this commit.':'';
 const text=renderHindsight(state)+'\nG2 r'+revision+' · '+source+' · '+submittedAt+superseded+(error?'\n'+error:'');
 append(m,ENTRY,{call,source,revision,submittedAt,baseRevision:commit.baseRevision,mutationOutcome:commit.mutationOutcome,state,text,...(combination?{combination}:{}),...(error?{error}:{}),...(typeof elaboration==='string'?{elaboration}:{})});
 return commit;
}
export function forkWorkNotes(m){
 const ref=workTreeRef(m);if(!ref)return null;
 const head=ref.store.read();return head.revision?head:null;
}
export function inheritWorkNotes(m){
 const head=forkWorkNotes(m);if(!head||entries(m).length)return;
 append(m,SNAP,{...head,kind:'fork'});
}
export function compactWorkNotes(m){
 const head=forkWorkNotes(m);if(!head)return;
 const tail=entries(m).at(-1);if(tail?.customType===SNAP&&tail.data.revision===head.revision)return;
 append(m,SNAP,{...head,kind:'compact',sourceCall:head.source===m.getSessionId()?head.call:null});
}
export function presentWorkNotes(m,messages){
 const ref=workTreeRef(m);if(!ref||!Array.isArray(messages))return messages;
 const source=projectWorkNotes(m,messages);let output=source;
 try {
  const view=projectTreeFeed(m,source,ref.store);output=view.messages;
  if(view.error)record('work-notes',view.error,{phase:'tree-feed'});
 }catch(error){record('work-notes',error,{phase:'tree-feed'});}
 // Only full ordinary note snapshots actually in the projected messages can
 // count as observations. The cursor or database may already be much newer.
 const candidates=[];
 for(const message of output){
  const revision=localViews.get(message)??sharedSnapshotOf(message,m.getSessionId());
  if(Number.isSafeInteger(revision)&&revision>0)candidates.push({revision,text:message.content});
 }
 projected.set(m,{sid:m.getSessionId(),candidates:candidates.sort((a,b)=>b.revision-a.revision)});
 return output;
}

// Inspect only the text blocks representing an already projected ordinary
// snapshot on this request; never store the provider payload. When a provider
// omits history, only an actually included snapshot can advance the watermark.
export function captureWorkNoteRequest(m,payload){
 if(!m)return 0;
 const plan=projected.get(m),sid=m.getSessionId?.();let baseRevision=0;
 if(plan?.sid===sid&&plan.candidates.length){
  const messages=payload?.messages??payload?.input??payload?.contents;
  if(Array.isArray(messages)){
   const texts=[];
   for(const msg of messages){
    if(msg?.role!=='user')continue;
    const blocks=msg.content??msg.parts;
    if(typeof blocks==='string')texts.push(blocks);
    else if(Array.isArray(blocks))for(const b of blocks){if(typeof b?.text==='string')texts.push(b.text);}
   }
   for(const c of plan.candidates){if(texts.some(t=>t.includes(c.text))){baseRevision=c.revision;break;}}
  }
 }
 providerBases.set(m,{sid,baseRevision});return baseRevision;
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
 const out=[],pending=[];const emit=(text,revision,kind='view')=>{const message={role:'custom',customType:'herdchestra.work-notes-'+kind,display:false,content:text,timestamp:0};localViews.set(message,revision);return message;};
 if(boundary)out.push(emit('Working hindsight at this context boundary:\n'+renderHindsight(snapshot.state)+'\nG2 r'+snapshot.revision,snapshot.revision,'boundary'));
 function flush(){for(const x of pending)out.push(emit(x.text,x.revision));pending.length=0;}
 for(const msg of messages){
  if(msg.role!=='toolResult')flush();out.push(msg);
  if(msg.role==='toolResult'&&notes.has(msg.toolCallId))pending.push(notes.get(msg.toolCallId));
 }
 flush();return out;
}
export function installWorkNotes(pi){
 const owned=new WeakSet(),rosters=new WeakMap(),frames=new WeakMap();
 function frame(m){
  const sid=m.getSessionId?.();let f=frames.get(m);if(f?.sid===sid&&f)return f;
  f={sid,calls:new Map(),bases:new Map()};
  for(const row of m.getBranch?.()??[]){
   const d=row?.data;if(row.customType!==BATCH||d?.session!==sid||!Number.isSafeInteger(d.baseRevision)||d.baseRevision<0)continue;
   for(const id of d.calls??[])if(typeof id==='string'&&!f.bases.has(id))f.bases.set(id,d.baseRevision);
  }
  frames.set(m,f);return f;
 }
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
 pi.on?.('before_provider_request',(e,c)=>{captureWorkNoteRequest(managerOf(c),e?.payload);});
 pi.on?.('assistant_message',(e,c)=>{
  const m=managerOf(c),a=sessionOf(c)?.agent??c?.agent;if(!m||e.message?.role!=='assistant')return;
  const current=providerBases.get(m),baseRevision=current?.sid===m.getSessionId?.()?current.baseRevision:0;
  // All calls of one response were planned against the same view. Pin by
  // call ID now, not at execution time when another agent may have committed.
  const f=frame(m),fresh=[];
  for(const t of e.message.content??[]){
   if(t?.type!=='toolCall'||!rosters.get(a)?.has(t.name)||typeof t.id!=='string')continue;
   if(!f.bases.has(t.id)){f.bases.set(t.id,baseRevision);fresh.push(t.id);}
   f.calls.set(t.id,{args:t.arguments,baseRevision:f.bases.get(t.id)});
  }
  if(fresh.length)append(m,BATCH,{baseRevision,calls:fresh});
 });
 pi.on?.('tool_call',(e,c)=>{
  const m=managerOf(c);if(!m)return;
  const f=frame(m),id=e.toolCallId;
  // A native resume may dispatch a pending call without a new generation.
  // Never replace a recorded batch basis with the live head on replay.
  const item=f.calls.get(id)??(f.bases.has(id)&&e.input?{args:e.input,baseRevision:f.bases.get(id)}:null);
  if(!item)return;
  recordNote(m,id,item.args,item.baseRevision);f.calls.delete(id);
 });
}
