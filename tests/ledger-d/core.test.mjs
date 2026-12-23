import {test,expect} from 'bun:test';
import {make,apply} from '../../experiments/ledger-d/core.mjs';
const put=(path,text,status,budget)=>({op:'PUT',path,body:{text,...(status?{status}:{}),...(budget===undefined?{}:{budget})}});
const del=path=>({op:'DELETE',path});
const dim=(p,a='x',b='y')=>({op:'DIM',sub:[put(p+'/'+a,a.toUpperCase()),put(p+'/'+b,b.toUpperCase())]});
test('same paths and operations for both books, leaves are first class',()=>{
 for (const book of ['todo','hindsight']) {
  let s=make(),p='/'+book+'/rounding';
  s=apply(s,book==='hindsight'?dim(p,'ties','non-ties'):put(p+'/ties','Check ties',undefined,3)).state;
  s=apply(s,put(p,'Rounding')).state;
  s=apply(s,put(p+'/ties','Ties round even','done',book==='todo'?3:undefined)).state;
  s=apply(s,put(p,'Rounding rules')).state;
  expect(apply(s,{op:'GET',path:p}).view[p+'/ties']).toEqual({text:'Ties round even',status:'done',...(book==='todo'?{budget:3}:{})});
  expect(apply(s,del(p+'/ties')).state[p+'/ties']).toBeUndefined();
  expect(apply(s,del(p)).state[p+'/ties']).toBeUndefined();
 }
});
test('transaction can merge and split, failures roll back every operation',()=>{
 let s=make(); const p='/hindsight/';
 s=apply(s,dim(p+'a','x','u')).state;s=apply(s,dim(p+'b','y','v')).state;for(const [k,v] of [['a','A'],['b','B']])s=apply(s,put(p+k,v)).state;
 const m={op:'MERGE',sub:[put(p+'ab','AB'),put(p+'ab/x','X'),put(p+'ab/y','Y'),put(p+'ab/u','U'),put(p+'ab/v','V'),del(p+'a'),del(p+'b')]};
 let t=apply(s,m).state;
 expect(t[p+'ab/x'].text).toBe('X');
 expect(t[p+'a/x']).toBeUndefined();
 const before=structuredClone(t);
 expect(()=>apply(t,{op:'SPLIT',sub:[del(p+'ab'),put(p+'missing/z/deep','Z')]})).toThrow();
 expect(t).toEqual(before);
 t=apply(t,{op:'SPLIT',sub:[put(p+'a','A'),put(p+'a/x','X'),put(p+'a/u','U'),put(p+'b','B'),put(p+'b/y','Y'),put(p+'b/v','V'),del(p+'ab')]}).state;
 expect(t).toEqual(s);
});
test('path validation and book roots; read is nonmutating',()=>{
 const s=make();
 expect(apply(s,{op:'GET',path:'/todo'}).state).toBe(s);
 expect(()=>apply(s,put('/todo/../x','x'))).toThrow();
 expect(()=>apply(s,del('/todo'))).toThrow();
 expect(()=>apply(s,{op:'MERGE',sub:[put('/todo/a','a'),{op:'GET',path:'/todo'}]})).toThrow();
 expect(s).toEqual(make());
});

import {reflect} from '../../experiments/ledger-d/core.mjs';
import {hindsightMode} from '../../experiments/ledger-d/core.mjs';
const aPut=path=>({op:'PUT',path});
const replace=axes=>({op:'REPLACE',axes});
const note=(axis,values)=>hindsightMode==='replace'?replace({[axis]:values}):aPut('/hindsight/'+axis+'/'+values[0]);
test('hindsight is a note set and leaves todo untouched',()=>{
 const s=apply(make(),put('/todo/rounding/task','Work',undefined,3)).state, p='/hindsight/rounding/x';
 const next=reflect(s,note('rounding',['x']));
 expect(next[p]).toEqual({text:'x'});
 expect(next['/todo/rounding/task']).toEqual(s['/todo/rounding/task']);
 expect(reflect(next,'sorry')).toBe(next);
 expect(()=>reflect(s,aPut('/todo/other'))).toThrow();
 expect(()=>reflect(s,aPut('/hindsight/axis'))).toThrow();
 expect(()=>reflect(s,{op:'DELETE',path:p})).toThrow();
 expect(()=>reflect(s,{...aPut(p),body:{text:'bad'}})).toThrow();
 expect(s[p]).toBeUndefined();
 if(hindsightMode!=='replace'){
  const withText=apply(next,put(p,'Original note')).state;
  expect(reflect(withText,aPut(p))).toEqual(withText);
 }
 if(hindsightMode!=='append'){
  const replaced=reflect(next,replace({new:['y','y'],empty:[]}));
  expect(replaced[p]).toBeUndefined();
  expect(replaced['/hindsight/new/y']).toEqual({text:'y'});
  expect(replaced['/hindsight/empty']).toBeUndefined();
  expect(replaced['/todo/rounding/task']).toEqual(s['/todo/rounding/task']);
  expect(reflect(next,replace({}))).toEqual(s);
  expect(()=>reflect(next,replace({valid:['x'],invalid:['bad/slash']}))).toThrow();
  expect(next[p]).toEqual({text:'x'});
 }else expect(()=>reflect(next,replace({}))).toThrow();
 if(hindsightMode==='replace')expect(()=>reflect(next,aPut(p))).toThrow();
});

