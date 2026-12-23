import {sampleFromText} from './phi.mjs';
export function sampleLabel(x){
 const type=typeof x==='string'?'text':Array.isArray(x)?'JSON array':x===null?'null':typeof x==='object'?'JSON object':typeof x;
 const value=typeof x==='string'?JSON.stringify(x.slice(0,100)):JSON.stringify(x);
 return type+' '+String(value).replace(/\s+/g,' ').slice(0,120);
}
export function receiptSample(row){return !row?'original receipt unavailable':row.truncated?'truncated receipt (full sample unavailable)':sampleLabel(sampleFromText(row.text));}
// A surprise is pending automatically. reframe files a conclusion, never a request to begin work.
const parts=['phi','separate','collapse','transfer'];
export function activeScopeIds(s){
 return [...new Set([...(s.review?.ids??[]),...Object.keys(s.investigations).filter(id=>s.investigations[id].phase==='investigating')])];
}
export function openIds(s){
 return [...new Set([...activeScopeIds(s),...s.pending.filter(p=>p.type==='surprise').map(p=>p.id)])];
}
export function researchOrigin(s,id){
 if(typeof id!=='string')return null;
 const ids=openIds(s);
 if(ids.includes(id))return id;
 const linked=s.review?.support?.[id];
 if(ids.includes(linked))return linked;
 return ids.find(origin=>s.investigations[origin]?.evidence?.includes(id))??null;
}
export function attachReading(s,origin,row){
 if(row.replayed)return;
 if(s.review?.ids.includes(origin)) (s.review.support??={})[row.id]=origin;
 const w=s.investigations[origin];
 if(w?.phase==='investigating'&&!w.evidence.includes(row.id))w.evidence.push(row.id);
}
// Keep the other surprises open; legacy worksheets and their drafts remain readable.
export function finishReview(s,origin,record){
 const old=s.review,w=s.investigations[origin];
 const links=Object.entries(old?.support??{}).filter(([,id])=>id===origin).map(([receiptId])=>receiptId);
 if(w){w.phase=record.result==='reframed'?'axis-proposed':'closed';if(record.axis)w.axisId=record.axis;
  for(const id of links)if(!w.evidence.includes(id))w.evidence.push(id);if(record.finding)w.finding={...record.finding};}
 s.reviewHistory.push({ids:[origin],selected:origin,evidence:[...new Set([...(w?.evidence??[]),...links])],...(old?.ids.includes(origin)?{attempts:old.attempts??0,...(old.probeCredit!==undefined?{probeCredit:old.probeCredit,probeUsed:!!old.probeUsed}:{})}:{}),...record});
 if(s.reviewHistory.length>128)s.reviewHistory.shift();
 if(old?.ids.includes(origin)){old.ids=old.ids.filter(id=>id!==origin);for(const id of links)delete old.support[id];if(!old.ids.length)s.review=null;}
 s.pending=s.pending.filter(p=>!(p.type==='surprise'&&p.id===origin));
}
const textField=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.length<=max;
export function closeLocal(s,origin,f){
 if(!f||!['local','instrument','limit'].includes(f.kind)||!textField(f.conclusion,500)||!textField(f.quote,500))
  throw Error('give a local, instrument, or limit finding with a bounded conclusion and exact nonempty quote');
 const row=s.receipts.find(r=>r.id===f.receiptId);
 if(!row||row.replayed||row.truncated||Number(row.id.slice(1))<Number(origin.slice(1)))throw Error('cite an available complete real receipt from the original surprise or a later measurement');
 if(row.id!==origin&&s.review?.support?.[row.id]!==origin&&!s.investigations[origin]?.evidence?.includes(row.id))
  throw Error('this follow-up receipt is not linked to this surprise; take the relevant measurement with reviewProbeFor');
 if(f.kind==='local'&&row.id===origin)throw Error('a claim of local resolution needs a follow-up receipt; the original contrast alone does not demonstrate a fix');
 // A failed measurement can establish a limit of the instrument, never success of the product.
 if(!row.valid&&f.kind!=='instrument')throw Error('only an instrument finding may cite a failed measurement');
 const observed=row.valid?[row.text,typeof row.observed==='number'?String(row.observed):null]:[row.reason];
 if(!observed.some(v=>typeof v==='string'&&v.includes(f.quote)))throw Error('the quoted observation is absent from that receipt');
 const finding={kind:f.kind,conclusion:f.conclusion.trim(),receiptId:row.id,quote:f.quote};
 finishReview(s,origin,{result:'closed-local',finding});
 return {ok:true,finding,text:`${origin} closed (${f.kind}), citing ${row.id}: ${JSON.stringify(f.quote)}. Local interpretation: ${finding.conclusion}. No general axis, transfer, or score awarded.`};
}
export function showWork(w){
 return {id:w.id,phase:w.phase,expected:w.expected,observed:w.observed,openQuestion:w.question,
  tentativeConjecture:w.conjectures?.at(-1)??null,candidatePhi:w.draft.phi??null,candidateReading:w.reading??null,recorded:parts.filter(k=>w.draft[k]!==undefined),evidence:w.evidence.slice(-12),axisId:w.axisId??null};
}
