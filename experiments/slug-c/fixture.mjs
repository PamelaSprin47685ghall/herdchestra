import {readFileSync} from 'node:fs';
const catalog=JSON.parse(readFileSync(new URL('./structure-notebook.json',import.meta.url)));
const norm=o=>Array.isArray(o)?o.map(norm):o&&typeof o==='object'?Object.fromEntries(Object.keys(o).sort().map(k=>[k,norm(o[k])])):o;
const signatures=new Set(Object.values(catalog).map(x=>JSON.stringify(norm(x))));
import {activateC} from './index.mjs';
const source='slug-c-issued-invoice-v1';
const values={ZERO_A:'gross 100 net 100 tax 0',ZERO_B:'gross 200 net 200 tax 0',TAX_C:'gross 200 net 180 tax 20',TAX_D:'gross 300 net 270 tax 30'};
const items=['KEPT0','TARGET1','TARGET2','SIBLING3','LATER4',...Object.keys(values)];
const output=k=>'Invoice receipt '+k+(values[k]?': '+values[k]:'');
function cert(m,rs,mgr){
 // Fault-injection only in the isolated local mock: emulate a receipt unavailable
 // between preparation and serialization. This never changes native tool access.
 if(process.env.C_CASE==='lost-proof'&&mgr?.getBranch?.().some(e=>e.customType==='herd-slug-c-journal-v2'&&e.data?.state?.folds?.length))return false;
 const a=m?.content,cc=a?.filter(b=>b.type==='toolCall')??[],w=mgr?.getBranch?.()??[],sid=mgr?.getSessionId?.();
 if(!sid||!cc.length||a.some(b=>!(b.type==='toolCall'||b.type==='text'&&items.some(k=>b.text.trim()==='Invoice prose '+k))))return false;
 return cc.every(c=>{const arg=c.arguments,k=arg?.item,meta=arg?.axisHindsight,r=rs.find(x=>x.toolCallId===c.id);
  if(!items.includes(k)||c.name!=='fixture_business'||!r||r.isError||r.toolName!==c.name||r.content?.length!==1||r.content[0]?.text!==output(k))return false;
  if(!meta||!Object.keys(arg).every(k=>k==='item'||k==='axisHindsight'))return false;
  // This static test-only notebook has a finite vocabulary for business notes, too.
  if(!signatures.has(JSON.stringify(norm(meta)))){
  if(!['expand','revise'].includes(meta.op)||!['before','first','second','current','after'].includes(meta.slug))return false;
  if(meta.op==='expand'&&(meta.phi!=='invoice quantity'||meta.separate?.left!=='one unit'||meta.separate?.right!=='two units'||meta.separate?.why!=='counts differ'||meta.collapse?.left!=='red label'||meta.collapse?.right!=='blue label'||meta.collapse?.why!=='a label does not set a price'||meta.transfer?.newCase!=='green label'||meta.transfer?.expected!=='price still unspecified'))return false;
  if(meta.op==='revise'&&(meta.ref!=='before'||meta.patch||meta.evidence?.part!=='separate'||meta.evidence?.observation!=='The earlier invoice reports its recorded quantity.'))return false;
  }
  return w.some(e=>e.type==='custom'&&e.customType===source&&e.data?.session===sid&&e.data.call===c.id&&e.data.item===k);
 });
}
export default function(pi){
 // The isolated invoice mock provider computes this header from the actual
 // JSON messages it received. Never treat arbitrary native provider headers
 // as certification; the general extension entry does not install this callback.
 activateC(pi,{certify:cert,receiverDigest:e=>{const h=e.headers?.['x-invoice-working-view-sha256'];return /^[a-f0-9]{64}$/.test(h??'')?h:null;}});
 pi.registerTool({name:'fixture_business',label:'Synthetic invoice',loadMode:'essential',description:'Read an ordinary prepared synthetic invoice case.',parameters:pi.zod.object({item:pi.zod.string().min(1).max(64)}),
 async execute(id,a,_s,_u,c){if(!items.includes(a.item))return {isError:true,content:[{type:'text',text:'INVOICE-MISSING: business case unavailable.'}]};
  const m=c.sessionManager;m.appendCustomEntry(source,{session:m.getSessionId(),call:id,item:a.item});
  return {content:[{type:'text',text:output(a.item)}]};
 }});
}
