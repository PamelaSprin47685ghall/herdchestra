// Account for native response order, not tool execution order.
const bounded=(x,n=2000)=>typeof x==='string'&&x.trim().length>0&&x.length<=n;
export const callsOf=m=>(m?.content??[]).filter(x=>x.type==='toolCall');
export const wordsOf=m=>(m?.content??[]).filter(x=>x.type==='text').map(x=>x.text).join('\n').trim();
export const fresh=arm=>({v:2,arm,workCount:0,next:1,seen:{},latest:null,beats:{},revisions:[],axes:{},axisEvents:[],events:[]});
export function restore(arm,old){
 if(!old||old.arm!==arm)return fresh(arm);if(old.v===2)return {...structuredClone(old),workCount:old.workCount??Object.keys(old.beats??{}).length};
 // Carry ordinary evidence forward; the old journal remains authoritative and
 // unmodified, including its obsolete session-control history.
 const s=fresh(arm);for(const k of ['next','latest','seen','beats','axes','axisEvents','revisions'])if(old[k]!=null)s[k]=structuredClone(old[k]);s.workCount=Object.keys(s.beats).length;return s;
}
export function protocol(s){return 'Capture the interesting distinction now; revise it when the evidence changes. Your first ordinary work reply in this session may omit a finding (metoo). From the second ordinary work reply onward, before tools run, record a provisional axis, amend the previous working account, or do both. Say exactly what is still uncertain. A correction changes the account, not what ran. '+(s.arm==='A'?'Use the peer tools axis(text, basis?, ref?) and amend(text).':'On ordinary tools fill both fields: axis={text,basis?,ref?}, amend={text}, or metoo for a field with no entry. In a batch put each finding once; the last real entry of each kind wins.')+' Answer the user when done.';}
const isControl=(arm,c)=>arm==='A'&&['amend','axis'].includes(c.name);
export function validChoice(s,k,a,direct=false){
 if(!a||typeof a!=='object'||!bounded(a.text))return false;
 const keys=k==='axis'?['text','basis','ref']:k==='amend'?['text']:[];
 if(Object.keys(a).some(x=>!keys.includes(x)&&!(direct&&x==='i')))return false;
 if(k==='amend')return !!s.latest;if(k!=='axis')return false;
 return (a.basis===undefined||(typeof a.basis==='string'&&a.basis.length<=1000))&&(a.ref===undefined||(typeof a.ref==='string'&&Object.hasOwn(s.axes,a.ref)));
}
export function batchDecision(s,calls,annotated){
 const first=s.workCount===0;
 const claimed=calls.some(c=>s.arm==='A'?isControl(s.arm,c)&&validChoice(s,c.name,c.arguments,true):annotated.includes(c.name)&&['amend','axis'].some(k=>validChoice(s,k,c.arguments?.[k])));
 return {first,allowed:first||claimed,ids:new Set(calls.map(c=>c.id)),denied:new Set()};
}
export function advance(s,{id,message,executed=[],ordinaryNames=[],controlOnlyIds=[],deniedIds=[]}){
 if(!id||Object.hasOwn(s.seen,id)||message?.role!=='assistant'||['error','aborted'].includes(message.stopReason))return false;
 const calls=callsOf(message),attempts=calls.filter(c=>!isControl(s.arm,c)&&!controlOnlyIds.includes(c.id)),work=attempts.filter(c=>!deniedIds.includes(c.id));
 const selections={};
 const pick=(k,a)=>{if(validChoice(s,k,a,s.arm==='A'))selections[k]=a;};
 if(s.arm==='A'){for(const c of executed)pick(c.name,c.arguments);}
 else{for(const c of work.filter(c=>ordinaryNames.includes(c.name)))for(const k of ['amend','axis'])pick(k,c.arguments?.[k]);}
 const eid='R'+s.next++, ev={id,round:eid,applied:[]};
 if(selections.amend){
  if(s.latest){s.revisions.push({round:eid,target:s.latest,text:selections.amend.text.trim()});ev.applied.push('amend');}
  else ev.amendStatus='no-previous-work';
 }
 if(selections.axis){
  const a=selections.axis,ref=a.ref?.trim(),text=a.text.trim();
  if(ref&&!Object.hasOwn(s.axes,ref))ev.axisStatus='unknown-reference';
  else{
   const prev=ref?s.axes[ref]:Object.values(s.axes).find(x=>x.text===text);
   const key=prev?.id??'X'+(Object.keys(s.axes).length+1);
   const kind=!prev?'recorded':prev.text===text?'confirmed':'revised';
   s.axes[key]={id:key,text,basis:a.basis?.slice(0,1000)??(kind==='confirmed'?prev?.basis:null)??null,status:'provisional',origin:prev?.origin??eid};
   s.axisEvents.push({round:eid,ref:key,kind,text,basis:s.axes[key].basis});ev.applied.push('axis');ev.axisRef=key;
  }
 }
 const delivery=!calls.length&&message.stopReason==='stop';
 const first=s.workCount===0;
 if(work.length){s.workCount++;s.beats[eid]={id:eid,callIds:work.map(x=>x.id),allIds:calls.map(x=>x.id),stamp:message.timestamp??null};s.latest=eid;}
 ev.compliant=deniedIds.length?false:work.length&&!first?ev.applied.length>0:null;
 if(deniedIds.length)ev.denied=deniedIds;
 ev.kind=deniedIds.length?'work-blocked':work.length?(first&&!ev.applied.length?'first-work':ev.applied.length?'work-recorded':'work-unmarked'):delivery?'delivered':ev.applied.length?'recorded':'no-work';
 s.events.push(ev);s.seen[id]=true;return true;
}
export function project(s,messages,certify){
 const out=messages.slice();
 for(const [target,revision] of new Map(s.revisions.map(r=>[r.target,r]))){
  const beat=s.beats[target];if(!beat?.allIds.length)continue;
  const ix=out.findIndex(m=>m.role==='assistant'&&JSON.stringify(callsOf(m).map(c=>c.id))===JSON.stringify(beat.allIds));
  if(ix<0)continue;
  const end=ix+1+beat.allIds.length,results=out.slice(ix+1,end);
  // Only an exact, host-certified, contiguous ordinary batch is eligible. No guessing
  // from tool names, "successful" status or keyword matching. Unknown content stays.
  if(results.length!==beat.allIds.length||!results.every(m=>m.role==='toolResult'&&!m.isError)||
   new Set(results.map(r=>r.toolCallId)).size!==results.length||!results.every(r=>beat.allIds.includes(r.toolCallId)))continue;
  if(typeof certify!=='function'||certify(out[ix],results)!==true)continue;
  out.splice(ix,end-ix,{role:'custom',customType:'round-amended-business-record',display:true,content:'Revised business working note ('+target+'): '+revision.text,timestamp:out[ix].timestamp??0});
 }
 return out;
}
