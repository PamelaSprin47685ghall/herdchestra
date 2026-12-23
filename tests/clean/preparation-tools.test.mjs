import { test, expect } from 'bun:test';
import {activate} from '../../src/clean/host.mjs'; // frozen v1 regression, independent of the selected experiment

test('preparation and control tools stay native; only observations earn prediction receipts', async () => {
  const events = new Map(), writes = [], calls = [], branch = [];
  const node = new Proxy({}, {get: () => () => node});
  const z = new Proxy({}, {get: () => () => node});
  const native = name => ({
    name, parameters: {type: 'object', additionalProperties: false, properties: {text: {type: 'string'}}},
    async execute(id, args) {
      calls.push({name, id, args});
      if (args.text === 'fail') throw Error('native edit failed');
      return {content: [{type: 'text', text: args.text ?? 'ok'}]};
    },
  });
  const preparations = ['write', 'edit', 'ast_edit'];
  const controls = ['goal','task','yield','wait','todo','ask','reframe','herdReview','report_issue'];
  const measurements = ['read','bash','ast_grep'];
  const tools = Object.fromEntries([...preparations,...controls,...measurements].map(n => [n,native(n)]));
  const originals = Object.fromEntries(Object.entries(tools).map(([k,t]) => [k,[t.parameters,t.execute]]));
  const sessionManager = {
    getSessionId: () => 's', getBranch: () => branch,
    appendCustomEntry: (customType,data) => branch.push({type:'custom',customType,data}),
    appendMessage: m => writes.push(m),
  };
  let beforeModel;
  const agent = {state: {tools: Object.values(tools), messages: []}, addBeforeModelCallHook: h => {beforeModel=h;}};
  const ctx = {session: {agent, sessionManager}};
  activate({zod:z, on:(event,handler)=>events.set(event,handler), registerTool() {}});
  events.get('session_start')({},ctx);
  for (const n of [...preparations,...controls]) {
    expect(tools[n].parameters).toBe(originals[n][0]);
    expect(tools[n].execute).toBe(originals[n][1]);
    expect(await tools[n].execute(n, {text:'ready'}, null, null, ctx)).toEqual({content:[{type:'text',text:'ready'}]});
  }
  expect(branch).toHaveLength(0);
  for (const n of measurements) {
    expect(tools[n].parameters.required).toContain('herdBet');
    const before = calls.length;
    expect((await tools[n].execute(n+'-no-bet', {}, null, null, ctx)).isError).toBe(true);
    expect(calls).toHaveLength(before);
    const value = n === 'bash' ? 'contradicted' : 'visible';
    const out = await tools[n].execute(n+'-measure', {text:'visible',herdBet:{k:9,assertH0:{op:'contains',value}}}, null, null, ctx);
    expect(out.content.length).toBe(2);
    expect(calls.at(-1).args).toEqual({text:'visible'});
    if (n === 'bash') break;
  }
  // A real observation opened a review. Native preparation cannot spend that
  // review, erase it, create another one, or change calibration even on failure.
  beforeModel(null,{messages:[]});
  expect(writes.length).toBe(1);
  const last = branch.at(-1).data.state;
  expect(last.valid).toBe(2); expect(last.review).toBeTruthy();
  const saved = structuredClone(branch);
  for (const n of preparations) {
    expect((await tools[n].execute(n+'-prepare', {text:'ready'}, null, null, ctx)).content).toHaveLength(1);
    await expect(tools[n].execute(n+'-fail', {text:'fail'}, null, null, ctx)).rejects.toThrow('native edit failed');
  }
  expect(branch).toEqual(saved);
  // A read-like AST search is not an edit; a genuine review still gates it.
  expect(tools.ast_grep.parameters.required).toContain('herdBet');
  const held = await tools.ast_grep.execute('search', {text:'ready', herdBet:{k:8,assertH0:{op:'contains',value:'ready'}}},null,null,ctx);
  expect(held.isError).toBe(true);
  expect(held.content[0].text).toContain('You are in a REFRAME SCOPE.');
  for(const id of ['one','two']){
    const measured=await tools.ast_grep.execute(id,{text:'ready',herdBet:{k:6,assertH0:{op:'contains',value:'ready'},reviewProbeFor:'B2'}},null,null,ctx);
    expect(measured.isError).toBeUndefined();expect(measured.content).toHaveLength(2);expect(measured.content.at(-1).text).toContain('You are in a REFRAME SCOPE. Pending: B2.');
  }
  expect(branch.at(-1).data.state.review.support).toEqual({B3:'B2',B4:'B2'});
  expect(events.get('tool_call')({toolName:'goal',input:{op:'complete'}},ctx).block).toBe(true);
});
