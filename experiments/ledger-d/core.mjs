import {taskPath,observationSchema,updateTodoData,renderTodoSummary} from '../plan-910/core.mjs';
// Both books are ordinary working records. The reducer never touches tool
// results, session messages, permissions or files outside its own state.
const pathPattern = /^\/(todo|hindsight)(\/[a-z0-9][a-z0-9-]*){0,2}$/;
const ancestors = p => p.slice(0, p.lastIndexOf('/'));
const isRoot = p => /^\/(todo|hindsight)$/.test(p);
const inTree = (p, root) => p === root || p.startsWith(root + '/');
const fail = message => { throw new Error(message); };
export const make = () => ({ '/todo': {text:'Todo'}, '/hindsight': {text:'Hindsight'} });
function path(p) {
  if (typeof p !== 'string' || p.length > 512 || !pathPattern.test(p)) fail('Use at most two levels below the book: /todo/phase/task or /hindsight/axis/value. Split dimensions instead of nesting a third level.');
  return p;
}
function body(b) {
  if (!b || typeof b.text !== 'string' || !b.text.trim() || Object.keys(b).some(k=>!['text','status','budget'].includes(k))) fail('Body needs nonempty text and may include status.');
  if (b.status !== undefined && !['open','in_progress','done'].includes(b.status)) fail('status must be open, in_progress or done.');
  return {text:b.text,...(b.status!==undefined?{status:b.status}:{})};
}
function mutate(s, x, prune) {
  const p = path(x.path);
  if (isRoot(p)) fail('The two book roots are fixed.');
  if (x.op === 'PUT') {
    if (x.sub !== undefined) fail('PUT does not accept sub.');
    if (!Object.hasOwn(s, ancestors(p))) {const parent=ancestors(p);s[parent]={text:parent.slice(parent.lastIndexOf('/')+1)};}
    const prev=s[p];s[p] = body(x.body);
    updateTodoData(s,p,prev,x.body,x.observation);
  } else if (x.op === 'DELETE') {
    if (x.body !== undefined || x.observation !== undefined || x.sub !== undefined) fail('DELETE accepts only op and path.');
    if (!Object.hasOwn(s,p)) fail('No such node: ' + p);
    if(/^\/hindsight\/[^/]+\/[^/]+$/.test(p))prune.add(ancestors(p));
    for (const k of Object.keys(s)) if (inTree(k,p)) delete s[k];
  } else fail('Transactions contain PUT and DELETE only.');
}
export function apply(state, operation) {
  if (operation.op === 'GET') {
    if (operation.body !== undefined || operation.observation !== undefined || operation.sub !== undefined) fail('GET accepts only op and path.');
    const p = path(operation.path);
    if (!Object.hasOwn(state,p)) fail('No such node: ' + p);
    return {state, view: Object.fromEntries(Object.entries(state).filter(([k])=>inTree(k,p)).map(([k,v])=>[k,k==='/todo'?renderTodoSummary(v):v]))};
  }
  const next = structuredClone(state),prune=new Set();
  if (['DIM','MERGE','SPLIT'].includes(operation.op)) {
    if (operation.path !== undefined || operation.body !== undefined || operation.observation !== undefined) fail(operation.op + ' accepts only op and sub.');
    if (!Array.isArray(operation.sub) || operation.sub.length < 2) fail('Provide a sequence of at least two PUT/DELETE operations.');
    for (const x of operation.sub) mutate(next,x,prune);
  } else mutate(next,operation,prune);
  for(const p of prune)if(!Object.keys(next).some(k=>k.startsWith(p+'/')))delete next[p];
  for(const p of Object.keys(next))if(/^\/hindsight\/[^/]+$/.test(p)&&Object.keys(next).filter(k=>k.startsWith(p+'/')).length===0)fail('An axis must contain at least one value: '+p+'. Use DIM to establish a genuine distinction in one transaction.');
  return {state:next, view:next['/todo'].observations?{...next,'/todo':renderTodoSummary(next['/todo'])}:next};
}
export function schema(z, mutationOnly=false) {
  const path = z.string().regex(pathPattern).max(512).describe('Book + at most two slugs: /todo/phase/task or /hindsight/axis/value');
  const bodySchema = z.object({
    text: z.string().min(1),
    status: z.enum(['open','in_progress','done']).optional(),
    budget: z.number().int().nonnegative().optional()
  }).strict();
  const mut = z.object({
    op: z.enum(['PUT','DELETE']),
    path,
    body: bodySchema.optional(),
    observation: observationSchema(z).optional()
  }).strict();
  return z.object({
    op: z.enum(mutationOnly ? ['PUT','DELETE','DIM','MERGE','SPLIT'] : ['GET','PUT','DELETE','DIM','MERGE','SPLIT']),
    path: path.optional(),
    body: bodySchema.optional(),
    observation: observationSchema(z).optional(),
    sub: z.array(mut).min(2).optional()
  }).strict();
}

