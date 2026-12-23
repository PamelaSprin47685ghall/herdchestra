// Pure planning ledger. No execution, authorization, network, or tool dispatch.
export const PANHANDLE_WARNING = 'Panhandling is discredit, not rescue.';
export const emptyPlan = () => ({items: {}, events: {}, outside: {count:0, points:0}});
const own=(o,k)=>Object.hasOwn(o,k);
function key(v) { if(typeof v!=='string'|| !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(v)||['constructor','prototype'].includes(v)) throw Error('Invalid identifier'); return v; }
function points(v,positive=false) { if(!Number.isSafeInteger(v)||v<(positive?1:0)) throw Error('Invalid planning points'); return v; }
function plus(a,b){return points(a+b);}
export function createItem(s,{id,title,budget}) {
  id=key(id); points(budget);
  if(typeof title!=='string'||!title.trim()) throw Error('Title required');
  if(own(s.items,id)) throw Error('Already exists');
  return {...s,items:{...s.items,[id]:{title,budget,recorded:0,status:'open'}}};
}
export function closeItem(s,id) {
  id=key(id); if(!own(s.items,id)) throw Error('Unknown plan item');
  return {...s,items:{...s.items,[id]:{...s.items[id],status:'closed'}}};
}
// Records a historical planning observation only. Points are bookkeeping units.
export function recordObservation(s,{id,item=null,amount}) {
  id=key(id); if(item!==null) item=key(item); points(amount,true);
  if(own(s.events,id)) {
    const old=s.events[id];
    if(old.item!==item||old.amount!==amount) throw Error('Conflicting observation ID');
    return {state:s,receipt:old};
  }
  const task=item===null?null:s.items[item];
  if(item!==null&&!own(s.items,item)) throw Error('Unknown plan item');
  const remaining=task&&task.status==='open'?Math.max(0,task.budget-task.recorded):0;
  const within=Math.min(remaining,amount), outside=amount-within;
  const recorded=task?plus(task.recorded,amount):0;
  const total={count:plus(s.outside.count,outside>0?1:0),points:plus(s.outside.points,outside)};
  const receipt={id,item,amount,within,outside,warning:outside>0?PANHANDLE_WARNING:null};
  return {state:{items:task?{...s.items,[item]:{...task,recorded}}:s.items,events:{...s.events,[id]:receipt},outside:total},receipt};
}
