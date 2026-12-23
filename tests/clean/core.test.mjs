import {test,expect} from 'bun:test';
import {fresh,settle,reframe,takeSteer,restore,axisAction,axisView,retainReceipts} from '../../src/clean/ledger.mjs';
import {validateBet,score,testAssertion,probabilityForBand,matchesTransferBand} from '../../src/clean/predicates.mjs';
import {registerAxis,ACTIVE_AXIS_LIMIT} from '../../src/clean/axes.mjs';
import {OVERCONFIDENT_MISSES} from '../../src/clean/wording.mjs';
import {evaluatePhi} from '../../src/clean/phi.mjs';
const bet=(k=8,value='yes',axes=[])=>({k,assertH0:{op:'contains',value},axes});
const result=t=>({content:[{type:'text',text:t}]});
const run=(s,b,t,id='test-'+s.next)=>settle(s,{tool:'fixture',callId:id,bet:b,result:result(t)});
test('proper score and sharp typed assertions',()=>{expect(score(.9,false).surprise).toBeCloseTo(3.3219,3);expect(score(.5,true).entropy).toBe(1);expect(validateBet(bet(10))).toBeTruthy();expect(validateBet(bet(5))).toBeNull();expect(testAssertion({op:'number',cmp:'gt',value:3},result('4')).truth).toBe(true);expect(testAssertion({op:'number',cmp:'gt',value:3},result('unknown')).valid).toBe(false);});
test('score settlement and duplicate surprise does not award combo',()=>{let s=fresh();run(s,bet(),'no','a');expect(s.combo.hits).toBe(1);expect(s.pending.length).toBe(1);run(s,bet(),'no','b');expect(s.combo.hits).toBe(1);expect(s.valid).toBe(2);expect(s.brier).toBeCloseTo(1.445);expect(takeSteer(s)).toContain('reframe');expect(takeSteer(s)).toBeNull();});
test('invalid experiment excluded, valid failing test counts',()=>{let s=fresh();const b=bet();settle(s,{tool:'fixture',callId:'1',bet:b,result:{isError:true,details:{code:'ENOENT'},content:[{type:'text',text:'not found'}]}});expect(s.invalid).toBe(1);expect(s.valid).toBe(0);settle(s,{tool:'fixture',callId:'2',bet:{...b,assertH0:{op:'exitCode',cmp:'eq',value:0}},result:{isError:true,details:{exitCode:1},content:[{type:'text',text:'test failed'}]}});expect(s.valid).toBe(1);expect(s.combo.active).toBe(true);});
test('phi comparison and no arbitrary function invocation',()=>{expect(evaluatePhi('delay < window',{delay:6,window:10})).toBe(true);expect(evaluatePhi('len(trim(x)) == 0','  ')).toBe(true);expect(()=>evaluatePhi('process.exit()',{})).toThrow();});
test('separate collapse and fresh transfer required; real transfer updates axis',()=>{let s=fresh();run(s,bet(8,'expected'),'{"delay":6,"window":1}','1');const hyp=value=>({kind:'hypothetical',value});const a={badId:'B1',phi:'delay < window',separate:{ref:hyp({delay:0,window:10})},collapse:{u:hyp({delay:1,window:10}),v:hyp({delay:2,window:20}),sameOutcomeBecause:'both within limit'},transfer:{wNew:hyp({delay:10,window:20}),assertH0:{op:'contains',value:'window'},k:6}};expect(reframe(s,{...a,phi:'true'}).ok).toBe(false);expect(reframe(s,{...a,collapse:{u:hyp({delay:1,window:10}),v:hyp({delay:1,window:10})}}).ok).toBe(false);const good=reframe(s,a);expect(good.ok).toBe(true);expect(good.axis.status).toBe('provisional');run(s,{assertH0:a.transfer.assertH0,k:6,transferOf:good.axis.id},'{"delay":10,"window":20}','2');expect(axisView(s,s.axes[0].id).status).toBe('supported');expect(s.transfer).toBeNull();expect(axisView(s,s.axes[0].id).transferReceipt).toBe('B3');});
test('three informative confirmations settle a combo',()=>{let s=fresh();run(s,bet(),'no');for(let i=0;i<3;i++)run(s,bet(6,'yes'),'yes'+i,`id${i}`);expect(s.combo.active).toBe(false);expect(takeSteer(s)).toContain('Combo settled');expect(restore(s).valid).toBe(4);});
test('genuine transfer mismatch cannot support an axis; explicit link required',()=>{
 let s=fresh();run(s,bet(8,'expected'),'{"delay":6,"window":1}','1');takeSteer(s);const hyp=value=>({kind:'hypothetical',value});const a={badId:'B1',phi:'delay < window',separate:{ref:hyp({delay:0,window:10})},collapse:{u:hyp({delay:1,window:10}),v:hyp({delay:2,window:20}),sameOutcomeBecause:'both within limit'},transfer:{wNew:hyp({delay:10,window:20}),assertH0:{op:'contains',value:'window'},k:6}};const out=reframe(s,a);expect(out.ok).toBe(true);expect(s.review).toBeNull();run(s,{assertH0:a.transfer.assertH0,k:6},'{"delay":99,"window":1}','2');expect(axisView(s,s.axes[0].id).status).toBe('provisional');run(s,{assertH0:a.transfer.assertH0,k:6,transferOf:out.axis.id},'{"delay":99,"window":1}','3');expect(axisView(s,s.axes[0].id).status).toBe('challenged');expect(axisView(s,s.axes[0].id).expectedPhi).toBe(true);expect(axisView(s,s.axes[0].id).transferPhi).toBe(false);
});
test('unsuccessful filing does not consume any evidence allowance or clear the review',()=>{
 const s=fresh();run(s,bet(),'no');takeSteer(s);const saved=structuredClone(s.review);
 for(let i=0;i<3;i++)expect(reframe(s,{}).ok).toBe(false);
 expect(s.review).toEqual(saved);expect(s.review.ids).toEqual(['B1']);
});
test('unexpected low entropy results are not described as confirmations',()=>{let s=fresh();for(let i=0;i<5;i++)run(s,bet(9,'present'+i),'different'+i);expect(takeSteer(s)).toContain(OVERCONFIDENT_MISSES);});
test('unmeasured host error is not a rewarding discovery',()=>{let s=fresh();const row=settle(s,{tool:'fixture',callId:'1',bet:bet(),result:{isError:true,content:[{type:'text',text:'file could not be opened'}]}});expect(row.valid).toBe(false);expect(s.combo.active).toBe(false);expect(s.invalid).toBe(1);});
test('oversize surprise remains reviewable with a real linked evidence probe',()=>{let s=fresh();run(s,bet(9,'expected'),'x'.repeat(65537));takeSteer(s);expect(s.review.ids).toEqual(['B1']);const q=run(s,bet(6,'delay'),'{"delay":6,"window":1}','probe');s.review.support[q.id]='B1';const hyp=value=>({kind:'hypothetical',value});const re=reframe(s,{badId:q.id,phi:'delay < window',separate:{ref:hyp({delay:0,window:10})},collapse:{u:hyp({delay:1,window:10}),v:hyp({delay:2,window:20}),sameOutcomeBecause:'both within limit'},transfer:{wNew:hyp({delay:10,window:20}),assertH0:{op:'contains',value:'window'},k:6}});expect(re.ok).toBe(true);expect(re.axis.originBadId).toBe('B1');expect(s.review).toBeNull();});
test('different output noise without new predicate evidence does not inflate combo',()=>{let s=fresh();run(s,bet(),'no, time=2');run(s,bet(),'no, time=3');expect(s.combo.hits).toBe(1);});
const hyp=value=>({kind:'hypothetical',value});
function exampleAxis(state) {
 const bad=run(state,bet(8,'expected'),'{"delay":6,"window":1}');takeSteer(state);
 const proposal={badId:bad.id,phi:'delay < window',separate:{ref:hyp({delay:0,window:10})},
  collapse:{u:hyp({delay:1,window:10}),v:hyp({delay:2,window:20}),sameOutcomeBecause:'both within limit'},
  transfer:{wNew:hyp({delay:10,window:20}),assertH0:{op:'contains',value:'window'},k:6}};
 const a=reframe(state,proposal);expect(a.ok).toBe(true);return {a,proposal};
}
test('park/wake preserve immutable definitions, committed predictions, and scores',()=>{
 const s=fresh(),{a,proposal}=exampleAxis(s),id=a.axis.id;
 const def=structuredClone(s.axes[0]), pre=JSON.stringify(s);
 expect(axisAction(s,{op:'park',id,reason:'change focus'}).ok).toBe(false);
 expect(JSON.stringify(s)).toBe(pre);
 const parked=axisAction(s,{op:'park',id,untested:true,reason:'no independent sample in scope'});
 expect(parked.ok).toBe(true);expect(parked.axis.activity).toBe('parked');expect(parked.axis.status).toBe('untested');
 expect(s.predictionVerdicts[0].commitment.assertH0).toEqual(proposal.transfer.assertH0);
 expect(s.transfer).toBeNull();expect(s.axes[0]).toEqual(def);expect(Object.isFrozen(s.axes[0].values)).toBe(true);
 const scores=[s.brier,s.valid,s.invalid,s.combo.hits];
 expect(axisAction(s,{op:'wake',id,reason:'new evidence may arrive'}).ok).toBe(true);
 expect(axisAction(s,{op:'wake',id,reason:'same request'}).ok).toBe(true);
 expect(s.axisEvents.length).toBe(2);expect(s.predictionVerdicts.length).toBe(1);
 expect(axisView(s,id).activity).toBe('active');expect(axisView(s,id).status).toBe('untested');
 expect([s.brier,s.valid,s.invalid,s.combo.hits]).toEqual(scores);
});
test('replace explicitly switches active view, does not transfer credit, and refuses a cycle atomically',()=>{
 const s=fresh(),{a,proposal}=exampleAxis(s),id=a.axis.id;
 const transfer={k:6,assertH0:proposal.transfer.assertH0,transferOf:id};
 const row=run(s,transfer,'{"delay":10,"window":20}');
 expect(axisView(s,id).lastPrediction.receiptId).toBe(row.id);
 registerAxis(s,{id:'A99',phi:'delay <= window',signature:'other'});
 expect(axisAction(s,{op:'replace',id,withId:'A99',reason:'also examine equality'}).ok).toBe(true);
 expect(axisView(s,id).activity).toBe('parked');expect(axisView(s,id).status).toBe('supported');
 expect(axisView(s,'A99').status).toBe('provisional');
 const copy=restore(JSON.parse(JSON.stringify(s))),before=JSON.stringify(copy);
 expect(axisAction(copy,{op:'replace',id:'A99',withId:id,reason:'reverse'}).ok).toBe(false);
 expect(JSON.stringify(copy)).toBe(before);
 expect(copy.activeIds).toEqual(['A99']);expect(copy.predictionVerdicts).toEqual(s.predictionVerdicts);
});
test('capacity parks optional coordinates; an open transfer and its references remain accessible',()=>{
 const s=fresh(),{a}=exampleAxis(s);const pinned=a.axis.id;
 for(let i=0;i<ACTIVE_AXIS_LIMIT+2;i++)registerAxis(s,{id:'extra'+i,phi:'x',signature:'fixture'+i});
 expect(s.activeIds).toHaveLength(ACTIVE_AXIS_LIMIT);expect(s.axes).toHaveLength(ACTIVE_AXIS_LIMIT+3);
 expect(s.activeIds).toContain(pinned);expect(s.activeIds).not.toContain('extra0');
 expect(axisView(s,'extra0').activity).toBe('parked');
 for(let i=0;i<140;i++)run(s,bet(5,'yes'),'yes');
 expect(s.receipts.some(r=>r.id===a.axis.badId)).toBe(true);
 expect(retainReceipts(s,s.receipts)).toHaveLength(129);
 expect(s.transfer.axisId).toBe(pinned);
});
test('v1 snapshot migrates its actual verdict; missing historical wager is not manufactured',()=>{
 const raw=fresh();delete raw.axisSchema;delete raw.activeIds;delete raw.predictionVerdicts;delete raw.axisEvents;
 raw.axes=[{id:'A4',phi:'x > 0',status:'challenged',transferPhi:false,expectedPhi:true,transferReceipt:'B7',transferOutcome:true}];
 const s=restore(raw),v=axisView(s,'A4');
 expect(s.axisSchema).toBe(2);expect(v.activity).toBe('active');expect(v.lastPrediction.migrated).toBe(true);
 expect(v.transferReceipt).toBe('B7');expect(v.lastPrediction.commitment).toBeUndefined();
 expect(Object.hasOwn(s.axes[0],'status')).toBe(false);
 expect(restore(s).predictionVerdicts).toEqual(s.predictionVerdicts);
});
test('same receipt replay after restore, even past the display window, cannot change scores or issue new credit',()=>{
 const s=fresh();const orig=run(s,bet(),'no','same-call');takeSteer(s);
 for(let i=0;i<140;i++)run(s,bet(6,'yes'),'yes');
 // In an already completed group, it is fine for the raw receipt to leave memory.
 s.review=null;s.receipts=retainReceipts(s,s.receipts);expect(s.receipts.some(r=>r.id===orig.id)).toBe(false);
 const copy=restore(JSON.parse(JSON.stringify(s))),before=JSON.stringify(copy);
 const replay=run(copy,bet(),'no','same-call');expect(replay.id).toBe(orig.id);expect(replay.replayed).toBe(true);
 expect(JSON.stringify(copy)).toBe(before);
});
test('registered herdReview remains read-only without action and lifecycle survives host snapshot restore',async()=>{
 const {activate}=await import('../../src/clean/host.mjs');
 const prior={v:1,next:8,valid:1,invalid:0,brier:.81,recent:[],axes:[{id:'A4',phi:'x > 0',status:'supported',transferReceipt:'B7',transferPhi:true,expectedPhi:true}],pending:[]};
 const events=[{type:'custom',customType:'herd-clean-break-transition-v1',data:{state:prior,receipt:{id:'B7',tool:'fixture',callId:'old',valid:true}}}];
 const manager={getBranch:()=>events,getSessionId:()=>'one',appendCustomEntry:(customType,data)=>events.push({type:'custom',customType,data})};
 // Test the production extension's registered callback with in-memory OMP
 // event/storage interfaces. No server, tools, external process or model.
 const load=()=>{const reg=new Map(),node={optional(){return this;},int(){return this;},min(){return this;},max(){return this;},strict(){return this;},describe(){return this;}},z=new Proxy({},{get:()=>()=>node});
  activate({zod:z,on(){},registerTool:t=>reg.set(t.name,t)});
  return args=>reg.get('herdReview').execute('local',args,null,null,{session:{agent:{},sessionManager:manager}});};
 const review=load();const original=await review({});expect(original.details.axes[0].status).toBe('supported');expect(events.length).toBe(1);
 const parked=await review({action:{op:'park',id:'A4',reason:'different task'}});
 expect(parked.details.parkedCount).toBe(1);expect(events.at(-1).data.state.predictionVerdicts[0].receiptId).toBe('B7');
 expect(events.at(-1).data.state.settledCallIds['["fixture","old"]']).toBe('B7');
 const resumed=load();expect((await resumed({})).details.recentlyParked[0].latestPrediction.status).toBe('supported');
 const woken=await resumed({action:{op:'wake',id:'A4',reason:'new relevant evidence'}});
 expect(woken.details.axes[0].activity).toBe('active');expect(woken.details.axes[0].latestPrediction.receiptId).toBe('B7');
 expect(woken.details.valid).toBe(1);
});
test('new wagers accept exactly ten integer levels; every midpoint and score is finite',()=>{
 for(let k=0;k<10;k++){
  const wager=bet(k),p=(k+.5)/10;
  expect(validateBet(wager)).toBeNull();expect(probabilityForBand(k)).toBe(p);
  for(const [text,truth] of [['yes',true],['no',false]]){
   const state=fresh(),r=run(state,wager,text);
   expect(r.k).toBe(k);expect(r.p).toBe(p);expect(r.brier).toBeCloseTo((p-Number(truth))**2,12);
   expect(Number.isFinite(r.surprise)&&Number.isFinite(r.entropy)).toBe(true);
  }
 }
 for(const k of [undefined,null,NaN,Infinity,-1,10,2.1,'9']){
  expect(validateBet(bet(k===undefined?null:k))).toBeTruthy();
  expect(()=>probabilityForBand(k)).toThrow();
 }
 const old={...bet(6),p:.8196096};delete old.k;
 expect(validateBet(old)).toBeTruthy();expect(validateBet({...old,k:8})).toBeTruthy();
 expect(score(probabilityForBand(7),false).surprise).toBe(2);
});
test('historical decimal receipt remains exact through restoration and legacy replay',()=>{
 const oldP=.8196096,oldWager={p:oldP,assertH0:{op:'contains',value:'yes'},ifRejected:'legacy decision; preserve verbatim'},
 row={id:'B1',tool:'fixture',callId:'old-decimal',valid:true,p:oldP,assertH0:oldWager.assertH0,truth:false,...score(oldP,false),ifRejected:oldWager.ifRejected,text:'no'};
 const old=fresh();old.receipts=[row];old.valid=1;old.brier=row.brier;old.next=2;delete old.axisSchema;delete old.settledCallIds;
 const s=restore(old),before=JSON.stringify(s);
 expect(s.receipts[0]).toEqual(row);expect(Object.hasOwn(s.receipts[0],'k')).toBe(false);
 const replay=run(s,oldWager,'no',row.callId);expect(replay.replayed).toBe(true);expect(JSON.stringify(s)).toBe(before);
 expect(()=>run(s,oldWager,'no','new-call')).toThrow();expect(JSON.stringify(s)).toBe(before);
 const now=run(s,bet(8),'yes','new-band');expect(now.p).toBe(.85);expect(now.k).toBe(8);expect(s.receipts[0].p).toBe(oldP);
});
test('a pending legacy pledge keeps its exact probability separate from the new observation midpoint',()=>{
 const orig=fresh(),{a,proposal}=exampleAxis(orig),id=a.axis.id,legacyP=.8196096;
 delete orig.transfer.k;orig.transfer.p=legacyP;orig.transfer.ifRejected='historical branch, not a new input';
 const originalPledge=structuredClone(orig.transfer),s=restore(orig);
 expect(matchesTransferBand(s.transfer,7)).toBe(false);expect(matchesTransferBand(s.transfer,8)).toBe(true);
 const row=run(s,{k:8,assertH0:proposal.transfer.assertH0,transferOf:id},'{"delay":10,"window":20}');
 const v=axisView(s,id).lastPrediction;
 expect(v.commitment).toEqual(originalPledge);expect(Object.hasOwn(v.commitment,'k')).toBe(false);
 expect(v.observationK).toBe(8);expect(v.observationP).toBe(.85);expect(row.p).toBe(.85);
 expect(v.status).toBe('supported');expect(s.transfer).toBeNull();
});
test('a prediction needs no contingent plan; surprising matches and rejections prompt the same review',()=>{
 for(const [low,high] of [[0,9],[1,8],[2,7]]){
  const yes=fresh(),no=fresh(),positive=run(yes,bet(low),'yes'),negative=run(no,bet(high),'no');
  expect(positive.strong).toBe(true);expect(negative.strong).toBe(true);
  expect(positive.surprise).toBeCloseTo(negative.surprise,12);
  expect(positive.brier).toBeCloseTo(negative.brier,12);
  expect(yes.pending.map(e=>e.type)).toEqual(no.pending.map(e=>e.type));
  expect(yes.combo.hits).toBe(no.combo.hits);
  expect(takeSteer(yes)).toContain('unexpected match');expect(takeSteer(no)).toContain('unexpected rejection');
  expect(yes.review.ids).toEqual(no.review.ids);
  expect(Object.hasOwn(positive,'ifRejected')||Object.hasOwn(negative,'ifRejected')).toBe(false);
 }
 const state=fresh(),{a}=exampleAxis(state);
 expect(Object.hasOwn(state.transfer,'ifRejected')).toBe(false);expect(a.text.includes('On rejection')).toBe(false);
});
test('legacy 97-attempt exhausted scope takes real probes and closes once, without re-opening, scoring or rewriting the past',()=>{
 const original=fresh();original.next=7;run(original,bet(9,'mismatch'),'Runner error: missing result','run-7');takeSteer(original);
 Object.assign(original.review,{attempts:97,probeCredit:0,probeUsed:true});const origReceipt=structuredClone(original.receipts[0]);
 const s=restore(JSON.parse(JSON.stringify(original)));const saved=structuredClone(s.review);
 expect(reframe(s,{badId:'B7',openQuestion:'Did the probe run?'}).ok).toBe(false);
 expect(s.review).toEqual(saved);
 const b8=run(s,{...bet(6,'delta'),reviewProbeFor:'B7'},'delta missing; measuring again','run-8');
 const b9=run(s,{...bet(6,'delta'),reviewProbeFor:'B7'},'delta = 4','run-9');
 expect(s.review.support).toEqual({[b8.id]:'B7',[b9.id]:'B7'});
 const scores=[s.valid,s.brier,s.combo.hits,s.next];
 const finding={kind:'local',receiptId:'B9',quote:'delta = 4',conclusion:'The repaired probe now returns a delta, in this case 4.'};
 expect(reframe(s,{badId:'B7',finding:{...finding,quote:'delta = 0'}}).ok).toBe(false);
 expect(reframe(s,{badId:'B7',finding}).ok).toBe(true);
 expect(s.reviewHistory.at(-1)).toMatchObject({attempts:97,probeCredit:0,probeUsed:true,result:'closed-local',selected:'B7',finding});
 expect(reframe(s,{badId:'B7',finding}).ok).toBe(false);
 expect(s.review).toBeNull();expect(s.axes).toHaveLength(0);expect(s.transfer).toBeNull();
 expect(s.receipts[0]).toEqual(origReceipt);expect([s.valid,s.brier,s.combo.hits,s.next]).toEqual(scores);
});
test('instrument, limit, and local fixes are distinct; fake, stale, and unrelated evidence cannot close siblings',()=>{
 const s=fresh();const b1=run(s,bet(9,'late'),'reports early');const b2=run(s,bet(9,'large'),'small');takeSteer(s);
 const f={kind:'local',receiptId:b2.id,quote:'small',conclusion:'only observed early output'};
 for(const finding of [f,{...f,receiptId:b1.id,quote:'reports early'},{...f,receiptId:'B404'},{...f,kind:'limit',receiptId:b1.id,quote:'invented'}])
   expect(reframe(s,{badId:b1.id,finding}).ok).toBe(false);
 expect(s.review.ids).toEqual(['B1','B2']);
 const reading=settle(s,{tool:'fixture',callId:'bad',bet:{...bet(),reviewProbeFor:b1.id},error:new SyntaxError('bad input')});
 const diag={receiptId:reading.id,quote:'syntax error before result',conclusion:'This probe produced no usable product result.'};
 expect(reframe(s,{badId:b1.id,finding:{kind:'local',...diag}}).ok).toBe(false);
 expect(reframe(s,{badId:b1.id,finding:{kind:'instrument',...diag}}).ok).toBe(true);
 expect(s.review.ids).toEqual(['B2']);expect(s.axes).toHaveLength(0);
 expect(reframe(s,{badId:b2.id,finding:{kind:'limit',receiptId:b2.id,quote:'small',conclusion:'Only this small case was observed; no general rule.'}}).ok).toBe(true);
 expect(s.review).toBeNull();expect(s.predictionVerdicts.length).toBe(0);
});
test('restore a historical worksheet and finish a complete axis without clearing a different surprise',()=>{
 const s=fresh();run(s,bet(9,'expected'),'runner stopped');takeSteer(s);
 s.investigations.B1={id:'B1',phase:'investigating',evidence:[],draft:{badId:'B1'},conjectures:['old idea']};s.review=null;
 const b2=run(s,{...bet(6,'window'),reviewProbeFor:'B1'},'{"delay":6,"window":1}');run(s,bet(9,'other'),'new contrast');takeSteer(s);
 const spec={badId:b2.id,phi:'delay < window',separate:{ref:hyp({delay:0,window:10})},
 collapse:{u:hyp({delay:1,window:10}),v:hyp({delay:2,window:20}),sameOutcomeBecause:'both within limit'},
 transfer:{wNew:hyp({delay:10,window:20}),assertH0:{op:'contains',value:'window'},k:6}};
 const before=structuredClone(s.investigations.B1);expect(reframe(s,{badId:'B1',phi:'true'}).ok).toBe(false);expect(s.investigations.B1).toEqual(before);
 const a=reframe(s,spec);expect(a.ok).toBe(true);expect(a.axis.status).toBe('provisional');
 expect(s.review.ids).toEqual(['B3']);expect(s.investigations.B1.phase).toBe('axis-proposed');expect(s.investigations.B1.conjectures).toEqual(['old idea']);
 expect(s.predictionVerdicts).toHaveLength(0);
 run(s,{...bet(6,'window'),transferOf:a.axis.id,reviewProbeFor:'B3'},'{"delay":10,"window":20}');
 expect(axisView(s,a.axis.id).status).toBe('supported');
});
