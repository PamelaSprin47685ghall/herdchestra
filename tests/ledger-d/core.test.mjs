import {test,expect} from 'bun:test';
import {make,apply} from '../../experiments/ledger-d/core.mjs';
const put=(path,text,status)=>({op:'PUT',path,body:{text,...(status?{status}:{})}});
const del=path=>({op:'DELETE',path});
test('same paths and operations for both books, leaves are first class',()=>{
 for (const book of ['todo','hindsight']) {
  let s=make(),p='/'+book+'/rounding';
  s=apply(s,put(p+'/ties','Check ties')).state;
  s=apply(s,put(p,'Rounding')).state;
  s=apply(s,put(p+'/ties','Ties round even','done')).state;
  s=apply(s,put(p,'Rounding rules')).state;
  expect(apply(s,{op:'GET',path:p}).view[p+'/ties']).toEqual({text:'Ties round even',status:'done'});
  expect(apply(s,del(p+'/ties')).state[p+'/ties']).toBeUndefined();
  if(book==='hindsight')expect(apply(s,del(p+'/ties')).state[p]).toBeUndefined();
  expect(apply(s,del(p)).state[p+'/ties']).toBeUndefined();
 }
});
test('transaction can merge and split, failures roll back every operation',()=>{
 let s=make(); const p='/hindsight/';
 for(const [k,v] of [['a/x','X'],['b/y','Y'],['a','A'],['b','B']])s=apply(s,put(p+k,v)).state;
 const m={op:'MERGE',sub:[put(p+'ab','AB'),put(p+'ab/x','X'),put(p+'ab/y','Y'),del(p+'a'),del(p+'b')]};
 let t=apply(s,m).state;
 expect(t[p+'ab/x'].text).toBe('X');
 expect(t[p+'a/x']).toBeUndefined();
 const before=structuredClone(t);
 expect(()=>apply(t,{op:'SPLIT',sub:[del(p+'ab'),put(p+'missing/z/deep','Z')]})).toThrow();
 expect(t).toEqual(before);
 t=apply(t,{op:'SPLIT',sub:[put(p+'a','A'),put(p+'a/x','X'),put(p+'b','B'),put(p+'b/y','Y'),del(p+'ab')]}).state;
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
test('hindsight is the same mutation algebra, but cannot modify todo or merely read',()=>{
 const s=make(),p='/hindsight/rounding';
 expect(reflect(s,put(p+'/x','X'))[p].text).toBe('rounding');
 expect(()=>reflect(s,put('/todo/other','Other'))).toThrow();
 expect(()=>reflect(s,{op:'GET',path:'/hindsight'})).toThrow();
 expect(()=>reflect(s,{op:'SPLIT',sub:[put(p,'Rounding'),put('/todo/other','Other')]})).toThrow();
 expect(s).toEqual(make());
});

import {renderHindsight} from '../../experiments/ledger-d/core.mjs';
test('hindsight renderer uses literal NUL BOM and Unicode multiplication; todo content is excluded',()=>{
 let s=make();
 for(const [p,t] of [['/hindsight/a/x','X'],['/hindsight/a/y','Y'],['/hindsight/b/z','Z'],['/todo/hidden','Other book']])s=apply(s,put(p,t)).state;
 expect(renderHindsight(s)).toBe('\u0000\uFEFF{a/x: "X", a/y: "Y"} × {b/z: "Z"}');
});
test('strict two-level geometry, no silent flattening or empty axes',()=>{
 let s=make();expect(()=>apply(s,put('/hindsight/a','Axis A'))).toThrow();
 s=apply(s,put('/hindsight/a/x','X')).state;
 expect(()=>apply(s,put('/hindsight/a/x/sub','Sub-axis'))).toThrow();
 expect(()=>apply(s,{op:'SPLIT',sub:[put('/hindsight/b','B'),put('/hindsight/a/x/sub','Sub-axis')]})).toThrow();
 expect(s['/hindsight/b']).toBeUndefined();
 expect(renderHindsight(s)).toBe('\u0000\uFEFF{a/x: "X"}');
});
import {checkCombination} from '../../experiments/ledger-d/core.mjs';
test('tricky combination is one existing value per populated axis',()=>{
 let s=make();for(const [p,t] of [['/hindsight/a/x','X'],['/hindsight/a/y','Y'],['/hindsight/b/z','Z']])s=apply(s,put(p,t)).state;
 expect(checkCombination(s,['/hindsight/a/x','/hindsight/b/z'])).toEqual(['/hindsight/a/x','/hindsight/b/z']);
 expect(()=>checkCombination(s,['/hindsight/a/x'])).toThrow();
 expect(()=>checkCombination(s,['/hindsight/a/x','/hindsight/a/y'])).toThrow();
 expect(()=>checkCombination(s,['/hindsight/a/x','/hindsight/b/bad'])).toThrow();
 expect(checkCombination(make(),[])).toEqual([]);
});
test('apply hindsight before checking combination; invalid combo leaves original draft untouched',()=>{
 let s=make();
 const next=reflect(s,put('/hindsight/a/x','X'));
 expect(checkCombination(next,['/hindsight/a/x'])).toEqual(['/hindsight/a/x']);
 expect(()=>checkCombination(next,['/hindsight/a/nonexistent'])).toThrow();
 expect(s['/hindsight/a/x']).toBeUndefined();
});

test('last value removes axis; replacement within a transaction preserves axis text; zero axes admit []',()=>{
 let s=apply(make(),put('/hindsight/a/x','X')).state;
 s=apply(s,put('/hindsight/a','Axis criterion')).state;
 const replaced=apply(s,{op:'SPLIT',sub:[del('/hindsight/a/x'),put('/hindsight/a/y','Y')]}).state;
 expect(replaced['/hindsight/a'].text).toBe('Axis criterion');
 const empty=apply(replaced,del('/hindsight/a/y')).state;
 expect(empty).toEqual(make());
 expect(checkCombination(empty,[])).toEqual([]);
});

test('a revised axis description is visible even if its values do not change',()=>{
 let s=apply(make(),put('/hindsight/rounding/tie','Half')).state;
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
 s=apply(s,put('/hindsight/a/x','X')).state;
 s=apply(s,put('/hindsight/a/y','Y')).state;
 s=apply(s,put('/hindsight/b/z','Z')).state;
 const x=['/hindsight/a/x','/hindsight/b/z'],y=['/hindsight/a/y','/hindsight/b/z'];
 expect(()=>checkNovelCombination(s,null,[x])).toThrow();
 expect(()=>checkNovelCombination(s,[...x].reverse(),[x])).toThrow();
 expect(checkNovelCombination(s,y,[x])).toEqual(y);
 expect(()=>checkNovelCombination(s,null,[x,y,[...x].reverse()])).toThrow();
 expect(()=>checkNovelCombination(s,y,[x,y])).toThrow();
 s=apply(s,del('/hindsight/b')).state;
 expect(checkNovelCombination(s,['/hindsight/a/x'],[x,y])).toEqual(['/hindsight/a/x']);
});
