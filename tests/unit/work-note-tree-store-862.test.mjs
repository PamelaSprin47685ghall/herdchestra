import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openWorkNoteTree } from "../../src/host/work-note-tree-store.mjs";
import { makeHindsight } from "../../src/core/domain/work-hindsight.mjs";

const unchanged = head => ({ state: head.state, history: head.history });
const accepted = head => ({
	...unchanged(head), acceptedReplace: true, baseRevision: head.revision,
	mutationOutcome: { op: "REPLACE", accepted: true, combinationError: "Already considered" },
	notice: { op: "REPLACE", added: [], removed: [] },
});

test("accepted ordinary no-op REPLACE advances waterline despite combination feedback; revision orders equal or backwards time", () => {
	const realNow = Date.now;
	const dir = mkdtempSync(join(tmpdir(),"ordinary-note-waterline-"));
	for (const file of [null,join(dir,"notes.sqlite")]) {
		const store = openWorkNoteTree(file);
		try {
			expect(store.read()).toMatchObject({revision:0,lastReplaceRevision:0,submittedAt:null});
			Date.now = () => 1000;
			const a = store.transact("main","put",head=>({ ...unchanged(head), baseRevision:0, mutationOutcome:"accepted-put" }));
			const b = store.transact("child","replace",accepted);
			expect(a).toMatchObject({revision:1,lastReplaceRevision:0,submittedAt:1000});
			expect(b).toMatchObject({revision:2,lastReplaceRevision:2,submittedAt:1000});
			expect(b.state).toEqual(a.state); // state equality is not a reason to omit the barrier
			Date.now = () => 900;
			const c = store.transact("main","rejected",head=>({ ...unchanged(head), baseRevision:1,
				acceptedReplace:false, mutationOutcome:{op:"REPLACE",accepted:false,reason:"stale base"} }));
			expect(c).toMatchObject({revision:3,lastReplaceRevision:2,submittedAt:900});
			const duplicate = store.transact("child","replace",()=>{ throw new Error("cannot replay"); });
			expect(duplicate).toMatchObject({applied:false,revision:3,lastReplaceRevision:2,submittedAt:900,notice:null});
			expect(store.since(0)).toEqual([
				{revision:1,submittedAt:1000,source:"main",call:"put",notice:null,baseRevision:0,mutationOutcome:"accepted-put",acceptedReplace:false},
				{revision:2,submittedAt:1000,source:"child",call:"replace",notice:b.notice,baseRevision:1,mutationOutcome:{op:"REPLACE",accepted:true,combinationError:"Already considered"},acceptedReplace:true},
				{revision:3,submittedAt:900,source:"main",call:"rejected",notice:null,baseRevision:1,mutationOutcome:{op:"REPLACE",accepted:false,reason:"stale base"},acceptedReplace:false},
			]);
		} finally { Date.now=realNow; store.close(); }
	}
	rmSync(dir,{recursive:true,force:true});
});

