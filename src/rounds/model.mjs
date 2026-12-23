// Append-only accounting for complete provider replies, not individual tool calls.
const bounded = (x, max=2000) => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
const control = new Set(['axis','amend']);
export const callsOf = m => (m?.content ?? []).filter(x => x.type === 'toolCall');
export const wordsOf = m => (m?.content ?? []).filter(x=>x.type==='text').map(x=>x.text).join('\n').trim();
export const fresh = arm => ({v:1,arm,phase:'work',next:1,latest:null,scope:null,seen:{},beats:{},revisions:[],axes:{},axisEvents:[],events:[],delivery:null,protocolHolds:0});
export const AMEND_COPY='When the previous ordinary beat can be condensed, an amend earns a leaner working context. Discard the scaffolding; keep the theorem. Do not cling to the previous beat. Replace it with the corrected understanding and the facts that still matter.';
export function guidance(s,userKey=null) {
 if(s.phase==='axis')return 'You are in an AXIS SCOPE. This is a focused opportunity to turn the latest evidence into something worth carrying forward. What distinction does the evidence reveal? Call axis(text, ref?) to carry it back to the work. A guess is not a verified discovery.';
 if(s.handoff&&s.handoff.userKey===userKey)return s.delivery?'Answer the user with the settled result: '+s.delivery:'Answer the user now if the request is satisfied. Use a tool only if the request itself still needs work.';
 return '';
}
export function protocol(s){
 return AMEND_COPY+' '+(s.arm==='A'?'Find the useful distinction. If the preceding work beat took a wrong turn, use amend(text, axis=false) to replace its working account, not its real effects. Set axis:true to explore a distinction after amending. Without an amendment you enter AXIS SCOPE.'
 : 'Find the useful distinction. On ordinary calls amend is required: specify {text,axis:false} to correct the preceding work beat, or metoo. In a batch put the correction on one call and metoo on the others. All metoo enters AXIS SCOPE; axis:true enters it after amending.');
}
export function amendments(arm,calls) {
 const values=calls.flatMap(c=>arm==='A'?(c.name==='amend'?[c.arguments]:[]):(!control.has(c.name)?[c.arguments?.amend]:[]));
 return values.filter(x=>x&&typeof x==='object'&&bounded(x.text)&&(x.axis===undefined||typeof x.axis==='boolean')).map(x=>({text:x.text.trim(),axis:x.axis===true}));
}
export function advance(s,{id,message,successfulControls=[],ordinaryNames=[],executed,userKey=null,controlOnlyIds=[]}){
 if(!id||Object.hasOwn(s.seen,id))return false;
 if(!message||message.role!=='assistant'||['error','aborted'].includes(message.stopReason))return false;
 const calls=callsOf(message), words=wordsOf(message), work=calls.filter(c=>ordinaryNames.includes(c.name)&&!controlOnlyIds.includes(c.id)), ok=new Set(successfulControls);
 // The response that exits scope is already settled. One natural terminal delivery
 // of that SAME user request is transport, not another productive beat. Never
 // exempt an initial reply, a further tool call, or the next user's request.
 const handoff=s.handoff&&s.handoff.userKey===userKey;
 if(s.phase==='work'&&!calls.length&&words&&handoff&&(message.stopReason==='stop'||(s.delivery&&words===s.delivery))){
  s.events.push({id,kind:'delivered'});s.seen[id]=true;s.delivery=null;s.handoff=null;s.protocolHolds=0;return true;
 }
 // OMP can place a real control callback behind its bash builtin. The live
 // adapter supplies only accepted callbacks, in outer assistant-call order.
 const controls=executed??calls.filter(c=>control.has(c.name)&&ok.has(c.id));
 const eid='R'+s.next++, from=s.phase;let kind,chosen=null;
 const enter=()=>{s.phase='axis';s.scope={origin:eid,finalDraft:!calls.length&&words?words:null};};
 if(from==='axis'){
  const entry=controls.filter(c=>c.name==='axis'&&bounded(c.arguments?.text)).at(-1);
  if(!entry)kind='scope-continues';
  else{
   const a=entry.arguments;
   const ref=typeof a.ref==='string'?a.ref.trim():'';
   // An explicit ID denotes a previous working distinction. Unknown ID is not a new discovery.
   const same=s.axes[ref]??Object.values(s.axes).find(x=>x.text===a.text.trim());
   const key=same?.id??'X'+(Object.keys(s.axes).length+1);
   if(!same)s.axes[key]={id:key,text:a.text.trim(),status:'recorded',origin:eid};
   s.axisEvents.push({round:eid,scope:s.scope?.origin,ref:key,text:a.text.trim(),basis:a.basis?.slice(0,1000)??null,fresh:!same});
   kind='scope-exit';s.phase='work';
   s.delivery=bounded(a.final,12000)?a.final.trim():(s.scope?.finalDraft??null);s.scope=null;s.sealed=true;s.handoff={userKey};
  }
 }else{
  const list=amendments(s.arm,s.arm==='B'?work:controls);
  chosen=list.at(-1)??null;
  s.delivery=null;s.handoff=null;s.sealed=false;
  if(chosen&&s.latest){
    s.revisions.push({round:eid,target:s.latest,text:chosen.text});kind='amended';
    if(chosen.axis)enter();else{s.sealed=true;s.handoff={userKey};}
  }else{kind=chosen?'no-previous-work':'no-amend';enter();}
  if(work.length||(words&&!controls.length)){s.beats[eid]={id:eid,callIds:work.map(c=>c.id),allIds:calls.map(c=>c.id),stamp:message.timestamp??null};s.latest=eid;}
 }
 s.events.push({id,round:eid,kind});s.seen[id]=true;
 if(kind!=='scope-continues')s.protocolHolds=0;
 return true;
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
