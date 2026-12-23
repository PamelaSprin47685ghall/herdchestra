// The normal provider path has no receipt attesting its actual request body.
// Only an opt-in business receiver can attest a digest computed on what reached it.
import {createHash} from 'node:crypto';
import {calls,key} from './core.mjs';
const canon=x=>Array.isArray(x)?x.map(canon):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canon(x[k])])):x;
export const digest=payload=>createHash('sha256').update(JSON.stringify(canon(payload))).digest('hex');
const content=m=>typeof m?.content==='string'?m.content:Array.isArray(m?.content)?m.content.filter(x=>x.type==='text').map(x=>x.text).join(''):null;
const wireCalls=m=>(m?.tool_calls??[]).map(x=>x.id);
export function appearsAtOrigin(st,f,wire,raw){
 if(!Array.isArray(wire))return false;
 const notes=wire.map((m,i)=>m.role==='assistant'&&!wireCalls(m).length&&content(m)==='Revised working record from '+f.slug+': '+f.text?i:-1).filter(i=>i>=0);
 if(notes.length!==1)return false;
 const oldIds=new Set(),prose=new Set(),returned=new Set();
 for(const t of st.turns.slice(f.from,f.through+1)){
  const i=raw.findIndex(m=>m.role==='assistant'&&key(m)===t.key);if(i<0)return false;const m=raw[i];for(const k of calls(m))oldIds.add(k.id);
  for(const b of m.content??[])if(b.type==='text'&&b.text.trim())prose.add(b.text);
  for(const r of raw.slice(i+1,i+1+calls(m).length))if(r.role==='toolResult'&&content(r))returned.add(content(r));
 }
 const after=raw.find(m=>m.role==='assistant'&&key(m)===f.before);
 if(!after||wire[notes[0]+1]?.role!=='assistant'||JSON.stringify(wireCalls(wire[notes[0]+1]))!==JSON.stringify(calls(after).map(x=>x.id)))return false;
 return wire.every((m,i)=>i===notes[0]||(!oldIds.has(m.tool_call_id)&&!wireCalls(m).some(id=>oldIds.has(id))&&!(m.role==='assistant'&&prose.has(content(m)))&&!(m.role==='tool'&&returned.has(content(m)))));
}
export function originalsRemain(st,f,wire,raw){
 if(!Array.isArray(wire))return false;
 const callsSeen=new Set(wire.flatMap(wireCalls)),rs=new Set(wire.filter(m=>m.role==='tool').map(m=>m.tool_call_id));
 return st.turns.slice(f.from,f.through+1).every(t=>{const m=raw.find(m=>m.role==='assistant'&&key(m)===t.key);return m&&calls(m).length&&calls(m).every(c=>callsSeen.has(c.id)&&rs.has(c.id));});
}
// Give the model one host receipt at the next normal opportunity; do not generate
// an extra request or revise an old tool result. It remains at a fixed boundary on replay.
export function receiptView(st,messages){
 const notes=st.deliveryNotices??[];if(!notes.length)return messages;
 const o=[];for(let i=0;i<messages.length;i++){
  const m=messages[i];o.push(m);if(m.role!=='assistant')continue;
  const rows=notes.filter(x=>x.after===key(m));if(!rows.length)continue;
  const ids=new Set(calls(m).map(x=>x.id));let j=i+1;
  while(j<messages.length&&messages[j].role==='toolResult'&&ids.delete(messages[j].toolCallId))j++;if(ids.size)continue;
  o.push(...messages.slice(i+1,j));i=j-1;
  for(const n of rows)o.push({role:'custom',customType:'slug-c-delivery-receipt',display:true,content:'amend('+n.slug+'): '+({verified:'verified in the request actually received; the old work interval was replaced at its original position.','not-applied':'not applied: the receiver still got the original interval. No replacement is claimed.',unverified:'unverified: the receiving side did not attest the replacement. Do not treat this as successful.'}[n.state]),timestamp:0});
 }return o;
}