test("8.6.1 upgrade uses conservative current-head barrier without fabricating historical replacement metadata", () => {
	const dir=mkdtempSync(join(tmpdir(),"ordinary-note-migration-"));
	const file=join(dir,"notes.sqlite");
	let a,b;
	try {
		const old=new Database(file,{create:true});
		old.exec(`
			CREATE TABLE work_note_head (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, submitted_at INTEGER, state_json TEXT NOT NULL, history_json TEXT NOT NULL, source TEXT, call TEXT);
			CREATE TABLE work_note_events (revision INTEGER PRIMARY KEY, submitted_at INTEGER NOT NULL, source TEXT NOT NULL, call TEXT NOT NULL, notice_json TEXT NOT NULL, UNIQUE(source,call));
		`);
		const oldState=makeHindsight(), oldHistory=[];
		old.query("INSERT INTO work_note_head VALUES (1,2,88,?,?,'child','unknown')").run(JSON.stringify(oldState),JSON.stringify(oldHistory));
		const ins=old.query("INSERT INTO work_note_events VALUES (?,?,?,?,?)");
		ins.run(1,99,"main","historic",JSON.stringify({op:"REPLACE",added:[],removed:["/hindsight/rounding/negative"]}));
		// Old code cannot distinguish a null notice caused by sorry from an
		// accepted REPLACE that happened to have identical geometry.
		ins.run(2,88,"child","unknown","null");
		old.close();
		a=openWorkNoteTree(file);b=openWorkNoteTree(file);
		expect(a.read()).toEqual({revision:2,lastReplaceRevision:2,submittedAt:88,state:oldState,history:oldHistory,source:"child",call:"unknown"});
		expect(b.read()).toEqual(a.read());
		expect(a.since(0)).toEqual([
			{revision:1,submittedAt:99,source:"main",call:"historic",notice:{op:"REPLACE",added:[],removed:["/hindsight/rounding/negative"]},baseRevision:null,mutationOutcome:null,acceptedReplace:null},
			{revision:2,submittedAt:88,source:"child",call:"unknown",notice:null,baseRevision:null,mutationOutcome:null,acceptedReplace:null},
		]);
		expect(a.transact("child","unknown",()=>{throw Error("replay migrated key");})).toMatchObject({applied:false,revision:2,lastReplaceRevision:2,submittedAt:88});
		expect(a.transact("main","ordinary",unchanged)).toMatchObject({revision:3,lastReplaceRevision:2});
		expect(b.read()).toMatchObject({revision:3,lastReplaceRevision:2});
		expect(b.transact("child","new",accepted)).toMatchObject({revision:4,lastReplaceRevision:4});
		const saved=b.read();
		a.close();b.close();
		a=openWorkNoteTree(file);
		expect(a.read()).toEqual(saved);
		expect(a.since(0).map(x=>x.revision)).toEqual([1,2,3,4]);
		expect(a.since(3)[0].acceptedReplace).toBe(true);
	}finally{a?.close();b?.close();rmSync(dir,{recursive:true,force:true});}
});

test("separate local processes preserve one accepted REPLACE waterline and all ordered event records", async () => {
	const dir=mkdtempSync(join(tmpdir(),"ordinary-note-waterline-process-"));
	const db=join(dir,"notes.sqlite");
	const store=openWorkNoteTree(db);
	try{
		const url=new URL("../../src/host/work-note-tree-store.mjs",import.meta.url).href;
		const worker=`
import {openWorkNoteTree} from ${JSON.stringify(url)};
const [db,source] = process.argv.slice(1);
const notes=openWorkNoteTree(db);
Date.now=()=> source==="main"?1000:900;
for(let i=0;i<8;i++){
 notes.transact(source,String(i),head=>{
  const acceptedReplace=i%2===0;
  return {state:head.state,history:[...head.history,[source+"-"+i]],baseRevision:head.revision,
   acceptedReplace,mutationOutcome:acceptedReplace?"accepted-replace":"accepted-put",
   notice:acceptedReplace?{op:"REPLACE",added:[],removed:[]}:null};
 });
}
notes.close();
`;
		const processes=["main","child","sibling"].map(source=>Bun.spawn({cmd:[process.execPath,"-e",worker,db,source],stdout:"pipe",stderr:"pipe"}));
		const completed=await Promise.all(processes.map(async p=>({code:await p.exited,stderr:await new Response(p.stderr).text()})));
		expect(completed).toEqual([{code:0,stderr:""},{code:0,stderr:""},{code:0,stderr:""}]);
		const head=store.read(),events=store.since(0);
		expect(head.revision).toBe(24);
		expect(head.history).toHaveLength(24);
		expect(events.map(e=>e.revision)).toEqual(Array.from({length:24},(_,i)=>i+1));
		expect(events.map(e=>e.baseRevision)).toEqual(Array.from({length:24},(_,i)=>i));
		const replacements=events.filter(e=>e.acceptedReplace);
		expect(replacements).toHaveLength(12);
		expect(head.lastReplaceRevision).toBe(replacements.at(-1).revision);
		expect(head.submittedAt).toBe(events.at(-1).submittedAt);
		expect(new Set(events.map(e=>e.submittedAt))).toEqual(new Set([1000,900]));
	} finally { store.close();rmSync(dir,{recursive:true,force:true}); }
});
