import {test,expect} from 'bun:test';
import {make,apply,reflect} from '../ledger-d/core.mjs';
import {PANHANDLE_WARNING} from './core.mjs';
const a='/todo/invoice/check',b='/todo/invoice/fees';
const put=(path,body,observation)=>({op:'PUT',path,body,...(observation?{observation}:{})});
const add=(s,e)=>apply(s,e).state,view=s=>apply(s,{op:'GET',path:'/todo'}).view['/todo'];
const base=()=>add(make(),put(a,{text:'Check',budget:5}));
const record=(s,id,amount,attrs={for:a})=>add(s,put(a,{text:'Check',budget:5},{id,amount,...attrs}));
test('one additional item attribute; ordinary writes and hindsight do not charge',()=>{
 let s=base();expect(s[a]).toEqual({text:'Check',budget:5});s=add(s,put(a,{text:'Changed',status:'in_progress',budget:5}));
 expect(s[a]).toEqual({text:'Changed',status:'in_progress',budget:5});expect(view(s)).toEqual({text:'Todo'});
 expect(reflect(s,{op:'REPLACE',axes:{tax:['net','gross']}})[a]).toEqual(s[a]);
});
test('5 estimated, 4 then 3 recorded: 2 outside, unchanged item; cumulative derived on read',()=>{
 const s=record(record(base(),'r1',4),'r2',3);expect(s[a]).toEqual({text:'Check',budget:5});
 expect(view(s).observations.map(r=>r.outside)).toEqual([0,2]);expect(view(s).panhandle).toEqual({count:1,points:2,warning:PANHANDLE_WARNING});
 expect(s['/todo'].panhandle).toBeUndefined();expect(view(JSON.parse(JSON.stringify(s)))).toEqual(view(s));
});
test('different item attribution and unassigned observations are explicit',()=>{
 let s=add(base(),put(b,{text:'Fees',budget:2}));s=record(s,'r1',3,{for:b});s=record(s,'r2',4,{});
 expect(view(s).observations.map(r=>[r.for,r.outside])).toEqual([[b,1],[null,4]]);
 expect(view(s).panhandle).toMatchObject({count:2,points:5});
});
test('replay idempotent, conflicting observation cannot partly change task',()=>{
 const s=record(base(),'r1',6);expect(record(s,'r1',6)).toEqual(s);
 expect(()=>record(s,'r1',7)).toThrow('Conflicting');expect(view(s).panhandle.points).toBe(1);
});
test('completed items, revisions and deletion preserve historical shortfalls',()=>{
 let s=add(base(),put(a,{text:'Checked',status:'done',budget:5}));s=record(s,'r1',2);
 expect(s[a].status).toBe('done');expect(view(s).panhandle.points).toBe(2);
 s=add(s,put(a,{text:'Revised',budget:99}));s=add(s,{op:'DELETE',path:a});
 expect(view(s).observations[0].outside).toBe(2);expect(s[a]).toBeUndefined();
});
test('bad input only rejects the bookkeeping edit; no partial transaction',()=>{
 const s=base();for(const op of [put(a,{text:'X',budget:-1}),put('/hindsight/tax/net',{text:'Net',budget:3}),put('/todo/invoice',{text:'Invoice',budget:3}),put(a,{text:'X',budget:5},{id:'r',amount:3,for:b}),put(a,{text:'X',budget:5},{id:'r',amount:0})])expect(()=>add(s,op)).toThrow();
 expect(()=>add(s,{op:'DIM',sub:[put(b,{text:'Fees',budget:2}),put(a,{text:'Bad',budget:-1})]})).toThrow();expect(s[b]).toBeUndefined();
});

test('budget is explicit on create and every edit; legacy GET does not fabricate one',()=>{
 const legacy={...make(),'/todo/invoice':{text:'Invoice'},[a]:{text:'Historic'}};
 expect(apply(legacy,{op:'GET',path:a}).view[a]).toEqual({text:'Historic'});
 for(const s of [make(),legacy,base()])expect(()=>add(s,put(a,{text:'Edited'}))).toThrow('explicit budget');
 const revised=add(legacy,put(a,{text:'Historic',budget:0}));expect(revised[a]).toEqual({text:'Historic',budget:0});
 expect(legacy[a]).toEqual({text:'Historic'});expect(add(make(),put('/todo/invoice',{text:'Invoice'}))['/todo/invoice']).toEqual({text:'Invoice'});
});
