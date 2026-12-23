import {test,expect} from 'bun:test';
import {advance,batchDecision,fresh,restore,project} from '../../src/rounds/model.mjs';
const m=(...content)=>({role:'assistant',content,timestamp:1,stopReason:'toolUse'});
const c=(id,name,a)=>({type:'toolCall',id,name,arguments:a});
for(const arm of ['A','B'])test(arm+': peer decisions, one last each, misses, revisions and restoration',()=>{
 const s=fresh(arm), metoo='metoo',work=(id,amend=metoo,axis=metoo)=>c(id,'fixture_business',{amend,axis});
 const t=(id,msg,ctl=[])=>advance(s,{id,message:msg,executed:ctl,ordinaryNames:['fixture_business']});
 t('r1',m(work('w')));expect(s.events.at(-1).kind).toBe('first-work');expect(s.latest).toBe('R1');
 const t1={text:'older'},t2={text:'newer'},x1={text:'early'},x2={text:'useful',basis:'a ticket'};
 const ctl=[c('a','amend',t1),c('b','axis',x1),c('z','amend',t2),c('q','axis',x2)];
 t('r2',arm==='A'?m(...ctl,work('third')):m(work('first',t1,x1),work('second',t2,x2),work('third')),arm==='A'?ctl:[]);
 expect(s.events.at(-1).compliant).toBe(true);expect(s.axes.X1.text).toBe('useful');expect(s.revisions.map(x=>[x.target,x.text])).toEqual([['R1','newer']]);
 expect(t('r2',m(work('repeat')))).toBe(false);
 const e={ref:'X1',text:'not a price'};const a=c('a','axis',e);
 t('r3',arm==='A'?m(a):m(work('more',metoo,e)),arm==='A'?[a]:[]);
 expect(s.axes.X1.text).toBe(e.text);expect(s.axisEvents.map(a=>a.kind)).toEqual(['recorded','revised']);
 expect(restore(arm,s)).toEqual(s);
 t('end',{...m({type:'text',text:'Done'}),stopReason:'stop'});expect(s.events.at(-1).kind).toBe('delivered');expect(s.events.at(-1).compliant).toBe(null);
 expect(s).not.toHaveProperty('scope');expect(s).not.toHaveProperty('phase');
});
test('failed response, unknown ref and previous user message are not discoveries or amend targets',()=>{
 const s=fresh('A');const t=(id,msg,executed)=>advance(s,{id,message:msg,executed});
 const axis=c('x','axis',{text:'guess',ref:'X9'}),a=c('a','amend',{text:'erase previous'});t('q',m(axis,a),[axis,a]);
 expect(s.axes).toEqual({});expect(s.revisions).toHaveLength(0);expect(s.events.at(-1).applied).toEqual([]);
 expect(t('fail',{...m(a),stopReason:'aborted'},[a])).toBe(false);
});
test('legacy history stays readable without carrying an old phase or reminder',()=>{
 const legacy={arm:'A',v:1,next:8,latest:'R1',scope:{origin:'R7'},axes:{X1:{id:'X1',text:'business rule'}},events:[{notice:'old instruction'}]};
 const s=restore('A',legacy);expect(s.axes).toEqual(legacy.axes);expect(s.events).toEqual([]);expect(s).not.toHaveProperty('scope');expect(legacy.scope.origin).toBe('R7');
});
test('only trusted contiguous business batches can be projected; raw records survive',()=>{
 const s=fresh('A'); const first=m(c('w','read',{})),r={role:'toolResult',toolCallId:'w',content:'original'};
 advance(s,{id:'1',message:first,ordinaryNames:['read']});const a=c('a','amend',{text:'corrected account'});advance(s,{id:'2',message:m(a),executed:[a]});
 const user={role:'user',content:'Keep original request.'};const raw=[user,first,r];
 expect(project(s,raw)).toEqual(raw);expect(project(s,raw,()=>true)).toHaveLength(2);expect(project(s,raw,()=>true)[0]).toBe(user);expect(raw[2]).toBe(r);
 expect(project(s,[user,first,{...r,isError:true}],()=>true)).toHaveLength(3);expect(project(s,[first,user,r],()=>true)).toHaveLength(3);
});

for(const arm of ['A','B'])test(arm+': whole batch preflight, one exemption per session, no parent choices',()=>{
 const s=fresh(arm),freshChild=fresh(arm),check=(z,x)=>batchDecision(z,x,['read']);
 const work=(id,axis='metoo')=>c(id,'read',{amend:'metoo',axis});const unmarked=[work('first'),work('last')];
 expect(check(s,unmarked).allowed).toBe(true);
 advance(s,{id:'1',message:m(...unmarked),ordinaryNames:['read']});
 expect(check(s,unmarked).allowed).toBe(false);const good={text:'provisional'},bad={text:'irrelevant',ref:'missing'};
 const chosen=x=>arm==='A'?[work('earlier'),c('later','axis',x)]:[work('earlier'),work('later',x)];
 expect(check(s,chosen(good)).allowed).toBe(true);expect(check(s,chosen(bad)).allowed).toBe(false);
 expect(check(restore(arm,s),unmarked).first).toBe(false);expect(check(freshChild,unmarked).first).toBe(true);
 expect(check(s,[c('f','bash',{command:'axis --text spoof'})]).allowed).toBe(false);
});
