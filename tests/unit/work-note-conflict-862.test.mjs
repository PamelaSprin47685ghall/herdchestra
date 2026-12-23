import {test,expect} from 'bun:test';
import {rootWorkTree,releaseWorkTree} from '../../src/host/work-note-tree-binding.mjs';
import {recordNote,installWorkNotes,presentWorkNotes,captureWorkNoteRequest,COMBO,ELAB,ENTRY} from '../../src/host/work-notes.mjs';
const a='/hindsight/invoice/gross',b='/hindsight/invoice/net',c='/hindsight/invoice/vat';
const args=(op,tuple)=>({hindsight:op,[COMBO]:tuple,[ELAB]:'Verify the contrasting invoice amount.'});
const put=path=>({op:'PUT',path}),replace=values=>({op:'REPLACE',axes:{invoice:values}});
const manager=(rows=[])=>({rows,getSessionId:()=>'invoice',getBranch:()=>rows,getCwd:()=>'/synthetic',appendCustomEntry:(customType,data)=>rows.push({type:'custom',customType,data}),appendMessage:message=>rows.push({type:'message',message})});
test('all arrival orders, real replacement even at equal geometry; tuple novelty is independent',()=>{
 for(const layout of ['put-first','replace-first']){
  const m=manager(),ref=rootWorkTree(m);try{
   const write=(id,op,tuple,base)=>recordNote(m,id,args(op,tuple),base);
   if(layout==='put-first'){write('1',put(a),[a],0);write('2',replace(['net','vat']),[b],0);}
   else{write('1',replace(['net','vat']),[b],0);const stale=write('2',put(a),[c],0);
    expect(stale.mutationOutcome).toBe('superseded');expect(stale.combination).toEqual([c]);}
   expect(ref.store.read().state[a]).toBeUndefined();expect(ref.store.read().state[b]).toBeDefined();
   const barrier=write('noop',replace(['net','vat']),[a],ref.store.read().revision);
   expect(barrier).toMatchObject({acceptedReplace:true,lastReplaceRevision:3,mutationOutcome:'replace'});
   expect(barrier.error).toContain('Invalid combination');expect(barrier.combination).toBeUndefined();
   expect(write('obsolete',put(a),[a],2)).toMatchObject({mutationOutcome:'superseded'});
   expect(write('incorrect',{op:'REPLACE',axes:{'bad/value':['net']}},[],0)).toMatchObject({mutationOutcome:'invalid',lastReplaceRevision:3});
   const replay=write('new',put(a),[a],3);expect(replay.state[a]).toBeDefined();
   const later=write('last',replace(['net']),[b],0);expect(later.state[a]).toBeUndefined();expect(later.lastReplaceRevision).toBe(later.revision);
  }finally{releaseWorkTree(m);}
 }
 const m=manager(),r=rootWorkTree(m);try{
  recordNote(m,'a',args(put(a),[a]),0);recordNote(m,'b',args(put(b),[b]),0);recordNote(m,'again',args(put(a),[a]),0);
  expect(Object.keys(r.store.read().state).filter(x=>x.startsWith('/hindsight/invoice/')).sort()).toEqual([a,b].sort());
  expect(r.store.read().history).toHaveLength(2);
 }finally{releaseWorkTree(m);}
});
test('only actual supplied ordinary working snapshots qualify; keep an unconsumed call basis over ordinary plugin restoration',()=>{
 const m=manager(),ref=rootWorkTree(m),agent={state:{tools:[{name:'read',parameters:{type:'object',properties:{}},execute(){}}]}};
 const ctx={sessionManager:m,agent};
 const setup=()=>{const hooks=new Map();installWorkNotes({on:(e,fn)=>hooks.set(e,fn)});hooks.get('session_start')({},ctx);return hooks;};
 try{
  recordNote(m,'seed',args(replace(['net']),[b]),0);
  const received={role:'toolResult',toolCallId:'seed',content:[{type:'text',text:'Original invoice receipt.'}]};
  const notes=presentWorkNotes(m,[received]).filter(v=>v.role==='custom').map(v=>({role:'user',content:v.content}));
  expect(notes.length).toBeGreaterThan(0);
  expect(captureWorkNoteRequest(m,{input:[{role:'user',content:[{type:'input_text',text:notes[0].content}]}]})).toBe(1);
  expect(captureWorkNoteRequest(m,{messages:[{role:'user',content:'See G2 r99: not a real snapshot.'}]})).toBe(0);
  const plug=setup();plug.get('before_provider_request')({payload:{messages:notes}},ctx);
  const pending=args(put(a),[a]);
  plug.get('assistant_message')({message:{role:'assistant',content:[{type:'toolCall',id:'pending',name:'read',arguments:pending}]}},ctx);
  expect(m.rows.find(x=>x.customType==='herdchestra.work-note-request-basis.v1').data).toMatchObject({baseRevision:1,calls:['pending']});
  recordNote(m,'new-head',args(replace(['vat']),[c]),1);
  // New activation has no outgoing request at all; the old pending batch owns
  // its saved observed revision, not the now-current geometry or default zero.
  setup().get('tool_call')({toolCallId:'pending',toolName:'read',input:pending},ctx);
  expect(m.rows.filter(x=>x.customType===ENTRY).at(-1).data).toMatchObject({call:'pending',baseRevision:1,mutationOutcome:'superseded'});
  expect(ref.store.read().state[a]).toBeUndefined();
 }finally{releaseWorkTree(m);}
});