import {renderHindsight} from '../../experiments/ledger-d/core.mjs';
test('hindsight renderer uses literal NUL BOM and Unicode multiplication; todo content is excluded',()=>{
 let s=make();
 s=apply(s,dim('/hindsight/a')).state;s=apply(s,dim('/hindsight/b','z','w')).state;s=apply(s,put('/todo/hidden','Other book')).state;
 expect(renderHindsight(s)).toBe('\u0000\uFEFF{a/x: "X", a/y: "Y"} × {b/z: "Z", b/w: "W"}');
});
test('strict two-level geometry, no silent flattening or empty axes',()=>{
 let s=make();expect(()=>apply(s,put('/hindsight/a','Axis A'))).toThrow();
 s=apply(s,dim('/hindsight/a')).state;
 expect(()=>apply(s,put('/hindsight/a/x/sub','Sub-axis'))).toThrow();
 expect(()=>apply(s,{op:'SPLIT',sub:[put('/hindsight/b','B'),put('/hindsight/a/x/sub','Sub-axis')]})).toThrow();
 expect(s['/hindsight/b']).toBeUndefined();
 expect(renderHindsight(s)).toBe('\u0000\uFEFF{a/x: "X", a/y: "Y"}');
});
import {checkCombination} from '../../experiments/ledger-d/core.mjs';
test('tricky combination is one existing value per populated axis',()=>{
 let s=make();s=apply(s,dim('/hindsight/a')).state;s=apply(s,dim('/hindsight/b','z','w')).state;
 expect(checkCombination(s,['/hindsight/a/x','/hindsight/b/z'])).toEqual(['/hindsight/a/x','/hindsight/b/z']);
 expect(()=>checkCombination(s,['/hindsight/a/x'])).toThrow();
 expect(()=>checkCombination(s,['/hindsight/a/x','/hindsight/a/y'])).toThrow();
 expect(()=>checkCombination(s,['/hindsight/a/x','/hindsight/b/bad'])).toThrow();
 expect(checkCombination(make(),[])).toEqual([]);
});
test('apply hindsight before checking combination; invalid combo leaves original draft untouched',()=>{
 let s=make();
 const next=reflect(s,note('a',['x']));
 expect(checkCombination(next,['/hindsight/a/x'])).toEqual(['/hindsight/a/x']);
 expect(()=>checkCombination(next,['/hindsight/a/nonexistent'])).toThrow();
 expect(s['/hindsight/a/x']).toBeUndefined();
});

test('last value removes axis; replacement within a transaction preserves axis text; zero axes admit []',()=>{
 let s=apply(make(),dim('/hindsight/a')).state;
 s=apply(s,put('/hindsight/a','Axis criterion')).state;
 const replaced=apply(s,{op:'SPLIT',sub:[del('/hindsight/a/x'),put('/hindsight/a/z','Z')]}).state;
 expect(replaced['/hindsight/a'].text).toBe('Axis criterion');
 const empty=apply(replaced,{op:'MERGE',sub:[del('/hindsight/a/y'),del('/hindsight/a/z')]}).state;
 expect(empty).toEqual(make());
 expect(checkCombination(empty,[])).toEqual([]);
});

test('a revised axis description is visible even if its values do not change',()=>{
 let s=apply(make(),dim('/hindsight/rounding','tie','not-tie')).state;
 const revised=apply(s,put('/hindsight/rounding','Only exactly half')).state;
 expect(renderHindsight(revised)).toContain('"Only exactly half"');
 expect(renderHindsight(revised)).not.toBe(renderHindsight(s));
});

