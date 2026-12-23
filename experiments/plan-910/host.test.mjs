import test from 'node:test';
import assert from 'node:assert/strict';
import {activatePlan} from './host.mjs';
// Fake registration, storage and schema transport. Pure planner only.
const shape={min(){return this},int(){return this},nonnegative(){return this},positive(){return this},optional(){return this},strict(){return this},parse(x){return x}};
const z={string:()=>shape,number:()=>shape,object:()=>shape,literal:()=>shape,union:()=>shape};
test('registered planning tool roundtrip, optional for, no duplicate record',async()=>{
 let tool; const branch=[];const m={getSessionId:()=> 'plan-test',getBranch:()=>branch,appendCustomEntry:(customType,data)=>branch.push({type:'custom',customType,data})};
 activatePlan({zod:z,registerTool:t=>{tool=t}});
 assert.equal(tool.name,'plan_budget');
 const call=async args=>JSON.parse((await tool.execute('c',args,null,null,{sessionManager:m})).content[0].text);
 await call({op:'PUT',id:'T1',title:'Review',budget:5});
 await call({op:'RECORD',id:'r1',for:'T1',amount:4});
 const a=await call({op:'RECORD',id:'r2',for:'T1',amount:3});
 assert.equal(a.receipt.outside,2);
 const b=await call({op:'RECORD',id:'r3',amount:1});
 assert.deepEqual(b.outside,{count:2,points:3});
 const count=branch.length; await call({op:'RECORD',id:'r3',amount:1});
 assert.equal(branch.length,count);
 const state=await call({op:'GET'});assert.equal(state.items.T1.budget,5);
});
