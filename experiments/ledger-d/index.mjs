import {make,apply,reflect,schema,hindsightSchema,renderHindsight,checkNovelCombination,renderExploration} from './core.mjs';
const J='herd-ledger-d-v1', V='herd-ledger-d-snapshot-v1', E='herd-ledger-d-invalid-hindsight-v1';
export const methodology = 'One ledger, two books. For /todo, organize future work into phases and small independently verifiable tasks; mark completed tasks done, do not delete them merely because they are finished. For /hindsight, organize past learning into axes (meaningful distinctions) and values (observed cases on that axis); use meaningful axis and value slugs to name what you learned, what cases can be treated alike, and what the distinction contributes. Use multiple orthogonal axes to open up the problem space. Recall Alfred Korzybski\'s map–territory distinction and Zhuangzi\'s fish-trap parable. The map is not the territory. Let your axes partition the problem itself, not your investigation of it. Distinguish cases whose actual answers or behavior differ, rather than sources of evidence, stages of work, or states of knowledge. Avoid Ryle\'s category mistake: correctness is a verdict, not an axis. Partition the conditions that explain the verdict, not the verdict itself. Each axis is a coordinate and its values are alternatives, not sub-axes. Both books have at most two levels below the book root. Hindsight axes contain one or more values. Do not inflate the product with synonyms, cosmetic labels, or labels that never change your understanding. Choose contrasting values whose difference matters for the problem, prediction, or verification. prefer 3+ mece genuinely distinct values over an oversimplified binary split. Recall Ashby’s Law of Requisite Variety: your model of the problem must be rich enough to account for the variety of its behavior. Preserve consequential distinctions rather than prematurely collapsing them. The ledger reads either book with GET. For /todo, PUT creates/replaces a node without changing its children; DELETE removes a subtree. DIM, MERGE and SPLIT are atomic lists of PUT/DELETE operations for /todo. A path is a meaningful slug, not an evidence number. Every ordinary work call requires hindsight: {op:"PUT",path:"/hindsight/<axis>/<value>"} appends a value, creating its axis if absent. Existing values are unchanged. Alternatively, {op:"REPLACE",axes:{"axis":["value","another-value"]}} atomically replaces the whole hindsight note set; include every axis and value you intend to retain. An empty object clears all hindsight notes. Empty arrays denote absent axes. If you genuinely learned nothing new, say sorry by providing the literal string \"sorry\"; the current hindsight remains unchanged. Also provide trickiestUnconsideredCombination: after the hindsight change, choose one existing value path from each populated axis which together form the trickiest combination you have not considered before. Repeated combinations are invalid. If every legal tuple has been considered, hindsight has not opened the problem space sufficiently; seek consequential new distinctions rather than inventing empty axes. If a legal tuple cannot occur in the domain, explain why. With no axes the single legal combination is []. Each product snapshot shows the state immediately after that call\'s hindsight update, before the ordinary tool action. Use trickiestElaboration to articulate the contrast and the next concrete action via Mill’s method of difference, as described in the field; be honest if no new tuple exists.' + `

The Zen Parable of the Finger Pointing at the Moon: can you see the Moon with the naked eye here and now? The chart is Korzybski’s map, not the sky; once it helps you find the Moon, let it go like Zhuangzi’s fish trap. Looking, testing and feeling confident tell us about the observer’s work, not what the Moon is doing. In Ryle’s terms, “visible” is the verdict. What conditions could change that verdict?

Ashby’s Law of Requisite Variety has teeth here. A full Moon above the local skyline on a clear night is usually visible. Keep it full: below the skyline in clear skies it is hidden by the ground; above the skyline behind opaque cloud it is hidden by cloud. Keep the sky clear and the Moon above the skyline: a new Moon is ordinarily unseen, unlike a full Moon. Even a crescent seen at twilight may wash out against daylight at a comparable altitude. Phase alone cannot explain this; neither can weather alone. In your task, find the orthogonal axes needed to explain real differences in behavior. Keep the distinctions that change the answer, not the stages by which you checked it.

Make the alternatives within each axis mutually exclusive and collectively exhaustive for the cases at hand. On the sight line, distinguish clear, translucent and opaque: a thin veil may hide a faint crescent while leaving a full Moon visible. “Clear or cloudy” loses that prediction. The eight conventional phases are alternatives on one axis; day, twilight and night describe another. A phase can recur under different skies. Do not invent a third bin for a genuinely binary distinction, or assume every coordinate combination can occur: a new Moon high in a dark midnight sky is not a missing sighting.

Find a distinction that does useful work. On clear full-Moon nights, a 6° ridge in the Moon’s direction hides a Moon at 4° altitude, but not at 8°. A 12° Moon behind a 9° ridge belongs with the 8° case: both clear the local skyline. Predict that a 3° Moon clears a 1° ridge; check it. Clearing the ridge does not guarantee a sighting. If the Moon is still unseen, keep the geometry and ask whether all earlier sightings quietly assumed darkness. If thin cloud hides a crescent but not a full Moon, try a half Moon behind thin and then thicker cloud to locate the boundary instead of testing the same pair again.

Use Mill’s method of difference to compare neighboring realizable cases. Pólya’s analogy parallelogram asks: if A has property B, what corresponding property should A′ have? Carry a whole family of observations across: shift clear to thin cloud across phases (G); extrapolate toward thicker cloud (H); mirror a waxing crescent at dusk against a waning crescent at dawn (I); transfer the full Moon’s altitude × cloud grid to a crescent (J); or approach the local skyline (K). Pick a comparison that would settle something. A fourth corner that fails to close can reveal a hidden axis or a broken invariant; analogy suggests, it does not prove.

Treat the Finger Pointing at the Moon example as Wittgenstein’s ladder: once you grasp the method, throw away its lunar coordinates and derive your axes from the actual task.`;
const ordinary=new Set(['read','write','edit','ast_edit','ast_grep','bash','grep','find','glob','lsp','eval','task','wait','goal','debug','ledger']);
const combinationKey="trickiestUnconsideredCombination", elaborationKey="trickiestElaboration";
function augment(p,h,combination){
 if(!p||typeof p!=='object'||p.properties?.hindsight)return null;
 const n={...p};let variants=false;
 for(const k of ['oneOf','anyOf','allOf'])if(Array.isArray(n[k])){variants=true;n[k]=n[k].map(v=>augment(v,h,combination));if(n[k].some(x=>!x))return null;}
 if(!variants||p.properties||p.additionalProperties===false){n.properties={...p.properties,hindsight:h,[combinationKey]:combination,[elaborationKey]:{type:'string',description:'Use Mill’s method of difference: name a neighboring case differing in one coordinate, predict a consequential difference in behavior or in your next decision, and say which concrete check or action this motivates. If no neighbor exists, state what meaningful distinction you need to discover. Do not invent contrasts. As in Pólya’s lunar parallelogram, name the actual task observation that would distinguish the neighboring cases.'}};n.required=[...(p.required??[]),'hindsight',combinationKey,elaborationKey];}
 return n;
}
export function activateD(pi) {
 const z=pi.zod,parameters=schema(z),hindsight=hindsightSchema(z);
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
  const text=invalid?'\u0000\uFEFFThat was embarrassingly careless. Your hindsight is invalid: '+invalid.data.error+' Do not let this happen again.':renderHindsight(record?.data?.state??current(m))+(warning?'\nThat was embarrassingly careless. Your combination is invalid: '+warning+' Do not let this happen again.':'');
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
    const {i:_note,...data}=args;const op=parameters.parse(data),m=ctx.sessionManager,s=current(m);
    if(op.op!=='GET'&&(op.sub??[op]).some(x=>!x.path.startsWith('/todo/')))throw new Error('Use hindsight metadata to update hindsight; ledger mutations address /todo only.');
    const out=apply(s,op);
    if(out.state!==s)save(m,out.state);
    return result(JSON.stringify(out.view));
   }catch(e){return result(e.message,true);}
  }
 });
}
export default activateD;
