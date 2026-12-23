import {make,apply,reflect,schema,renderHindsight,checkNovelCombination,singletonWarning,renderExploration} from './core.mjs';
const J='herd-ledger-d-v1', V='herd-ledger-d-snapshot-v1', E='herd-ledger-d-invalid-hindsight-v1';
export const methodology = 'One ledger, two books. For /todo, organize future work into phases and small independently verifiable tasks; mark completed tasks done, do not delete them merely because they are finished. For /hindsight, organize past learning into axes (meaningful distinctions) and values (observed cases on that axis); state what you learned, what cases can be treated alike, and what the distinction contributes. Use multiple orthogonal axes to open up the problem space. Recall Alfred Korzybski\'s map–territory distinction and Zhuangzi\'s fish-trap parable. The map is not the territory. Let your axes partition the problem itself, not your investigation of it. Distinguish cases whose actual answers or behavior differ, rather than sources of evidence, stages of work, or states of knowledge. Avoid Ryle\'s category mistake: correctness is a verdict, not an axis. Partition the conditions that explain the verdict, not the verdict itself. Each axis is a coordinate and its values are alternatives, not sub-axes. Both books have at most two levels below the book root. Every hindsight axis must contain at least TWO genuinely distinct values. A singleton is not a dimension: it cannot distinguish anything or open a new space. Do not inflate the product with synonyms, cosmetic labels, or labels that never change your understanding. Choose contrasting values whose difference matters for the problem, prediction, or verification. prefer 3+ mece genuinely distinct values over an oversimplified binary split. Apply Occam\'s razor: use as few axes and values as possible without losing consequential distinctions, but probe the resulting compact space densely. Treat exploration as your lower bound and the problem space as your upper bound. Raise the lower bound through consequential exploration; tighten the upper bound through genuine equivalence and simplification. As in the squeeze theorem, strive to make them meet. Recall Klein’s Erlangen Program: classify by invariants. Use MERGE to quotient genuinely equivalent cases; use SPLIT when a counterexample exposes a consequential distinction within a class. Use DIM to create a new dimension atomically with at least two values. Creating a single-valued axis or leaving only one value is invalid; it is retained with corrective feedback so you can repair it. A PUT to a new value path creates its missing parent from the axis slug inside the transaction. Removing all values removes the axis. Split a conflated dimension into sibling axes instead of nesting it. Revisit and reorganize rather than accumulate needless distinctions. A path is a meaningful slug, not an evidence number. GET reads a subtree; PUT creates/replaces a node without changing its children; DELETE removes a subtree. DIM, MERGE and SPLIT are atomic lists of PUT/DELETE operations; explicitly retain useful content in the resulting nodes. The same operations work at all levels of either book. Every ordinary work call requires a hindsight field: use these same mutations on /hindsight to record what previous work taught you. If you genuinely learned nothing new, say sorry by providing the literal string \"sorry\"; the current hindsight remains unchanged. GET is for reading, not hindsight. Also provide trickiestUnconsideredCombination: after the hindsight change, choose one existing value path from each populated axis which together form the trickiest combination you have not considered before. Repeated combinations are invalid. If every legal tuple has been considered, hindsight has not opened the problem space sufficiently; seek consequential new distinctions rather than inventing empty axes. If a legal tuple cannot occur in the domain, explain why. With no axes the single legal combination is []. Each product snapshot shows the state immediately after that call\'s hindsight update, before the ordinary tool action. Use trickiestElaboration to articulate the contrast and the next concrete action via Mill’s method of difference, as described in the field; be honest if no new tuple exists.';
const ordinary=new Set(['read','write','edit','ast_edit','ast_grep','bash','grep','find','glob','lsp','eval','task','wait','goal','debug','ledger']);
const combinationKey="trickiestUnconsideredCombination", elaborationKey="trickiestElaboration";
function augment(p,h,combination){
 if(!p||typeof p!=='object'||p.properties?.hindsight)return null;
 const n={...p};let variants=false;
 for(const k of ['oneOf','anyOf','allOf'])if(Array.isArray(n[k])){variants=true;n[k]=n[k].map(v=>augment(v,h,combination));if(n[k].some(x=>!x))return null;}
 if(!variants||p.properties||p.additionalProperties===false){n.properties={...p.properties,hindsight:h,[combinationKey]:combination,[elaborationKey]:{type:'string',description:'Use Mill’s method of difference: name a neighboring case differing in one coordinate, predict a consequential difference in behavior or in your next decision, and say which concrete check or action this motivates. If no neighbor exists, state what meaningful distinction you need to discover. Do not invent contrasts.'}};n.required=[...(p.required??[]),'hindsight',combinationKey,elaborationKey];}
 return n;
}
export function activateD(pi) {
 const z=pi.zod,parameters=schema(z),hindsight=z.union([schema(z,true),z.literal('sorry')]);
 const h=hindsight.toJsonSchema({target:'draft-2020-12',fallback:v=>v.base});
 const combination={type:'array',items:{type:'string'},description:'The trickiest previously unconsidered combination, one existing value path per axis after hindsight.'};
 const current=m=>{const sid=m.getSessionId();return m.getBranch().findLast(e=>e.type==='custom'&&e.customType===J&&e.data?.session===sid)?.data?.state??make();};
 const save=(m,s,paths,call,combinationError,elaboration,exploration)=>m.appendCustomEntry(J,{session:m.getSessionId(),state:s,...(paths===undefined?{}:{combination:paths}),...(call?{call}:{}),...(combinationError?{combinationError}:{}),...(typeof elaboration==='string'?{elaboration}:{}),...(exploration?{exploration}:{})});
 const sessions=new WeakMap(),patched=new WeakSet(),rosters=new WeakMap(),frames=new WeakMap();
 const proto=pi?.pi?.AgentSession?.prototype,d=proto&&Object.getOwnPropertyDescriptor(proto,'extensionRunner');
 if(d?.get)Object.defineProperty(proto,'extensionRunner',{...d,get(){const out=d.get.call(this);if(this.sessionManager)sessions.set(this.sessionManager,this);return out;}});
 const session=c=>c?.session?.agent?c.session:sessions.get(c?.sessionManager),mgr=c=>session(c)?.sessionManager??c?.sessionManager;

 function bind(_e,c) {
  const a=session(c)?.agent;if(!a)return;const found=[];
  for(const t of a.state?.tools??[]){
   if(!ordinary.has(t.name))continue;
   if(!patched.has(t)){
    let p=t.parameters;if(typeof p==='function'&&typeof p.toJsonSchema==='function')p=p.toJsonSchema({target:'draft-2020-12',fallback:v=>v.base});
    const q=augment(p,h,combination);if(!q||typeof t.execute!=='function')continue;
    const original=t.execute;
    Object.defineProperty(t,'parameters',{value:q,configurable:true,enumerable:true,writable:true});
    t.execute=function(id,args,...rest){const {hindsight,[combinationKey]:_combination,[elaborationKey]:_elaboration,...native}=args;return original.call(this,id,native,...rest);};
    patched.add(t);
   }
   found.push(t.name);
  }rosters.set(a,found);
 }
 for(const evt of ['session_start','before_agent_start','session_switch','session_branch','session_clear'])pi.on(evt,bind);
 pi.on('context',(e,c)=>{bind(e,c);if(!Array.isArray(e.messages))return;
  const m=mgr(c),snapshots=new Map((m?.getBranch?.()??[]).filter(x=>x.type==='custom'&&x.customType===V&&x.data?.session===m.getSessionId()).map(x=>[x.data.call,x.data.text]));
  const messages=[{role:'custom',customType:'ledger-d-methodology',display:false,content:methodology,timestamp:0}];
  let pending=[];
  function flush(){for(const text of pending)messages.push({role:'custom',customType:'ledger-d-view',display:true,content:text,timestamp:0});pending=[];}
  for(const msg of e.messages){
   if(msg.role!=='toolResult')flush();
   messages.push(msg);
   if(msg.role==='toolResult'&&snapshots.has(msg.toolCallId))pending.push(snapshots.get(msg.toolCallId));
  }
  flush();return {messages};
 });
 // A separate immutable application record follows a complete tool-result batch.
 // Native results remain intact, including errors and any host notices.
 pi.on('tool_result',(e,c)=>{
  const m=mgr(c);if(!m||!rosters.get(session(c)?.agent)?.includes(e.toolName)||!e.toolCallId)return;
  if((m.getBranch()??[]).some(x=>x.type==='custom'&&x.customType===V&&x.data?.call===e.toolCallId))return;
  const record=(m.getBranch()??[]).findLast(x=>x.type==='custom'&&x.customType===J&&x.data?.session===m.getSessionId()&&x.data?.call===e.toolCallId);
  const warning=record?.data?.combinationError;
  const invalid=(m.getBranch()??[]).findLast(x=>x.type==='custom'&&x.customType===E&&x.data?.session===m.getSessionId()&&x.data?.call===e.toolCallId);
  const singleton=singletonWarning(record?.data?.state??current(m));
  const text=invalid?'\u0000\uFEFFThat was embarrassingly careless. Your hindsight is invalid: '+invalid.data.error+' Do not let this happen again.':renderHindsight(record?.data?.state??current(m))+(record?.data?.exploration?'\n'+record.data.exploration:'')+(singleton?'\n'+singleton:'')+(warning?'\nThat was embarrassingly careless. Your combination is invalid: '+warning+' Do not let this happen again.':'');
  m.appendCustomEntry(V,{session:m.getSessionId(),call:e.toolCallId,text});
 });
 // Work metadata is validated separately from native execution. Native tool
 // inputs, permissions and results are otherwise unchanged.
 pi.on('assistant_message',(e,c)=>{const m=mgr(c);if(!m||e.message?.role!=='assistant')return;
  const found=rosters.get(session(c)?.agent)??[],frame=new Map();
  for(const call of e.message.content??[])if(call.type==='toolCall'&&found.includes(call.name))frame.set(call.id,{hindsight:call.arguments?.hindsight,combination:call.arguments?.[combinationKey],elaboration:call.arguments?.[elaborationKey]});
  frames.set(m,frame);
 });
 pi.on('tool_call',(e,c)=>{
  if(!rosters.get(session(c)?.agent)?.includes(e.toolName))return;
  const m=mgr(c),frame=frames.get(m),op=frame?.get(e.toolCallId);
  try{
   if(!op)throw new Error('Work-call metadata unavailable.');
   const parsed=hindsight.parse(op.hindsight);
   const next=parsed==='sorry'?current(m):reflect(current(m),parsed);
   // A good retrospective update stands on its own. A wrong prospective
   // coordinate is feedback, not grounds for losing that update.
   let paths,warning;
   const prior=(m.getBranch()??[]).filter(x=>x.type==='custom'&&x.customType===J&&x.data?.session===m.getSessionId()&&Array.isArray(x.data?.combination)).map(x=>x.data.combination);
   try{paths=checkNovelCombination(next,op.combination,prior);}catch(err){warning=err.message;}
   save(m,next,paths,e.toolCallId,warning,op.elaboration,renderExploration(next,paths===undefined?prior:[...prior,paths]));frame.delete(e.toolCallId);
  }catch(err){
   // Bad working notes are feedback only, not a native authorization decision.
   // Preserve the actual operation and keep its own normal validation.
   if(m)m.appendCustomEntry(E,{session:m.getSessionId(),call:e.toolCallId,error:String(err.message).slice(0,600)});
   frame?.delete(e.toolCallId);
  }
 });
 pi.registerTool({
  name:'ledger', label:'Todo & Hindsight',description:methodology,
  parameters, loadMode:'essential',
  async execute(_id,args,_signal,_update,ctx) {
   const result=(text,err=false)=>({...(err?{isError:true}:{}),content:[{type:'text',text}]});
   try{
    const {i:_note,...data}=args;const op=parameters.parse(data),m=ctx.sessionManager,s=current(m),out=apply(s,op);
    if(out.state!==s)save(m,out.state);
    const warning=out.state!==s?singletonWarning(out.state):'';
    return result(JSON.stringify(out.view)+(warning?'\n'+warning:''));
   }catch(e){return result(e.message,true);}
  }
 });
}
export default activateD;
