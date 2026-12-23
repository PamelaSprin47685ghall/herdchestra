import { AsyncLocalStorage } from 'node:async_hooks';
import { fresh, restore, settle, reframe, takeSteer, receipt, axisView, axisAction, retainReceipts, showWork } from './ledger.mjs';
import { validateBet, matchesTransferBand, OPS, comparisons, isObject } from './predicates.mjs';
import { BET_DESCRIPTION, REFRAME_DESCRIPTION, scopeLine } from './wording.mjs';
import { openIds, activeScopeIds } from './research.mjs';
import { stable } from './phi.mjs';
const TYPE='herd-clean-break-transition-v1', NOTE='herd-clean-break-coach-v1';
const FIELD='herdBet';
const CONTROLS=new Set(['goal','task','yield','wait','todo','ask','reframe','herdReview','report_issue']);
// Preparation tools produce mutation receipts, not observations of the resulting
// behavior. Leave both descriptor and execution native: nothing to settle.
const PREPARATION_TOOLS=new Set(['write','edit','ast_edit']);
const NESTED=new AsyncLocalStorage();
const EXPECT={type:'object',additionalProperties:false,required:['op','value'],properties:{op:{type:'string',enum:OPS},value:{anyOf:[{type:'string',maxLength:512},{type:'number'}]},cmp:{type:'string',enum:comparisons},flags:{type:'string',maxLength:3}}};
const BET={type:'object',description:BET_DESCRIPTION,required:['assertH0','k'],additionalProperties:false,properties:{assertH0:EXPECT,k:{type:'integer',minimum:0,maximum:9,description:'Belief that H0 will match: 0 least likely, 9 most likely. Supply an integer; fixed bin midpoints are used for scoring.'},axes:{type:'array',items:{type:'string'},maxItems:4},transferOf:{type:'string',description:'Axis ID of the new real test promised by reframe, if this call is that transfer.'},reviewProbeFor:{type:'string',description:'Link a measured probe to a pending surprise or an explicitly open axis investigation. It does not by itself prove a candidate.'}}};
// Hide retired inputs in newly rendered views without rewriting historical receipts.
const currentView = value => {if(!value)return value;const {ifRejected: retired,...rest}=value;return rest;};
function errorResult(text){return {isError:true,content:[{type:'text',text}],details:{code:'HERD_CLEAN_INVALID'}};}
function schemaOf(tool){let p=tool.parameters;if(typeof p==='function'&&typeof p.toJsonSchema==='function'){try{p=p.toJsonSchema({target:'draft-2020-12',fallback:v=>v.base});}catch{return null;}}return isObject(p)?p:null;}
function owns(s){return isObject(s)&&(Object.hasOwn(s.properties??{},FIELD)||(s.required??[]).includes(FIELD)||['allOf','anyOf','oneOf'].some(k=>Array.isArray(s[k])&&s[k].some(owns)));}
function withBet(s){const out={...s};let branched=false;for(const k of ['anyOf','oneOf','allOf'])if(Array.isArray(s[k])){branched=true;out[k]=s[k].map(withBet);}if(!branched||s.properties||s.additionalProperties===false){out.properties={...s.properties,[FIELD]:BET};out.required=[...(s.required??[]),FIELD];}return out;}
function fromBranch(manager){
 let branch=[];try{branch=manager?.getBranch?.()??[];}catch{}
 let last=null;const receipts=[];
 for(const e of branch){if(e?.type!=='custom'||e.customType!==TYPE||e.data?.state?.v!==1)continue;
  if(e.data.receipt)receipts.push(e.data.receipt);last=e.data.state;}
 const state=last?restore({...last,receipts:[]}):fresh();
 // Older snapshots stored receipt events but no settled-ID map. Rebuild the
 // compact replay index even for observations outside the display window.
 for(const row of receipts)if(typeof row.callId==='string' && row.callId.length)
  state.settledCallIds[JSON.stringify([row.tool,row.callId])]??=row.id;
 state.receipts=retainReceipts(state,receipts);return state;
}
function snapshot(state){const {receipts:ignored,...persisted}=state;return structuredClone(persisted);}
function persist(manager,state,row){if(typeof manager?.appendCustomEntry!=='function')return false;try{manager.appendCustomEntry(TYPE,{state:snapshot(state),...(row&&!row.replayed?{receipt:structuredClone(row)}:{})});return true;}catch(e){console.error(`Clean-break persistence failed: ${e.message}`);return false;}}
function appendResult(result,line){if(!result||typeof result!=='object'||!Array.isArray(result.content))return result;return {...result,content:[...result.content,{type:'text',text:line}]};}
function makeResolver(pi){const managerSessions=new WeakMap();const proto=pi?.pi?.AgentSession?.prototype;const d=proto&&Object.getOwnPropertyDescriptor(proto,'extensionRunner');if(d?.get){Object.defineProperty(proto,'extensionRunner',{...d,get(){const out=d.get.call(this);if(this.sessionManager)managerSessions.set(this.sessionManager,this);return out;}});}return ctx=>ctx?.session?.agent?ctx.session:managerSessions.get(ctx?.sessionManager)??null;}
function normalizeRef(ref){if(ref?.kind==='observed')return {kind:'observed',receiptId:ref.receiptId};if(ref?.kind==='hypothetical')return {kind:'hypothetical',value:JSON.parse(ref.valueJson)};throw Error('reference must name a real receipt or explicit hypothetical JSON');}
function reframeInput(args){
 const out={...args};
 if(args.separate)out.separate={ref:normalizeRef(args.separate.ref)};
 if(args.collapse)out.collapse={u:normalizeRef(args.collapse.u),v:normalizeRef(args.collapse.v),sameOutcomeBecause:args.collapse.sameOutcomeBecause};
 if(args.transfer)out.transfer={...args.transfer,wNew:normalizeRef(args.transfer.wNew)};
 return out;
}
export function activate(pi){
 const resolve=makeResolver(pi), states=new WeakMap(), installed=new WeakSet(), patched=new WeakMap();
 function owner(ctx){const s=resolve(ctx);if(!s?.sessionManager||!s.agent)return null;return s;}
 function current(s){const manager=s.sessionManager;let o=states.get(manager);const id=manager.getSessionId?.();if(!o||o.id!==id){o={id,state:fromBranch(manager)};states.set(manager,o);}return o.state;}
 function attach(s){const agent=s.agent,manager=s.sessionManager;if(installed.has(agent))return; if(typeof agent.addBeforeModelCallHook!=='function')throw Error('Herd clean-break: missing before-model hook');
  agent.addBeforeModelCallHook((signal,context)=>{if(signal?.aborted)return;const state=current(s);if(!Array.isArray(context?.messages)||!state.pending.length)return;const retained=state.pending.slice(),oldReview=structuredClone(state.review);const text=takeSteer(state);if(!text)return;const message={role:'custom',customType:NOTE,content:text,display:true,attribution:'agent',timestamp:Date.now()};try{manager.appendMessage(message);}catch(e){state.pending.unshift(...retained);state.review=oldReview;console.error(`Clean-break coach persistence failed: ${e.message}`);return;}const live=agent.state?.messages;if(Array.isArray(live)&&Object.isExtensible(live))live.push(message);if(live!==context.messages)context.messages=[...context.messages,message];persist(manager,state);});installed.add(agent);
 }
 function wrap(tool,s){if(!tool||CONTROLS.has(tool.name)||PREPARATION_TOOLS.has(tool.name)||typeof tool.execute!=='function')return;const existing=patched.get(tool);if(existing){existing.owner=s;return;}const schema=schemaOf(tool);if(!schema||owns(schema)||(schema.type&&schema.type!=='object'))return;
  const original=tool.execute, record={owner:s};const wrapped=async function(callId,args,signal,onUpdate,ctx){
   // Nested host invocations remain native. No new tool access or approvals.
   if(NESTED.getStore()||ctx?.parentToolCallId||ctx?.toolCall?.parentToolCallId){const nested=isObject(args)?{...args}:args;if(isObject(nested))delete nested[FIELD];return original.call(this,callId,nested,signal,onUpdate,ctx);}
   const contextOwner=owner(ctx)??record.owner, state=current(contextOwner), manager=contextOwner.sessionManager;
   const bet=args?.[FIELD], validation=validateBet(bet);if(validation)return errorResult(`Before a tool experiment: ${validation}.`);
   const scope=activeScopeIds(state);
   if(scope.length&&!scope.includes(bet.reviewProbeFor))return errorResult(scopeLine(scope));
   if(!scope.length&&bet.reviewProbeFor)return errorResult('No active review scope; omit reviewProbeFor and measure normally.');
   if(bet.transferOf && (!state.transfer||bet.transferOf!==state.transfer.axisId||stable(bet.assertH0)!==stable(state.transfer.assertH0)||!matchesTransferBand(state.transfer,bet.k)))return errorResult('transferOf must match the pending axis, H0 and integer belief level k (for an older exact-p pledge, use its containing decile).');
   if((bet.axes??[]).some(id=>!state.activeIds.includes(id)))return errorResult('herdBet.axes references an unknown or parked representation; use an active axis ID or wake it in herdReview.');
   const frozen=structuredClone(bet);const {[FIELD]:ignored,...native}=args;let result;
   try{result=await NESTED.run(true,()=>original.call(this,callId,native,signal,onUpdate,ctx));}catch(e){const row=settle(state,{tool:tool.name,callId,bet:frozen,error:e});persist(manager,state,row);throw e;}
   const row=settle(state,{tool:tool.name,callId,bet:frozen,result});const durable=persist(manager,state,row);return appendResult(result,[receipt(row,frozen),scopeLine(activeScopeIds(state))].filter(Boolean).join('\n')+(durable?'':'\n[Clean-break] Ledger persistence unavailable; native action completed, do not repeat it solely for this warning.'));
  };
  const old=Object.getOwnPropertyDescriptor(tool,'parameters');try{Object.defineProperty(tool,'parameters',{value:withBet(schema),enumerable:true,writable:true,configurable:true});tool.execute=wrapped;if(tool.execute!==wrapped)throw Error('execute is immutable');patched.set(tool,record);}catch(e){try{if(old)Object.defineProperty(tool,'parameters',old);else delete tool.parameters;}catch{};console.error(`Herd clean-break: unable to instrument ${tool.name}: ${e.message}`);}
 }
 function bind(_event,ctx){const s=owner(ctx);if(!s)return;attach(s);const roster=s.agent?.state?.tools;if(Array.isArray(roster))for(const t of roster)wrap(t,s);}
 for(const event of ['session_start','before_agent_start','context'])pi.on(event,bind);
 for(const event of ['session_switch','session_branch','session_clear'])pi.on(event,(_e,ctx)=>{const s=owner(ctx);if(s){states.delete(s.sessionManager);bind(_e,ctx);}});
 pi.on('tool_call',(event,ctx)=>{if(event.toolName==='goal'&&event.input?.op==='complete'){const s=owner(ctx);if(s){const ids=openIds(current(s));if(ids.length)return {block:true,reason:scopeLine(ids)+' Goal completion waits for evidence.'};}}});
 const z=pi.zod;
 const pred=z.object({op:z.enum(OPS),value:z.union([z.string(),z.number()]),cmp:z.enum(comparisons).optional(),flags:z.string().optional()});
 const reference=z.object({kind:z.enum(['observed','hypothetical']),receiptId:z.string().optional(),valueJson:z.string().optional()});
 const transfer=z.object({wNew:reference,assertH0:pred,k:z.number().int().min(0).max(9)}).strict().describe(BET_DESCRIPTION);
 pi.registerTool({name:'reframe',label:'Rewarded reframe',description:REFRAME_DESCRIPTION,parameters:z.object({badId:z.string(),finding:z.object({kind:z.enum(['local','instrument','limit']),receiptId:z.string(),quote:z.string(),conclusion:z.string()}).strict().optional(),phi:z.string().optional(),separate:z.object({ref:reference}).optional(),collapse:z.object({u:reference,v:reference,sameOutcomeBecause:z.string()}).optional(),transfer:transfer.optional(),retired:z.string().optional(),supersede:z.string().optional()}),async execute(_id,args,_signal,_update,ctx){const s=owner(ctx);if(!s)return errorResult('No active session for reframe');let proposed;try{proposed=reframeInput(args);}catch(e){return errorResult(e.message);}const state=current(s);const result=reframe(state,proposed);persist(s.sessionManager,state);const text=[result.text,scopeLine(activeScopeIds(state))].filter(Boolean).join('\n');if(!result.ok)return errorResult(text);return {content:[{type:'text',text}],details:result.finding?{finding:result.finding}:{axis:result.axis,transfer:result.transfer}};}});
 pi.registerTool({name:'herdReview',label:'Prediction ledger',description:'Read the prediction ledger; no experiment, score, or change of permissions. Optionally park, wake or explicitly replace an axis. A pending transfer must first be tested or explicitly marked untested. Each verdict describes one prediction, not the truth of an entire axis.',parameters:z.object({action:z.object({op:z.enum(['park','wake','replace']),id:z.string(),withId:z.string().optional(),reason:z.string(),untested:z.boolean().optional()}).optional()}),async execute(_id,args,_sig,_upd,ctx){
  const session=owner(ctx);if(!session)return errorResult('No active session');const st=current(session);
  if(args?.action){const applied=axisAction(st,args.action);if(!applied.ok)return errorResult(applied.text);if(!persist(session.sessionManager,st))return errorResult('Axis working set changed in memory, but persistence failed; inspect before retry.');}
  const summary=a=>{const v=axisView(st,a.id);return {id:a.id,phi:a.phi,activity:v.activity,status:v.status,latestPrediction:v.lastPrediction?{status:v.lastPrediction.status,receiptId:v.lastPrediction.receiptId,reason:v.lastPrediction.reason}:null};};
  const investigations=Object.values(st.investigations).filter(w=>w.phase==='investigating');
  const result={pendingReviewIds:openIds(st),recentClosures:st.reviewHistory.filter(r=>r.result==='closed-local'||r.result==='reframed').slice(-6),openInvestigationCount:investigations.length,recentInvestigations:investigations.slice(-6).map(showWork),valid:st.valid,invalid:st.invalid,brier:st.valid?st.brier/st.valid:null,combo:st.combo,axes:st.axes.filter(a=>st.activeIds.includes(a.id)).map(summary),parkedCount:st.axes.length-st.activeIds.length,recentlyParked:st.axes.filter(a=>!st.activeIds.includes(a.id)).slice(-8).map(summary),transfer:currentView(st.transfer),receipts:st.receipts.slice(-12).map(({text,...m})=>currentView(m))};
  return {content:[{type:'text',text:JSON.stringify(result,null,2)}],details:result};}});

 return {version:'clean-break',resolve,states};
}
