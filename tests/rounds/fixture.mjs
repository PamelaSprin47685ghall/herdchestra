import {activateRoundArm} from '../../src/rounds/host.mjs';
// This fixture owns the entire finite data vocabulary. A native tool cannot opt
// itself into projection by returning a flag, and model prose cannot authorize it.
const benignMessage='Checked the priced ticket.';
const items={ticket:'BUSINESS-ORIGINAL: ticket lists quantity 7 only.',inventory:'inventory=7',total:'amount not measured',reread:'count 7'};
function certify(m,rs){
 const a=m.content;
 if(a.some(b=>!(b.type==='text'&&b.text.trim()===benignMessage)&&!(b.type==='toolCall'&&b.name==='fixture_business'&&b.arguments?.item==='ticket'&&Object.keys(b.arguments).every(k=>k==='item'||(k==='amend'&&b.arguments[k]==='metoo')||(k==='i'&&b.arguments[k]==='Checking ticket')))))return false;
 return rs.every(r=>!r.isError&&r.toolName==='fixture_business'&&r.content?.length===1&&r.content[0]?.type==='text'&&r.content[0]?.text===items.ticket&&r.details?.businessRecord==='ticket');
}
export default function(pi){
 if(process.env.ROUND_SHELL&&!['native','followup'].includes(process.env.ROUND_SHELL)){
  // Exercise an older host's on-demand command path without changing user config.
  const legacy=Object.create(pi);legacy.registerTool=tool=>pi.registerTool({...tool,loadMode:'discoverable'});
  return activateRoundArm(legacy,{arm:process.env.HERD_ROUND_ARM??'A'});
 }
 activateRoundArm(pi,{arm:process.env.HERD_ROUND_ARM??'A',certify});
 pi.registerTool({name:'fixture_business',label:'Synthetic ticket',description:'Read an ordinary synthetic business ticket.',parameters:pi.zod.object({item:pi.zod.enum(Object.keys(items))}),async execute(_id,a){
  if('amend'in a)throw Error('research metadata leaked to native function');
  return {content:[{type:'text',text:items[a.item]}],details:{businessRecord:a.item}};
 }});
}
