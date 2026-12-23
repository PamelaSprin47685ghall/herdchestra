import {test,expect} from 'bun:test';
import {advance,fresh,project} from '../../src/rounds/model.mjs';
const m=(...content)=>({role:'assistant',timestamp:4,content});
const c=(id,name,args)=>({type:'toolCall',id,name,arguments:args});
const w=(id,amend)=>c(id,'fixture_business',{item:'ticket',amend});
const call=(s,id,msg,ok=[])=>advance(s,{id,message:msg,successfulControls:ok,ordinaryNames:['fixture_business']});
for(const arm of ['A','B'])test(arm+': first beat, scoped reads, last actual, no replays, restoration and terminal echo',()=>{
 const s=fresh(arm);const first=m(w('ordinary1','metoo'));call(s,'r1',first);expect(s.phase).toBe('axis');expect(s.latest).toBe('R1');
 call(s,'scoped',m(w('intrinscope','metoo')));expect(s.phase).toBe('axis');expect(s.latest).toBe('R1');
 call(s,'axis1',m(c('x','axis',{text:'A document may report an amount without settling it.'})),['x']);expect(s.phase).toBe('work');
 const ob={text:'older',axis:true},nb={text:'Final scoped interpretation',axis:false};
 const msg=arm==='A'?m(c('1','amend',ob),w('2'),c('3','amend',nb),w('4')):m(w('1',ob),w('2','metoo'),w('3',nb),w('4','metoo'));
 call(s,'r2',msg,['1','3']);expect(s.revisions).toEqual([{round:'R4',target:'R1',text:nb.text}]);expect(s.phase).toBe('work');
 expect(call(s,'r2',msg,['1','3'])).toBe(false);expect(s.revisions).toHaveLength(1);
 const resumed=structuredClone(s);call(resumed,'finalDraft',m({type:'text',text:'My result'}));expect(resumed.phase).toBe('axis');
 call(resumed,'exit',m(c('axis2','axis',{text:'The same evidence remains.',ref:'X1'})),['axis2']);
 expect(Object.keys(resumed.axes)).toHaveLength(1);expect(resumed.axisEvents[1].fresh).toBe(false);
 call(resumed,'echo',m({type:'text',text:'My result'}));expect(resumed.phase).toBe('work');expect(resumed.events.at(-1).kind).toBe('delivered');
 expect(s.revisions.length).toBe(1);expect('brier' in s).toBe(false);
 const result={role:'toolResult',toolCallId:'ordinary1',content:[{type:'text',text:'public value'}]};
 const raw=[{role:'user',content:'Keep instructions.'},first,result];
 const expected=(a,r)=>a===first&&r[0]===result;
 const view=project(s,raw,expected);expect(view).toHaveLength(2);expect(view[0]).toBe(raw[0]);expect(view[1].content).toContain(nb.text);expect(raw).toHaveLength(3);
 expect(project(s,raw)).toEqual(raw);expect(project(s,[raw[0],first,{role:'user',content:'hold'},result],expected)).toHaveLength(4);
 expect(project(s,[raw[0],first,{...result,isError:true}],expected)).toHaveLength(3);
});
test('failed/cancelled responses cannot commit; failed controls do not amend',()=>{
 const s=fresh('A');const msg=m(w('1'));expect(call(s,'bad',{...msg,stopReason:'aborted'})).toBe(false);call(s,'ok',msg);call(s,'axis',m(c('x','axis',{text:'No amount measured.'})),['x']);
 call(s,'bad-amend',m(c('a','amend',{text:'unaccepted'})));expect(s.revisions).toHaveLength(0);expect(s.phase).toBe('axis');
});

test('productive text is not a delivery-only echo, and first-turn amendment cannot replace user evidence',()=>{
 const s=fresh('A');call(s,'r1',m(c('a','amend',{text:'revise user'})),['a']);expect(s.events.at(-1).kind).toBe('no-previous-work');expect(s.revisions).toHaveLength(0);
 call(s,'close',m(c('ax','axis',{text:'Only the brief is available.',final:'final'})),['ax']);expect(s.sealed).toBe(true);
 call(s,'new',m({type:'text',text:'a new result'}));expect(s.events.at(-1).kind).toBe('no-amend');expect(s.phase).toBe('axis');expect(s.sealed).toBe(false);expect(s.delivery).toBe(null);
 call(s,'stale-final',m({type:'text',text:'final'}));expect(s.events.at(-1).kind).toBe('scope-continues');
});

test('one natural terminal handoff belongs to the user request whose axis just closed',()=>{
 const s=fresh('A');const t=(id,msg,key,ex=[])=>advance(s,{id,message:msg,executed:ex,userKey:key,ordinaryNames:['bash']});
 const bash=id=>c(id,'bash',{command:'ordinary work'}), ax={name:'axis',arguments:{text:'Measured once.'}};
 const text=x=>({...m({type:'text',text:x}),stopReason:'stop'});
 t('work',m(bash('1')),'user-one');t('exit',m(bash('2')),'user-one',[ax]);
 const after=structuredClone(s),separate=structuredClone(s);
 t('natural',text('The directory has no visible entries.'),'user-one');expect(s.events.at(-1).kind).toBe('delivered');expect(s.phase).toBe('work');
 t('again',text('A separate reply.'),'user-one');expect(s.phase).toBe('axis');
 advance(after,{id:'different',message:text('I handled a new task.'),userKey:'user-two'});expect(after.phase).toBe('axis');
 advance(separate,{id:'new-work',message:m(bash('3')),userKey:'user-one',ordinaryNames:['bash']});expect(separate.phase).toBe('axis');
 const first=fresh('B');advance(first,{id:'first',message:text('First answer.'),userKey:'user-one'});expect(first.phase).toBe('axis');
});
