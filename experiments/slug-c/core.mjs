const string={type:'string',minLength:1,maxLength:500}, slug={type:'string',pattern:'^[a-z][a-z0-9-]{0,47}$'};
const obj=(props,required=Object.keys(props))=>({type:'object',properties:props,required,additionalProperties:false});
const tag=v=>({type:'string',enum:[v]});
const receipts={type:'array',items:string,minItems:1,maxItems:4};
const evidence=obj({receipt:string,part:{type:'string',enum:['separate','collapse','transfer']},observation:string});
const canonical=o=>Array.isArray(o)?o.map(canonical):o&&typeof o==='object'?Object.fromEntries(Object.keys(o).sort().map(k=>[k,canonical(o[k])])):o;
const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
const pair=obj({left:string,right:string,why:string,receipts});
const proposal={phi:string,separate:pair,collapse:pair,transfer:obj({newCase:string,expected:string})};
const alternative=(op,p,required=Object.keys(p))=>obj({slug,op:tag(op),...p},['slug','op',...required]);
export const schema={anyOf:[
 alternative('expand',proposal),
 {...alternative('revise',{ref:slug,patch:{...obj(proposal,[]),minProperties:1},evidence},['ref']),anyOf:[{required:['patch']},{required:['evidence']}]},
 alternative('contract',{ref:slug,why:string}),
 alternative('quotient',{refs:{type:'array',items:slug,minItems:2,uniqueItems:true},why:string,receipts,...proposal}),
 alternative('split',{ref:slug,why:string,receipts,children:{type:'array',minItems:2,items:obj({slug,...proposal})}})

]};
export const make=()=>({version:1,turns:[],anchors:{},sources:{},axes:{},events:[],folds:[]});
const own=(x,k)=>typeof k==='string'&&Object.hasOwn(x,k);
const okSlug=x=>typeof x==='string'&&/^[a-z][a-z0-9-]{0,47}$/.test(x)&&!['constructor','prototype'].includes(x);
const s=x=>typeof x==='string'&&x.trim().length>0&&x.length<=500;
const keys=(o,k)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(x=>k.includes(x));
const rec=r=>Array.isArray(r)&&r.length>0&&r.length<=4&&r.every(s);
const one=(k,d)=>k==='phi'?s(d):['separate','collapse'].includes(k)?keys(d,['left','right','why','receipts'])&&s(d.left)&&s(d.right)&&s(d.why)&&rec(d.receipts):k==='transfer'?keys(d,['newCase','expected'])&&s(d.newCase)&&s(d.expected):false;
const dd=['phi','separate','collapse','transfer'];
const isActive=(st,k)=>okSlug(k)&&own(st.axes,k)&&st.axes[k].activity==='active';
const newName=(st,k)=>okSlug(k)&&!own(st.anchors,k);
const distinct=x=>new Set(x).size===x.length;
const validDefinition=(st,h)=>dd.every(k=>one(k,h?.[k]))&&['separate','collapse'].every(k=>h[k].receipts.every(r=>own(st.sources,r)));
const observationSet=(st,rs)=>rec(rs)&&distinct(rs)&&rs.every(r=>own(st.sources,r)&&!!st.sources[r]?.call);
const shape=h=>Object.fromEntries(dd.map(k=>[k, structuredClone(h[k])]));
const distinction=h=>[h.phi,h.separate.left,h.separate.right,h.separate.why,h.collapse.left,h.collapse.right,h.collapse.why,h.transfer.newCase,h.transfer.expected].map(v=>v.trim().toLowerCase()).join('\0');
function addAxis(st,k,def,t,extra=[]){st.anchors[k]={turn:t,axis:k};st.axes[k]={status:'provisional',activity:'active',used:[...new Set([...def.separate.receipts,...def.collapse.receipts,...extra])],evidence:[],versions:[shape(def)]};}
// An axis is a model's hypothesis. A string labelled "receipt" is not a verifier verdict.
export function check(s0,h){
 if(!h||!okSlug(h.slug))return 'invalid hindsight slug';
 const d=h.op==='revise'?h.patch:h;
 for(const field of ['separate','collapse'])if(d?.[field]&&(!rec(d[field].receipts)||d[field].receipts.some(r=>!own(s0.sources,r))))return 'cite available instructions (task) or an earlier completed receipt (rN.M)';
 if(h.op==='quotient'||h.op==='split'){
  if(!newName(s0,h.slug)||!s(h.why)||!observationSet(s0,h.receipts))return 'a fresh slug, reason and prior observed tool receipts are required';
  if(h.op==='quotient'){
   if(!keys(h,['slug','op','refs','why','receipts',...dd])||!Array.isArray(h.refs)||h.refs.length<2||!distinct(h.refs)||!h.refs.every(k=>isActive(s0,k))||!validDefinition(s0,h))return 'quotient needs two distinct active axes and a complete new axis grounded in evidence';
  } else {
   const cs=h.children;
   if(!keys(h,['slug','op','ref','why','receipts','children'])||!isActive(s0,h.ref)||!Array.isArray(cs)||cs.length<2||!cs.every(c=>keys(c,['slug',...dd])&&newName(s0,c.slug)&&validDefinition(s0,c))||!distinct([h.slug,...cs.map(c=>c.slug)])||!distinct(cs.map(distinction)))return 'split needs one active axis and distinct, complete, newly named children (not copies of the same distinction)';
  }
  return null;
 }
 if(h.op==='expand'){
  if(!keys(h,['op','slug',...dd])||!dd.every(k=>one(k,h[k])))return 'expand requires phi, separation, collapse and transfer';
  return own(s0.anchors,h.slug)?'slug already has an anchor; revise its axis':null;
 }
 if(!['revise','contract'].includes(h.op)||!okSlug(h.ref)||!own(s0.axes,h.ref)||s0.axes[h.ref].activity!=='active')return 'unknown or inactive logical axis';
 if(!keys(h,h.op==='revise'?['op','slug','ref','patch','evidence']:h.op==='contract'?['op','slug','ref','why']:['op','slug','ref']))return 'unexpected field';
 if(own(s0.anchors,h.slug)&&s0.anchors[h.slug].axis!==h.ref)return 'this slug anchors a different axis';
 if(h.op==='revise'&&h.patch!==undefined&&(!keys(h.patch,dd)||!Object.keys(h.patch).length||!Object.entries(h.patch).every(([k,d])=>one(k,d))))return 'invalid structured revision';
 if(h.op==='revise'){
  const axis=s0.axes[h.ref],p=h.patch,e=h.evidence;
  const changed=!!p&&Object.entries(p).some(([k,v])=>!same(axis.versions.at(-1)[k],v));
  if(e&&(!keys(e,['receipt','part','observation'])||!['separate','collapse','transfer'].includes(e.part)||!s(e.observation)||!s0.sources[e.receipt]?.call||axis.used.includes(e.receipt)))return 'additional evidence must cite a previously uncredited, completed tool receipt for this axis';
  if(!changed&&!e)return 'revision must change the axis or contribute a new receipt';
 }
 if(h.op==='contract'&&!s(h.why))return 'contracting an active axis needs a reason';
 return null;
}
export function accept(s0,h,t,call){
 const problem=check(s0,h);if(problem)return problem;
 if(h.op==='quotient'||h.op==='split'){
  // All controls and all child definitions are checked before any state mutation.
  const inputs=h.op==='quotient'?h.refs:[h.ref],outputs=h.op==='quotient'?[h]:h.children,targets=outputs.map(o=>o.slug);
  for(const old of inputs){const a=s0.axes[old];a.activity='retired';a.successors=[...targets];}
  if(h.op==='split')s0.anchors[h.slug]={turn:t,axis:null};
  for(const o of outputs){addAxis(s0,o.slug,o,t,h.receipts);s0.axes[o.slug].origins=[...inputs];}
  s0.events.push({turn:t,call,h:structuredClone(h)});return null;
 }
 const id=h.op==='expand'?h.slug:h.ref;
 if(!own(s0.anchors,h.slug))s0.anchors[h.slug]={turn:t,axis:id};
 if(h.op==='expand')addAxis(s0,id,h,t);
 const axis=s0.axes[id];
 if(h.op==='revise'){
  if(h.patch){const v={...structuredClone(axis.versions.at(-1)),...structuredClone(h.patch)};if(!same(v,axis.versions.at(-1)))axis.versions.push(v);for(const r of [...(h.patch.separate?.receipts??[]),...(h.patch.collapse?.receipts??[])])if(!axis.used.includes(r))axis.used.push(r);}
  if(h.evidence){if(!axis.used.includes(h.evidence.receipt))axis.used.push(h.evidence.receipt);axis.evidence.push({turn:t,...structuredClone(h.evidence)});}
 }
 if(h.op==='contract')axis.activity='contracted';
 s0.events.push({turn:t,call,h:structuredClone(h)});return null;
}
export const calls=m=>Array.isArray(m?.content)?m.content.filter(b=>b.type==='toolCall'):[];
export const key=m=>JSON.stringify([m?.timestamp??null,calls(m).map(x=>x.id)]);
export function anchor(s0,slug){
 if(!okSlug(slug)||!own(s0.anchors,slug))return {problem:'No completed anchor with that slug in this session.'};
 const n=s0.anchors[slug].turn;if(s0.folds.some(f=>f.delivery?.state!=='not-applied'&&n>=f.from&&n<=f.through))return {problem:'This anchor is already inside a replaced interval.'};return {n};
}
export function measure(s0,raw,from,through,before,certify,mgr){
 if(typeof certify!=='function')return null;
 const begin=raw.findIndex(m=>m.role==='assistant'&&key(m)===s0.turns[from]?.key);if(begin<0)return null;
 let j=begin;
 for(let t=from;t<=through;t++){
  const m=raw[j],turn=s0.turns[t];if(m?.role!=='assistant'||key(m)!==turn?.key)return null;
  const ids=calls(m).map(x=>x.id);if(!ids.length||new Set(ids).size!==ids.length)return null;
  const rs=raw.slice(j+1,j+1+ids.length);
  if(rs.length!==ids.length||rs.some(r=>r.role!=='toolResult'||r.isError||!ids.includes(r.toolCallId))||new Set(rs.map(r=>r.toolCallId)).size!==ids.length||certify(m,rs,mgr)!==true)return null;
  j+=1+ids.length;
 }
 if(raw[j]?.role!=='assistant'||key(raw[j])!==before)return null;return [begin,j];
}
export function project(s0,raw,certify,mgr){
 const o=raw.slice();
 for(const f of s0.folds){if(f.delivery?.state==='not-applied')continue;const pos=measure(s0,o,f.from,f.through,f.before,certify,mgr);if(!pos)continue;
  const [i,j]=pos,p=o[i];o.splice(i,j-i,{role:'assistant',api:p.api,provider:p.provider,model:p.model,usage:p.usage,timestamp:p.timestamp,stopReason:'stop',content:[{type:'text',text:'Revised working record from '+f.slug+': '+f.text}]});
 }
 return o;
}