import {checkNovelCombination} from '../../experiments/ledger-d/core.mjs';
test('exact exhaustion without a null escape, canonical paths, zero-axis product and shape changes',()=>{
 let s=make();expect(checkNovelCombination(s,[],[])).toEqual([]);
 expect(()=>checkNovelCombination(s,null,[])).toThrow();
 expect(()=>checkNovelCombination(s,null,[[]])).toThrow();
 expect(()=>checkNovelCombination(s,[],[[]])).toThrow();
 s=apply(s,dim('/hindsight/a')).state;
 s=apply(s,put('/hindsight/a/y','Y')).state;
 s=apply(s,dim('/hindsight/b','z','w')).state;
 const x=['/hindsight/a/x','/hindsight/b/z'],y=['/hindsight/a/y','/hindsight/b/z'];
 expect(()=>checkNovelCombination(s,null,[x])).toThrow();
 expect(()=>checkNovelCombination(s,[...x].reverse(),[x])).toThrow();
 expect(checkNovelCombination(s,y,[x])).toEqual(y);
 expect(()=>checkNovelCombination(s,null,[x,y,[...x].reverse()])).toThrow();
 expect(()=>checkNovelCombination(s,y,[x,y])).toThrow();
 const z=['/hindsight/a/x','/hindsight/b/w'],w=['/hindsight/a/y','/hindsight/b/w'];
 expect(checkNovelCombination(s,w,[x,y,z])).toEqual(w);
 expect(()=>checkNovelCombination(s,w,[x,y,z,w])).toThrow(/Every legal combination/);
 s=apply(s,del('/hindsight/b')).state;
 expect(checkNovelCombination(s,['/hindsight/a/x'],[x,y])).toEqual(['/hindsight/a/x']);
});

test('singleton is legal; current-note action is reflected before combination',()=>{
 const s=make(),p='/hindsight/new-axis';
 const single=reflect(s,note('new-axis',['x']));
 expect(single[p+'/x'].text).toBe('x');
 expect(checkNovelCombination(single,[p+'/x'],[])).toEqual([p+'/x']);
 expect(s).toEqual(make());
 const next=reflect(single,hindsightMode==='replace'?replace({'new-axis':['x','y']}):aPut(p+'/y'));
 expect(checkNovelCombination(next,[p+'/y'],[[p+'/x']])).toEqual([p+'/y']);
});
import {renderExploration} from '../../experiments/ledger-d/core.mjs';
test('exploration counts unique registered tuples in current geometry',()=>{
 let s=make();expect(renderExploration(s,[])).toBe('Exploration: 0/1 (0.0%)');
 expect(renderExploration(s,[[],[]])).toBe('Exploration: 1/1 (100.0%)');
 s=apply(s,dim('/hindsight/a')).state;s=apply(s,dim('/hindsight/b')).state;
 const t=['/hindsight/a/x','/hindsight/b/x'];
 expect(renderExploration(s,[t,t.slice().reverse(),[],['/hindsight/a/missing','/hindsight/b/x']])).toBe('Exploration: 1/4 (25.0%)');
 s=apply(s,put('/hindsight/b/z','Z')).state;
 expect(renderExploration(s,[t])).toBe('Exploration: 1/6 (16.7%)');
 s=apply(s,del('/hindsight/b')).state;
 expect(renderExploration(s,[t])).toBe('Exploration: 0/2 (0.0%)');
});

test('per-op field boundaries are enforced on flat object operations',()=>{
 const s=apply(make(),put('/todo/a/t','Task',undefined,2)).state;
 expect(()=>apply(s,{op:'GET',path:'/todo',body:{text:'bad'}})).toThrow();
 expect(()=>apply(s,{op:'GET',path:'/todo',sub:[]})).toThrow();
 expect(()=>apply(s,{op:'DELETE',path:'/todo/a/t',body:{text:'bad'}})).toThrow();
 expect(()=>apply(s,{op:'PUT',path:'/todo/a/t',body:{text:'Task',budget:2},sub:[]})).toThrow();
 expect(()=>apply(s,{op:'DIM',path:'/hindsight/a',sub:[put('/hindsight/a/x','X'),put('/hindsight/a/y','Y')]})).toThrow();
 expect(()=>apply(s,{op:'GET'})).toThrow();
 expect(()=>apply(s,{op:'PUT',path:'/todo/a/t'})).toThrow();
});