// The hindsight metadata is a working note set, independent of the todo book.
export const hindsightMode = 'both';
const valuePathPattern = /^\/hindsight\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const slugPattern = /^[a-z0-9][a-z0-9-]*$/;
export function hindsightSchema(z) {
  const put = z.object({op:z.literal('PUT'),path:z.string().regex(valuePathPattern).max(512)}).strict();
  const slug=z.string().regex(slugPattern).max(512);
  const replace=z.object({op:z.literal('REPLACE'),axes:z.record(z.string(),z.array(slug))}).strict();
  const variants = [z.literal('sorry')];
  if(hindsightMode!=='replace')variants.unshift(put);
  if(hindsightMode!=='append')variants.unshift(replace);
  return z.union(variants);
}
function appendValue(state,p) {
  if(typeof p!=='string'||p.length>512||!valuePathPattern.test(p))fail('Use /hindsight/<axis>/<value> with meaningful slugs.');
  if(Object.hasOwn(state,p))return;
  const a=ancestors(p);
  if(!Object.hasOwn(state,a))state[a]={text:a.slice(a.lastIndexOf('/')+1)};
  state[p]={text:p.slice(p.lastIndexOf('/')+1)};
}
export function reflect(state, op) {
  if(op==='sorry')return state;
  const next=structuredClone(state);
  if(op?.op==='PUT'&&hindsightMode!=='replace') {
    if(Object.keys(op).some(k=>!['op','path'].includes(k)))fail('PUT contains only op and path.');
    appendValue(next,op.path);
  } else if(op?.op==='REPLACE'&&hindsightMode!=='append') {
    if(Object.keys(op).some(k=>!['op','axes'].includes(k))||!op.axes||typeof op.axes!=='object'||Array.isArray(op.axes))fail('REPLACE needs axes as a record of value slug arrays.');
    for(const p of Object.keys(next))if(p.startsWith('/hindsight/'))delete next[p];
    for(const [a,values] of Object.entries(op.axes)) {
      if(!slugPattern.test(a)||!Array.isArray(values))fail('Use an axis slug mapped to value slugs.');
      for(const v of values) {
        if(typeof v!=='string'||!slugPattern.test(v))fail('Use a meaningful value slug.');
        appendValue(next,'/hindsight/'+a+'/'+v);
      }
    }
  } else fail('Invalid hindsight operation.');
  return next;
}

// Display only: no Cartesian product is enumerated and no work record is changed.
export function renderHindsight(state) {
  const root='/hindsight/';
  const entries=Object.entries(state).filter(([p])=>p.startsWith(root));
  const axes=entries.filter(([p])=>!p.slice(root.length).includes('/'));
  return '\u0000\uFEFF'+(axes.map(([p,node])=>{
    const values=entries.filter(([q])=>q.startsWith(p+'/'));
    if(!values.length)return '{'+p.slice(root.length)+': no values yet}';
    const slug=p.slice(root.length),title=node.text!==slug?JSON.stringify(node.text)+': ':'';
    return title+'{'+values.map(([q,v])=>q.slice(root.length)+': '+JSON.stringify(v.text)).join(', ')+'}';
  }).join(' × ')||'{}');
}

// Validate only coordinates. Whether a combination is genuinely new and
// informative is a reasoning judgment, not something a path comparison proves.
export function checkCombination(state, paths) {
  if(!Array.isArray(paths))fail('Choose a combination as a path array.');
  const populated=new Set(Object.keys(state).filter(p=>/^\/hindsight\/[^/]+\/[^/]+$/.test(p)).map(ancestors));
  const axes=new Set();
  for(const p of paths){
    if(!/^\/hindsight\/[^/]+\/[^/]+$/.test(path(p))||!Object.hasOwn(state,p))fail('Choose an existing hindsight value: '+p);
    const a=ancestors(p);if(axes.has(a))fail('Choose only one value per axis: '+a);
    axes.add(a);
  }
  if(axes.size!==populated.size)fail('Choose one value from every populated axis.');
  return paths;
}

// The Cartesian product is counted, never enumerated. Path slugs are the
// coordinate identities. Only previously accepted tuples that are still valid
// in the current geometry contribute to the visited count.
const tupleKey = paths => JSON.stringify([...paths].sort());
function currentExploration(state, history) {
 const sizes=new Map();
 for(const p of Object.keys(state))if(/^\/hindsight\/[^/]+\/[^/]+$/.test(p)){
  const a=ancestors(p);sizes.set(a,(sizes.get(a)??0n)+1n);
 }
 let total=1n;for(const size of sizes.values())total*=size;
 const seen=new Set();
 for(const paths of history){
  if(!Array.isArray(paths))continue;
  try{checkCombination(state,paths);seen.add(tupleKey(paths));}catch{}
 }
 return {total,seen};
}
export function renderExploration(state, history) {
 const {total,seen}=currentExploration(state,history);
 const count=BigInt(seen.size), tenths=(count*1000n+total/2n)/total;
 return `Exploration: ${count}/${total} (${tenths/10n}.${tenths%10n}%)`;
}
export function checkNovelCombination(state, proposal, history) {
 const {total,seen}=currentExploration(state,history);
 const remaining=total-BigInt(seen.size);
 if(remaining===0n)fail('Every legal combination has already been considered. Your hindsight is embarrassingly shallow! Open up the problem space: discover consequential distinctions, not empty axes. Do not excuse this failure to find a new combination.');
 checkCombination(state,proposal);
 if(seen.has(tupleKey(proposal)))fail('That combination was already considered; select an unconsidered one.');
 return proposal;
}
