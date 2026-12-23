import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openWorkNoteTree } from "../../src/host/work-note-tree-store.mjs";
import { makeHindsight, reflect } from "../../src/core/domain/work-hindsight.mjs";

const put = (path) => ({ op: "PUT", path });
const replace = axes => ({ op: "REPLACE", axes });
const change = (op, combo) => current => ({
	state: reflect(current.state, op),
	history: [...current.history, combo],
	notice: { op: op.op, added: [combo[0]].filter(Boolean), removed: [] },
});
const fresh = () => ({ revision: 0, lastReplaceRevision:0, submittedAt: null, state: makeHindsight(), history: [], source: null, call: null });

test("independent memory stores, idempotent source/call, opaque snapshots and physical time", () => {
	const a = openWorkNoteTree(null), b = openWorkNoteTree(null);
	const value = "/hindsight/rounding/tie";
	try {
		expect(a.read()).toEqual(fresh());
		expect(b.read()).toEqual(fresh());
		const before = Date.now();
		const first = a.transact("main", "c-1", change(put(value), [value]));
		expect(first.revision).toBe(1);
		expect(first.applied).toBe(true);
		expect(first.submittedAt).toBeGreaterThanOrEqual(before);
		expect(first.submittedAt).toBeLessThanOrEqual(Date.now());
		expect(a.since(0)).toEqual([{
			revision: 1, submittedAt: first.submittedAt, source: "main", call: "c-1", notice: first.notice, baseRevision:null,mutationOutcome:null,acceptedReplace:false,
		}]);
		first.state[value].text = "mutating returned copy cannot rewrite stored notes";
		expect(a.read().state[value]).toEqual({ text: "tie" });
		expect(a.transact("main","c-1",()=>{ throw Error("duplicate replay"); })).toMatchObject({ applied:false,revision:1,submittedAt:first.submittedAt,notice:null });
		expect(a.since(0)).toHaveLength(1);
		// Different source can legitimately use the same local call id.
		expect(a.transact("child","c-1", current=>({ ...current, notice:null })).revision).toBe(2);
		expect(a.since(1)).toMatchObject([{ revision:2,source:"child",call:"c-1",notice:null }]);
		expect(a.since(2)).toEqual([]);
		expect(b.read()).toEqual(fresh());
	} finally { a.close(); b.close(); }
});

test("persistent handles see latest revision; replacement, exceptions and restart preserve ordered event history", () => {
	const dir = mkdtempSync(join(tmpdir(),"ordinary-note-store-"));
	const db = join(dir,"notes.sqlite");
	let a, b;
	try {
		a=openWorkNoteTree(db); b=openWorkNoteTree(db);
		const older="/hindsight/rounding/tie", newer="/hindsight/rounding/non-tie";
		expect(a.read()).toEqual(fresh());
		const one=a.transact("main","1",change(put(older),[older]));
		expect(b.read().state[older]).toBeDefined();
		expect(()=>b.transact("child","bad", current=>{
			reflect(current.state,replace({wrong:["bad/value"]})); throw Error("invalid");
		})).toThrow();
		expect(a.read().revision).toBe(1);
		const two=b.transact("child","2", current=>({
			...current,state:reflect(current.state,replace({rounding:["non-tie"]})),
			history:[...current.history,[newer]],notice:{op:"REPLACE",added:[newer],removed:[older]},extra:"ordinary note",
		}));
		expect(two).toMatchObject({ applied:true,revision:2,extra:"ordinary note" });
		expect(a.read().state[older]).toBeUndefined();
		expect(a.read().state[newer]).toBeDefined();
		expect(b.since(0)).toMatchObject([
			{revision:1,submittedAt:one.submittedAt,source:"main",call:"1",notice:one.notice},
			{revision:2,submittedAt:two.submittedAt,source:"child",call:"2",notice:two.notice},
		]);
		const latest=a.read();
		a.close();b.close();
		a=openWorkNoteTree(db);
		expect(a.read()).toEqual(latest);
		expect(a.transact("main","1",()=>{throw Error("replayed");})).toMatchObject({applied:false,revision:2,submittedAt:two.submittedAt});
		expect(a.since(2)).toEqual([]);
		const three=a.transact("child","bad",current=>({state:current.state,history:current.history}));
		expect(three.revision).toBe(3);
		expect(a.since(2)).toMatchObject([{revision:3,source:"child",call:"bad",notice:null}]);
	} finally { a?.close(); b?.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("separate Bun processes serialize ordinary note PUT and REPLACE without losing event/history records", async () => {
	const dir = mkdtempSync(join(tmpdir(),"ordinary-note-multiprocess-"));
	const db = join(dir,"notes.sqlite");
	const store = openWorkNoteTree(db);
	try {
		const storeUrl=new URL("../../src/host/work-note-tree-store.mjs",import.meta.url).href;
		const coreUrl=new URL("../../src/core/domain/work-hindsight.mjs",import.meta.url).href;
		const worker = `
import {openWorkNoteTree} from ${JSON.stringify(storeUrl)};
import {reflect} from ${JSON.stringify(coreUrl)};
const [db,source] = process.argv.slice(1);
const notes=openWorkNoteTree(db);
for(let i=0;i<12;i++){
 const path="/hindsight/axis/"+source+"-"+i;
 notes.transact(source,String(i),current=>{
  const op=i%2===0?{op:"PUT",path}:{op:"REPLACE",axes:{axis:Object.keys(current.state).filter(k=>k.startsWith("/hindsight/axis/")).map(k=>k.split("/").at(-1)).concat(path.split("/").at(-1))}};
  return {state:reflect(current.state,op),history:[...current.history,[path]],notice:{op:op.op,added:[path],removed:[]}};
 });
}
notes.close();
`;
		const processes = ["main","child","sibling"].map(source=>Bun.spawn({
			cmd:[process.execPath,"-e",worker,db,source], stdout:"pipe", stderr:"pipe",
		}));
		const completed=await Promise.all(processes.map(async p=>({code:await p.exited,stderr:await new Response(p.stderr).text()})));
		expect(completed).toEqual([{code:0,stderr:""},{code:0,stderr:""},{code:0,stderr:""}]);
		const head=store.read(), events=store.since(0);
		expect(head.revision).toBe(36);
		expect(head.history).toHaveLength(36);
		expect(Object.keys(head.state).filter(x=>x.startsWith("/hindsight/axis/"))).toHaveLength(36);
		expect(events.map(e=>e.revision)).toEqual(Array.from({length:36},(_,i)=>i+1));
		expect(events.every(e=>typeof e.submittedAt==="number")).toBe(true);
		expect(events.filter(e=>e.notice.op==="PUT")).toHaveLength(18);
		expect(events.filter(e=>e.notice.op==="REPLACE")).toHaveLength(18);
		expect(head.source).toBe(events.at(-1).source);
		expect(head.call).toBe(events.at(-1).call);
		expect(head.submittedAt).toBe(events.at(-1).submittedAt);
	} finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});
