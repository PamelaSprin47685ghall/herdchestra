import test from 'node:test';
import assert from 'node:assert/strict';
import {emptyPlan,createItem,closeItem,recordObservation,PANHANDLE_WARNING} from './core.mjs';
function plan(){return createItem(emptyPlan(),{id:'T1',title:'Review example',budget:5});}
test('within plan',()=>{let {state,receipt}=recordObservation(plan(),{id:'r1',item:'T1',amount:4});assert.equal(state.items.T1.recorded,4);assert.equal(receipt.within,4);assert.equal(receipt.warning,null);assert.deepEqual(state.outside,{count:0,points:0});});
test('outside points separate; original budget preserved',()=>{let {state}=recordObservation(plan(),{id:'r1',item:'T1',amount:4});let next=recordObservation(state,{id:'r2',item:'T1',amount:3});assert.equal(next.receipt.outside,2);assert.equal(next.receipt.warning,PANHANDLE_WARNING);assert.equal(next.state.items.T1.budget,5);assert.deepEqual(next.state.outside,{count:1,points:2});});
test('observation without plan',()=>{let r=recordObservation(plan(),{id:'r1',amount:3});assert.equal(r.receipt.outside,3);assert.equal(r.state.items.T1.recorded,0);});
test('duplicate IDs replay exactly and reject conflicts',()=>{let a=recordObservation(plan(),{id:'r1',item:'T1',amount:7});let b=recordObservation(a.state,{id:'r1',item:'T1',amount:7});assert.equal(b.state,a.state);assert.throws(()=>recordObservation(a.state,{id:'r1',item:'T1',amount:8}));});
test('closed plan observation stays separate',()=>{let a=recordObservation(closeItem(plan(),'T1'),{id:'r1',item:'T1',amount:2});assert.equal(a.receipt.within,0);assert.equal(a.receipt.outside,2);});
test('invalid inputs',()=>{assert.throws(()=>recordObservation(plan(),{id:'x',item:'unknown',amount:1}));assert.throws(()=>recordObservation(plan(),{id:'x',amount:-1}));assert.throws(()=>recordObservation(plan(),{id:'x',amount:0}));assert.throws(()=>createItem(plan(),{id:'T1',title:'dup',budget:4}));});
