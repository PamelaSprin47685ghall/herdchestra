import {emptyPlan,createItem,closeItem,recordObservation} from './core.mjs';
const ENTRY='herd-plan-910-v1';
export function applyPlanOperation(state,args){
 switch(args.op){
  case 'GET':return {state,view:state};
  case 'PUT':{const s=createItem(state,{id:args.id,title:args.title,budget:args.budget});return {state:s,view:s.items[args.id]};}
  case 'DONE':{const s=closeItem(state,args.id);return {state:s,view:s.items[args.id]};}
  case 'RECORD':{const {state:s,receipt}=recordObservation(state,{id:args.id,item:args.for??null,amount:args.amount});return {state:s,view:{receipt,outside:s.outside}};}
  default:throw Error('Unknown planning operation');
 }
}
export function activatePlan(pi) {
 const z=pi.zod;
 const id=z.string().min(1), integer=z.number().int().nonnegative();
 const parameters=z.union([
  z.object({op:z.literal('GET')}).strict(),
  z.object({op:z.literal('PUT'),id,title:z.string().min(1),budget:integer}).strict(),
  z.object({op:z.literal('DONE'),id}).strict(),
  z.object({op:z.literal('RECORD'),id,for:id.optional(),amount:z.number().int().positive()}).strict(),
 ]);
 pi.registerTool({
  name:'plan_budget',label:'Plan budget and Panhandle records',
  description:'Record planning estimates and observations. PUT creates a planning item with estimated points; DONE marks it closed; GET reads the planning record; RECORD records a historical observation, with optional for identifying the planning item. Panhandling is discredit, not rescue. It records an exception, not additional points or authority. Keep planning separate from Hindsight.',
  parameters,loadMode:'essential',
  async execute(_id,args,_signal,_update,ctx) {
   const result=(text,err=false)=>({...(err?{isError:true}:{}),content:[{type:'text',text}]});
   try{
    const op=parameters.parse(args),m=ctx.sessionManager,sid=m.getSessionId();
    const before=m.getBranch().findLast(e=>e.type==='custom'&&e.customType===ENTRY&&e.data?.session===sid)?.data?.state??emptyPlan();
    const {state,view}=applyPlanOperation(before,op);
    if(state!==before)m.appendCustomEntry(ENTRY,{session:sid,state});
    return result(JSON.stringify(view));
   }catch(e){return result(e.message,true);}
  }
 });
}
