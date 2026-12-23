import { createHash } from 'node:crypto';
import { validateBet, probabilityForBand, matchesTransferBand, testAssertion, resultText, invalidReason, score, fmtAssertion } from './predicates.mjs';
import { evaluatePhi, sampleFromText, stable } from './phi.mjs';
import { surpriseFact, scopeLine, GROUP_REFRAME_GUIDANCE, settlementText, lowInfoText } from './wording.mjs';
import { axisFields, restoreAxes, axisView, finishTransfer, registerAxis } from './axes.mjs';
import { activeScopeIds, researchOrigin, finishReview, closeLocal, attachReading, sampleLabel, receiptSample } from './research.mjs';
export {showWork} from './research.mjs';
export { axisAction, axisView } from './axes.mjs';
export const SURPRISE_BITS=2, DRY_LIMIT=3;
const hash=x=>createHash('sha256').update(stable(x)).digest('hex').slice(0,20);
const compact=s=>String(s??'').replace(/\s+/g,' ').slice(0,180);
const equal=(a,b)=>stable(a)===stable(b);
export function fresh(){return {v:1,next:1,valid:0,invalid:0,brier:0,recent:[],receipts:[],settledCallIds:{},signatures:[],...axisFields(),pairs:[],combo:{active:false,hits:0,dry:0,discoveries:[]},pending:[],transfer:null,review:null,reviewHistory:[],investigations:{}};}
export function restore(raw){if(raw?.v!==1||!Array.isArray(raw.receipts)||!Array.isArray(raw.axes)||!Array.isArray(raw.pending))return fresh();const copy=structuredClone(raw),state={...fresh(),...copy};restoreAxes(state,copy);return state;}
function trim(a,n){if(a.length>n)a.splice(0,a.length-n);}
function pushPrompt(state,type,text,extra={}){state.pending.push({type,text,...extra});}
function addRecent(state,row){state.recent.push(row);trim(state.recent,20);}
const normalizedText=s=>String(s??'').replace(/\s+/g,' ').trim();
// A bounded display window must not evict an unresolved review's own witnesses.
export function retainReceipts(state, rows) {
 const ids=new Set([...(state.review?.ids??[]),...Object.keys(state.review?.support??{}),
  ...(state.pending??[]).filter(p=>p.type==='surprise').map(p=>p.id)]);
 if(state.transfer){const a=state.axes.find(a=>a.id===state.transfer.axisId);if(a){
  ids.add(a.badId);ids.add(a.originBadId);
  for(const r of a.witnessRefs??[])if(r.kind==='observed')ids.add(r.receiptId);
 }}
 for(const w of Object.values(state.investigations))if(w.phase==='investigating'){ids.add(w.id);ids.add(w.draft.badId);for(const n of w.evidence)ids.add(n);}
 const floor=rows.length-128;
 return rows.filter((r,i)=>i>=floor||ids.has(r.id));
}
function callKey(tool,callId){return typeof callId==='string'&&callId.length?JSON.stringify([tool,callId]):null;}
function remember(state,record){const key=callKey(record.tool,record.callId);if(key)state.settledCallIds[key]=record.id;state.receipts.push(record);if(state.receipts.length>128)state.receipts=retainReceipts(state,state.receipts);}
export function settle(state,{tool,callId,bet,result,error}){
 const key=callKey(tool,callId), prior=key&&(state.settledCallIds[key]??state.receipts.find(r=>r.tool===tool&&r.callId===callId)?.id);
 if(prior)return {id:prior,tool,callId,replayed:true,valid:false,reason:'already settled; replay is not new evidence'};
 const bad=validateBet(bet);if(bad)throw Error(bad);
 const {k}=bet,p=probabilityForBand(k);
 const id=`B${state.next++}`, text=resultText(result);
 const invalid=invalidReason(result,error);const measured=invalid?{valid:false,reason:invalid}:testAssertion(bet.assertH0,result);
 if(!measured.valid){state.invalid++;const row={id,tool,callId,valid:false,reason:measured.reason,k,p,assertH0:bet.assertH0};remember(state,row);if(bet.reviewProbeFor)attachReading(state,bet.reviewProbeFor,row);return row;}
 const metrics=score(p,measured.truth);state.valid++;state.brier+=metrics.brier;
 // Deduplicate predicate-level evidence, not arbitrary banners/timing in result strings.
 const signature=hash({tool,outcome:measured.truth,assert:bet.assertH0,observed:measured.observed});
 const novel=!state.signatures.includes(signature);const strong=metrics.surprise+1e-10>=SURPRISE_BITS;
 if(strong&&novel){state.signatures.push(signature);trim(state.signatures,1024);}
 const row={id,tool,callId,valid:true,k,p,assertH0:bet.assertH0,truth:measured.truth,observed:measured.observed,...metrics,strong,novel,signature,text:(text??'').slice(0,65536),truncated:(text?.length??0)>65536};
 remember(state,row);if(bet.reviewProbeFor)attachReading(state,bet.reviewProbeFor,row);addRecent(state,{id,entropy:metrics.entropy,brier:metrics.brier,truth:row.truth,k:row.k,p:row.p});
 let transferred=null;
 if(state.transfer && bet.transferOf===state.transfer.axisId && equal(state.transfer.assertH0,bet.assertH0) && matchesTransferBand(state.transfer,k)){
  const axis=state.axes.find(x=>x.id===state.transfer.axisId);
  if(axis){
   let status='unmeasured',actualPhi,reason;
   try {
    if(row.truncated)throw Error('sample truncated');
    const actualSample=sampleFromText(row.text);actualPhi=evaluatePhi(axis.phi,actualSample);
    if(state.transfer.priorSamples.includes(hash(actualSample)))reason='training sample repeated; transfer not independently tested';
    else status=row.truth&&equal(actualPhi,state.transfer.expectedPhi)?'supported':'challenged';
   }catch(e){reason=String(e.message??e).slice(0,160);}
   finishTransfer(state,{status,actualPhi,receiptId:id,outcome:row.truth,observationK:k,observationP:p,reason});
   transferred=axis.id;
  }
 }
 if(strong&&novel){
  if(!state.combo.active)state.combo={active:true,hits:0,dry:0,discoveries:[]};state.combo.hits++;state.combo.dry=0;state.combo.discoveries.push(id);trim(state.combo.discoveries,64);
  const axisIds=[...new Set(bet.axes??[])].filter(x=>(state.activeIds.includes(x)&&axisView(state,x)?.status==='supported')).sort();let cross=false;const measuredAxes=[];if(text!==null&&!row.truncated){const sample=sampleFromText(text);for(const id of axisIds){try{measuredAxes.push([id,evaluatePhi(state.axes.find(a=>a.id===id).phi,sample)]);}catch{}}}
  for(let i=0;i<measuredAxes.length;i++)for(let j=i+1;j<measuredAxes.length;j++){const pair=`${measuredAxes[i][0]}×${measuredAxes[j][0]}:${hash([measuredAxes[i][1],measuredAxes[j][1]])}`;if(!state.pairs.includes(pair)){state.pairs.push(pair);cross=true;}}trim(state.pairs,256);
  pushPrompt(state,'surprise',surpriseFact({id,bits:metrics.surprise,matched:row.truth,combo:state.combo.hits,cross})+' Receipt sample: '+receiptSample(row),{id,bits:metrics.surprise});
 }else if(state.combo.active && row.truth && metrics.entropy>=.8 && !transferred){
  state.combo.dry++;if(state.combo.dry>=DRY_LIMIT){const discoveries=state.combo.discoveries.slice();state.combo={active:false,hits:0,dry:0,discoveries:[]};pushPrompt(state,'settlement',settlementText({discoveries,dry:DRY_LIMIT}));}
 }
 if(transferred){const axis=axisView(state,transferred);pushPrompt(state,'transfer',`Transfer ${transferred}: ${axis?.status??'unmeasured'}; predicted phi=${JSON.stringify(axis?.expectedPhi)}, observed phi=${JSON.stringify(axis?.transferPhi)}; H0 ${row.truth?'matched':'rejected'}. Preserve this distinction; a single observation is not general proof.`);}
 const last=state.recent.slice(-5);if(last.length===5&&last.every(x=>x.entropy<.3)&&state.valid%5===0)pushPrompt(state,'low-info',lowInfoText({unexpected:last.filter(r=>(r.p>.5&&!r.truth)||(r.p<.5&&r.truth)).length,count:last.length}));
 trim(state.pending,32);return row;
}
function sample(state,ref){if(!ref||typeof ref!=='object')throw Error('reference object required');if(ref.kind==='observed'){const r=state.receipts.find(x=>x.id===ref.receiptId&&x.valid);if(!r||r.truncated)throw Error('observed reference requires an available complete receipt');return sampleFromText(r.text);}if(ref.kind==='hypothetical'&&Object.hasOwn(ref,'value')){if(stable(ref.value).length>4096)throw Error('hypothetical sample too large');return ref.value;}throw Error('reference must be observed receipt or explicit hypothetical sample');}
export function reframe(state,input){
 try{
 if(!input||typeof input!=='object')throw Error('reframe object required');
 const origin=researchOrigin(state,input.badId);if(!origin)throw Error('choose an unresolved surprise or one of its linked receipts');
 if(input.openQuestion!==undefined||input.conjecture!==undefined)throw Error('questions and drafts do not close a review');
 const parts=['phi','separate','collapse','transfer'];
 if(input.finding!==undefined){if(parts.some(k=>input[k]!==undefined))throw Error('choose either a local finding or one complete axis');return closeLocal(state,origin,input.finding);}
 if(!parts.every(k=>input[k]!==undefined))throw Error('an axis requires phi, separate, collapse and transfer together');
 if(typeof input.collapse?.sameOutcomeBecause!=='string'||!input.collapse.sameOutcomeBecause.trim())throw Error('state why the two collapse examples have the same outcome');
 const linked=origin!==input.badId?origin:null;
 const bad=state.receipts.find(x=>x.id===input.badId&&x.valid&&(x.strong||Boolean(linked)));if(!bad||bad.truncated)throw Error('badId must point to a complete actual surprise or an explicitly linked real probe');
 const badValue=sampleFromText(bad.text), ref=sample(state,input.separate?.ref), u=sample(state,input.collapse?.u),v=sample(state,input.collapse?.v),w=sample(state,input.transfer?.wNew);
 if(equal(u,v))throw Error('collapse needs two distinct samples');if([badValue,ref,u,v].some(x=>equal(w,x)))throw Error('transfer needs a new sample');
 const phi=input.phi,labels=['observed','reference','collapse.u','collapse.v','transfer'],values=[badValue,ref,u,v,w].map((x,i)=>{
  try{return evaluatePhi(phi,x);}catch(e){throw Error(`${labels[i]} sample is ${sampleLabel(x)}: ${e.message}. x is the whole sample; fields require an actual JSON object.`);}
 });
 if(equal(values[0],values[1]))throw Error(`separate failed: observed and reference both map to ${JSON.stringify(values[0])}; inputs ${sampleLabel(badValue)} vs ${sampleLabel(ref)}`);
 if(!equal(values[2],values[3]))throw Error(`collapse failed: u maps to ${JSON.stringify(values[2])}, v maps to ${JSON.stringify(values[3])}`);
 const err=validateBet(input.transfer);if(err)throw Error(err);const transfer={assertH0:input.transfer.assertH0,k:input.transfer.k,p:probabilityForBand(input.transfer.k)};if(state.transfer&&!(typeof input.supersede==='string'&&input.supersede.trim()))throw Error('complete the pending transfer or explicitly record why it is no longer useful');
 // Distinct references and numeric separation are only structural checks;
 // hypothetical examples, and the proposed equivalence itself, are not external evidence.
 const sig=hash({phi,bad:bad.signature,ref:input.separate?.ref,u:input.collapse?.u,v:input.collapse?.v});if(state.axes.some(a=>a.signature===sig))throw Error('same representation and witnesses already recorded');
 const id=`A${state.next++}`;
 const witnesses=[input.separate.ref,input.collapse.u,input.collapse.v,input.transfer.wNew];
 const axis={id,phi,signature:sig,badId:bad.id,originBadId:linked??bad.id,values,
  witnessRefs:witnesses,collapseReason:compact(input.collapse.sameOutcomeBecause),
  hypothetical:witnesses.some(x=>x.kind==='hypothetical'),retired:compact(input.retired)};
 if(state.transfer)finishTransfer(state,{status:'untested',reason:compact(input.supersede)});
 registerAxis(state,axis);
 state.transfer=structuredClone({axisId:id,...transfer,wNew:input.transfer.wNew,expectedPhi:values[4],priorSamples:[badValue,ref,u,v].map(hash)});
 finishReview(state,origin,{result:'reframed',axis:id});
 return {ok:true,axis:axisView(state,id),transfer:state.transfer,text:`${id}: separation and collapse passed mechanically. Provisional, not proved. Next test the transfer with herdBet.transferOf=${id}: ${fmtAssertion(transfer.assertH0)}, k=${transfer.k} (scored at p=${transfer.p}); predicted phi=${JSON.stringify(values[4])}.`};
 }catch(e){
  return {ok:false,text:`Reframe not closed: ${e.message}. Keep measuring with herdBet.reviewProbeFor set to the surprise ID. Cite real evidence for a bounded finding, or submit the complete axis in one call.`};
 }
}
export function takeSteer(state){if(!state.pending.length)return null;const p=state.pending.splice(0);const surprises=p.filter(x=>x.type==='surprise');if(surprises.length){const ids=surprises.map(x=>x.id);state.review={...state.review,ids:[...new Set([...(state.review?.ids??[]),...ids])],attempts:state.review?.attempts??0,support:state.review?.support??{}};}const last=state.recent.slice(-5),entropy=last.length?last.reduce((a,r)=>a+r.entropy,0)/last.length:0;const top=state.receipts.filter(r=>r.valid&&r.strong&&r.novel).sort((a,b)=>b.surprise-a.surprise).slice(0,5).map(r=>`${r.id} ${r.surprise.toFixed(2)} bits`);return `[Clean-break evidence coach]\n${p.map(x=>x.text).join('\n')}\n${surprises.length?scopeLine(activeScopeIds(state))+' '+GROUP_REFRAME_GUIDANCE+' No probe limit. Do not claim a general rule from a local result.': ''}\nBrier: ${state.valid?(state.brier/state.valid).toFixed(3):'n/a'} (${state.valid} valid; ${state.invalid} invalid); top surprises: ${top.join(', ')||'none'}; recent mean entropy: ${entropy.toFixed(2)} bits.\nThese are observations and strategy guidance, not proof of the complete task.`;}
export function receipt(row,bet){if(row.replayed)return `[BET ${row.id}] Already settled; replay is not new evidence or a new score.`;return row.valid?`[BET ${row.id}] ${fmtAssertion(row.assertH0)}; ${Number.isInteger(row.k)?'k='+row.k+'; ':''}p=${row.p}\n[REAL] ${row.truth?'matched':'rejected'} (${compact(row.observed)}); S=${row.surprise.toFixed(2)} bits; Brier=${row.brier.toFixed(3)}${row.strong?' — surprising':''}${row.strong&&!row.novel?' (duplicate)':''}`:`[BET ${row.id}] ${fmtAssertion(row.assertH0)}; ${Number.isInteger(row.k)?'k='+row.k+'; ':''}p=${row.p}\n[REAL] invalid experiment: ${row.reason}; no score`;}
