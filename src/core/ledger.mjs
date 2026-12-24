// Hindsight working-note reducer. It never touches tool
// results, session messages, permissions or files outside its own state.
const ancestors = p => p.slice(0, p.lastIndexOf('/'));
const fail = message => { throw new Error(message); };
export const make = () => ({ '/todo': {text:'Todo'}, '/hindsight': {text:'Hindsight'} });

// The hindsight metadata is a working note set, independent of the todo book.
const hindsightMode = 'both';
const valuePathPattern = /^\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const fullValuePathPattern = /^\/hindsight\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const slugPattern = /^[a-z0-9][a-z0-9-]*$/;
function toHindsightKey(p) {
  if (typeof p !== 'string' || p.length > 512) fail('Use /<axis>/<value> with meaningful slugs.');
  if (valuePathPattern.test(p)) return '/hindsight' + p;
  if (fullValuePathPattern.test(p)) return p;
  fail('Use /<axis>/<value> with meaningful slugs.');
}
export function hindsightSchema(z) {
  const slug = z.string().regex(slugPattern).max(512);
  const axes = z.record(z.string(), z.array(slug));
  const ops = [];
  if (hindsightMode !== 'append') ops.push('REPLACE');
  if (hindsightMode !== 'replace') ops.push('INTO');
  return z.object({ op: z.enum(ops), axes }).strict();
}
function appendValue(state,p) {
  const key=toHindsightKey(p);
  if(Object.hasOwn(state,key))return;
  const a=ancestors(key);
  if(!Object.hasOwn(state,a))state[a]={text:a.slice(a.lastIndexOf('/')+1)};
  state[key]={text:key.slice(key.lastIndexOf('/')+1)};
}
export function reflect(state, op) {
  const next=structuredClone(state);
  if(op?.op!=='INTO'&&op?.op!=='REPLACE')fail('Invalid hindsight operation.');
  if(op.op==='INTO'&&hindsightMode==='replace')fail('Invalid hindsight operation.');
  if(op.op==='REPLACE'&&hindsightMode==='append')fail('Invalid hindsight operation.');
  if(Object.keys(op).some(k=>!['op','axes'].includes(k))||!op.axes||typeof op.axes!=='object'||Array.isArray(op.axes))fail(op.op+' needs axes as a record of value slug arrays.');
  if(op.op==='REPLACE') {
    for(const p of Object.keys(next))if(p.startsWith('/hindsight/'))delete next[p];
  }
  for(const [a,values] of Object.entries(op.axes)) {
    if(!slugPattern.test(a)||!Array.isArray(values))fail('Use an axis slug mapped to value slugs.');
    for(const v of values) {
      if(typeof v!=='string'||!slugPattern.test(v))fail('Use a meaningful value slug.');
      appendValue(next,'/hindsight/'+a+'/'+v);
    }
  }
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
function checkCombination(state, paths) {
  if(!Array.isArray(paths))fail('Choose a combination as a path array.');
  const populated=new Set(Object.keys(state).filter(p=>/^\/hindsight\/[^/]+\/[^/]+$/.test(p)).map(ancestors));
  const axes=new Set();
  for(const p of paths){
    const key=toHindsightKey(p);
    if(!Object.hasOwn(state,key))fail('Choose an existing hindsight value: '+p);
    const a=ancestors(key);if(axes.has(a))fail('Choose only one value per axis: '+a);
    axes.add(a);
  }
  if(axes.size!==populated.size)fail('Choose one value from every populated axis.');
  return paths.map(toHindsightKey);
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
  try{seen.add(tupleKey(checkCombination(state,paths)));}catch{}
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
 const normalized=checkCombination(state,proposal);
 if(seen.has(tupleKey(normalized)))fail('That combination was already considered; select an unconsidered one.');
 return normalized;
}
