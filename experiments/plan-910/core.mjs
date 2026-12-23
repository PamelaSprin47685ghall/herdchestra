// Ordinary ledger data only. No tool dispatch or execution hooks.
export const PANHANDLE_WARNING='Panhandling is discredit, not rescue.';
export const taskPath=/^\/todo\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const eventId=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const points=(n,min=0)=>{if(!Number.isSafeInteger(n)||n<min)throw Error('Invalid planning points.');return n;};
export function observationSchema(z){
  return z.object({id:z.string().regex(eventId),amount:z.number().int().positive(),for:z.string().regex(taskPath).optional()}).strict();
}
// The item has just one additional property, budget. Expenses are receipts in the same book.
export function updateTodoData(next,path,prev,body,observation) {
  const hasBudget=Object.hasOwn(body,'budget'), task=next[path];
  if(!taskPath.test(path)) {
    if(hasBudget||observation!==undefined)throw Error('Planning data belongs on /todo/<phase>/<task>.');return;
  }
  if(!hasBudget)throw Error('Todo item PUT requires an explicit budget, including edits.');
  task.budget=points(body.budget);
  if(observation===undefined)return;
  if(body.status===undefined && prev?.status!==undefined)task.status=prev.status;
  const e=observation;
  if(!e||typeof e!=='object'||Array.isArray(e)||typeof e.id!=='string'||!eventId.test(e.id)||
    Object.keys(e).some(k=>!['id','amount','for'].includes(k)))throw Error('Invalid historical planning observation.');
  const amount=points(e.amount,1), target=e.for??null;
  if(Object.hasOwn(e,'for')&&(typeof e.for!=='string'||!taskPath.test(e.for)))throw Error('Invalid planning attribution path.');
  const root=next['/todo'], notes=root.observations??[], prior=notes.find(x=>x.id===e.id);
  if(prior) {
    if(prior.for!==target||prior.amount!==amount)throw Error('Conflicting historical observation ID.');
    return;
  }
  const item=target===null?null:next[target];
  if(target!==null && !item)throw Error('Unknown planning attribution path.');
  const used=notes.filter(x=>x.for===target).reduce((sum,x)=>points(sum+x.amount),0);
  const remaining=item && item.status!=='done'?Math.max(0,(item.budget??0)-used):0;
  const outside=Math.max(0,amount-remaining);
  (root.observations??=[]).push({id:e.id,for:target,amount,outside});
}
export function renderTodoSummary(root){
  if(!root?.observations?.length)return root;
  const past=root.observations.filter(r=>r.outside>0);
  return {...root,panhandle:{count:past.length,points:past.reduce((a,r)=>points(a+r.outside),0),...(past.length?{warning:PANHANDLE_WARNING}:{})}};
}
