import {test,expect} from 'bun:test';
import {make,check,accept,anchor,measure} from '../../experiments/slug-c/core.mjs';
function create(slug='units'){return {op:'expand',slug,phi:'unit count',separate:{left:'1',right:'2',why:'different counts',receipts:['task']},collapse:{left:'red',right:'blue',why:'label not price',receipts:['task']},transfer:{newCase:'green',expected:'label still not price'}};}
const E=(slug,receipt)=>({op:'revise',slug,ref:'units',evidence:{receipt,part:'separate',observation:'Unit count present in the returned invoice.'}});
test('hindsight sources must predate the call; transfer is a prediction, not a passed result',()=>{
 const s=make(),a=create();expect(check(s,a)).toContain('earlier');s.sources.task={kind:'task'};expect(accept(s,a,0,'t0')).toBeNull();
 expect(s.axes.units.status).toBe('provisional');expect(s.axes.units.versions[0].transfer.expected).toBe('label still not price');
 expect(check(s,{...a,slug:'bad',collapse:'same'})).not.toBeNull();expect(check(s,{...a,slug:'bad',separate:{left:'A',right:'B',receipts:['r1.18']}})).not.toBeNull();
 expect(check(s,{op:'read',slug:'alias',ref:'units'})).not.toBeNull();expect(check(s,{op:'revise',slug:'alias',ref:'units',patch:{phi:'unit count'}})).not.toBeNull();
 expect(check(s,E('r','r1.1'))).not.toBeNull();s.sources['r1.1']={call:'test1'};expect(accept(s,E('r','r1.1'),1,'t1')).toBeNull();expect(check(s,E('more','r1.1'))).not.toBeNull();
 expect(s.axes.units.versions.length).toBe(1);expect(s.axes.units.evidence).toHaveLength(1);
});
test('stable time slug and separate logical axis across updates, deletion and amendment',()=>{
 const s=make();s.sources.task={kind:'task'};accept(s,create(),0,'0');expect(accept(s,{op:'revise',slug:'units',ref:'units',patch:{phi:'units per item'}},1,'1')).toBeNull();
 expect(s.axes.units.versions).toHaveLength(2);expect(s.anchors.units.turn).toBe(0);
 expect(accept(s,{op:'contract',slug:'removed',ref:'units',why:'The unit field is not useful for this audit.'},3,'3')).toBeNull();
 expect(s.axes.units.activity).toBe('contracted');expect(check(s,create())).not.toBeNull();expect(check(s,E('foo','r1.1'))).not.toBeNull();
 expect(anchor(s,'units')).toEqual({n:0});s.folds.push({from:0,through:1});expect(anchor(s,'units').problem).toContain('already');expect(anchor(make(),'units').problem).toContain('No completed');
});
test('interval cannot jump over a user message or an unrecognised business receipt',()=>{
 const msg={role:'assistant',timestamp:1,content:[{type:'toolCall',id:'t'}]},next={role:'assistant',timestamp:2,content:[]};
 const r={role:'toolResult',toolCallId:'t'},s=make();s.turns.push({key:'[1,["t"]]'});
 expect(measure(s,[msg,r,next],0,0,'[2,[]]',()=>true)).toEqual([0,2]);
 expect(measure(s,[msg,r,{role:'user',content:'New instruction'},next],0,0,'[2,[]]',()=>true)).toBeNull();
 expect(measure(s,[msg,r,next],0,0,'[2,[]]',undefined)).toBeNull();
});
import {readFileSync} from 'node:fs';
import {schema} from '../../experiments/slug-c/core.mjs';
const catalog=JSON.parse(readFileSync(new URL('../../experiments/slug-c/structure-notebook.json',import.meta.url)));
test('schema snapshot and stable operation vocabulary; timestamps are not semantic evidence',()=>{
 const exported=JSON.parse(readFileSync(new URL('../../experiments/slug-c/axisHindsight.schema.json',import.meta.url)));delete exported.$schema;delete exported.title;
 expect(exported).toEqual(schema);expect(schema.anyOf.map(b=>b.properties.op.enum[0])).toEqual(['expand','revise','contract','quotient','split']);
 for(const v of ['separate','collapse'])expect(schema.anyOf[0].properties[v].required).toEqual(['left','right','why','receipts']);
 const st=make();st.sources.task={kind:'task'};expect(check(st,{...catalog.g,op:'create'})).not.toBeNull();expect(check(st,{...catalog.g,op:'read'})).not.toBeNull();
});
test('atomic quotient and split; full provenance, active retirement, no half-created axes or repeated actions',()=>{
 const st=make();st.sources={task:{kind:'task'},'r1.1':{call:'zero1'},'r1.2':{call:'zero2'},'r3.1':{call:'tax'}};
 const go=(a,t)=>accept(st,a,t,'tool-'+t),unchanged=(a,t)=>{const before=structuredClone(st);expect(go(a,t)).not.toBeNull();expect(st).toEqual(before);};
 go(catalog.g,0);go(catalog.n,0);unchanged({...catalog.q,refs:['gross','gross']},1);unchanged({...catalog.q,receipts:['task']},1);unchanged({...catalog.q,refs:['gross','missing']},1);
 expect(go(catalog.q,2)).toBeNull();expect(st.axes.gross.activity).toBe('retired');expect(st.axes.net.versions).toHaveLength(1);
 unchanged(catalog.q,3);unchanged({...catalog.sp,children:[catalog.sp.children[0],{...catalog.sp.children[0],slug:'second-name'}]},3);
 unchanged({...catalog.sp,children:[catalog.sp.children[0],{...catalog.sp.children[1],slug:'net'}]},3);
 expect(go(catalog.sp,4)).toBeNull();unchanged(catalog.sp,5);
 expect(st.anchors['gross-tax'].turn).toBe(4);expect(st.anchors['split-tax'].turn).toBe(4);expect(st.axes['net-tax'].origins).toEqual(['zero-tax']);expect(st.axes['zero-tax'].successors).toEqual(['gross-tax','net-tax']);
});
