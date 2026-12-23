import { afterEach, test, expect } from "bun:test";
import {
	ENTRY, SNAP, COMBO, ELAB, recordNote, forkWorkNotes,
	inheritWorkNotes, compactWorkNotes, projectWorkNotes,
} from "../../src/host/work-notes.mjs";
import { makeHindsight, reflect } from "../../src/core/domain/work-hindsight.mjs";
import { rootWorkTree, rememberWorkTreePointer, joinWorkTree, releaseWorkTree } from "../../src/host/work-note-tree-binding.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const positive = "/hindsight/rounding/positive";
const negative = "/hindsight/rounding/negative";
const imported = "/hindsight/source/imported";
const args = (hindsight, combination, elaboration = "Check the neighboring case.") => ({
	hindsight, [COMBO]: combination, [ELAB]: elaboration,
});
const managers = [];
function manager(sid, initial = [], { root = true, file = null } = {}) {
	const rows = structuredClone(initial);
	const m = {
		rows,
		getSessionId: () => sid,
		getSessionFile: () => file,
		getCwd: () => "/fixture",
		getBranch: () => rows,
		appendCustomEntry: (customType, data) => rows.push({ type: "custom", customType, data: structuredClone(data) }),
	};
	managers.push(m);
	if (root) rootWorkTree(m);
	return m;
}
function member(sid, parent, pointer, initial = []) {
	const m = manager(sid, initial, { root: false });
	rememberWorkTreePointer(parent, pointer);
	joinWorkTree(m, pointer, null);
	return m;
}
afterEach(() => {
	for (const m of managers.splice(0)) releaseWorkTree(m);
});
const note = m => m.rows.filter(e => e.customType === ENTRY).at(-1).data;
const result = id => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "Ordinary invoice receipt " + id }] });
const views = out => out.filter(x => x.role === "custom" && x.customType.startsWith("herdchestra.work-notes-"));

test("PUT, REPLACE and sorry, including atomic invalid replacement", () => {
	const empty = makeHindsight();
	const p = reflect(empty, { op: "PUT", path: positive });
	expect(p[positive]).toEqual({ text: "positive" });
	expect(reflect(p, { op: "PUT", path: positive })).toEqual(p);
	expect(reflect(p, "sorry")).toBe(p);
	const replaced = reflect(p, { op: "REPLACE", axes: { rounding: ["negative", "negative"], source: [] } });
	expect(Object.keys(replaced).sort()).toEqual(["/hindsight", "/hindsight/rounding", negative].sort());
	expect(reflect(replaced, { op: "REPLACE", axes: {} })).toEqual(empty);
	expect(() => reflect(p, { op: "REPLACE", axes: { rounding: ["negative"], bad: ["invalid/slug"] } })).toThrow();
	expect(p[positive]).toEqual({ text: "positive" });
});

test("valid ordinary notes survive an independent invalid combination; same callId is idempotent", () => {
	const m = manager("main");
	recordNote(m, "a", args({ op: "PUT", path: positive }, [positive]));
	expect(note(m).combination).toEqual([positive]);
	recordNote(m, "a", args({ op: "PUT", path: negative }, [negative]));
	expect(m.rows).toHaveLength(1);
	expect(note(m).state[negative]).toBeUndefined();
	recordNote(m, "b", args({ op: "PUT", path: imported }, [positive])); // missing source coordinate
	expect(note(m).state[imported]).toEqual({ text: "imported" });
	expect(note(m).combination).toBeUndefined();
	expect(note(m).error).toContain("Invalid combination");
	const before = structuredClone(note(m).state);
	recordNote(m, "c", args("sorry", [imported, positive]));
	expect(note(m).state).toEqual(before);
	expect(note(m).combination).toEqual([imported, positive]);
	recordNote(m, "d", args("sorry", [positive, imported]));
	expect(note(m).combination).toBeUndefined();
	expect(note(m).error).toContain("Invalid combination");
});

test("parallel ordinary receipts remain consecutive, original and unchanged", () => {
	const m = manager("main");
	recordNote(m, "a", args({ op: "PUT", path: positive }, [positive]));
	recordNote(m, "b", args({ op: "PUT", path: negative }, [negative]));
	const messages = [{ role: "user", content: "Check invoice." }, result("a"), result("b"), { role: "assistant", content: "Done." }];
	const original = structuredClone(messages);
	const out = projectWorkNotes(m, messages);
	expect(messages).toEqual(original);
	expect(out.filter(x => x.role !== "custom")).toEqual(original);
	expect(out[1]).toBe(messages[1]);
	expect(out[2]).toBe(messages[2]);
	expect(views(out)).toHaveLength(2);
	expect(out[3].content).toContain("positive");
	expect(out[4].content).toContain("negative");
});

test("parent, child and sibling share current axes and tuple history; late child reads live tree", () => {
	const main = manager("main");
	const unrelatedA = manager("other-a"), unrelatedB = manager("other-b");
	const pointer = { kind: "memory" };
	const child = member("child", main, pointer), sibling = member("sibling", main, pointer);
	// A receipt in each session keeps its committed observation intact.
	recordNote(main, "same-local-id", args({ op: "PUT", path: positive }, [positive]));
	recordNote(child, "same-local-id", args({ op: "PUT", path: negative }, [negative]));
	recordNote(sibling, "sibling-first", args("sorry", [positive]));
	expect(note(sibling).error).toContain("Invalid combination");
	expect(note(main)).toMatchObject({source:"main",revision:1,combination:[positive]});
	expect(note(child)).toMatchObject({source:"child",revision:2,combination:[negative]});
	expect(note(sibling)).toMatchObject({source:"sibling",revision:3});
	expect(typeof note(main).submittedAt).toBe("number");
	expect(forkWorkNotes(main)).toEqual(forkWorkNotes(child));
	expect(forkWorkNotes(child)).toEqual(forkWorkNotes(sibling));
	expect(forkWorkNotes(main).history).toEqual([[positive],[negative]]);
	const forkTime = forkWorkNotes(main);
	recordNote(child, "child-replace", args({ op: "REPLACE", axes: { source: ["imported"] } }, [imported]));
	expect(forkWorkNotes(main).state[negative]).toBeUndefined();
	expect(forkWorkNotes(sibling).state[imported]).toEqual({text:"imported"});
	expect(forkWorkNotes(main).history).toEqual([[positive],[negative],[imported]]);
	expect(forkTime.state[negative]).toBeDefined();
	const late = member("late", main, pointer);
	inheritWorkNotes(late);
	expect(late.rows.at(-1).data).toMatchObject({ revision:4, source:"child",call:"child-replace",kind:"fork" });
	expect(forkWorkNotes(late)).toEqual(forkWorkNotes(main));
	expect(forkWorkNotes(late).state[negative]).toBeUndefined();
	recordNote(late, "late-first", args("sorry", [imported]));
	expect(note(late).error).toContain("Invalid combination");
	expect(forkWorkNotes(main).revision).toBe(5);
	expect(forkWorkNotes(main).source).toBe("late");
	// Existing native receipt and earlier per-session note record remain snapshots.
	const receipt = result("same-local-id");
	const projected = projectWorkNotes(main,[receipt]);
	expect(projected[0]).toBe(receipt);
	expect(views(projected)[0].content).toContain("positive");
	expect(views(projected)[0].content).not.toContain("imported");
	recordNote(unrelatedA,"independent",args({op:"PUT",path:positive},[positive]));
	recordNote(unrelatedB,"independent",args({op:"PUT",path:negative},[negative]));
	expect(forkWorkNotes(unrelatedA).history).toEqual([[positive]]);
	expect(forkWorkNotes(unrelatedB).history).toEqual([[negative]]);
	expect(forkWorkNotes(main).history).toEqual([[positive],[negative],[imported]]);
});

test("compact snapshot restores geometry and full history after older work entries fold and tree database reopens", () => {
	const dir=mkdtempSync(join(tmpdir(),"ordinary-work-tree-"));
	const file=join(dir,"main.jsonl");
	const m = manager("main", [], { file });
	let restored, twice;
	try {
		recordNote(m, "a", args({ op: "PUT", path: positive }, [positive]));
		recordNote(m, "b", args({ op: "REPLACE", axes: { rounding: ["negative"] } }, [negative]));
		expect(forkWorkNotes(m).history).toEqual([[positive], [negative]]);
		compactWorkNotes(m);
		const first = m.rows.at(-1);
		expect(first.customType).toBe(SNAP);
		expect(first.data.history).toEqual([[positive], [negative]]);
		expect(forkWorkNotes(m).history).toEqual([[positive], [negative]]);
		compactWorkNotes(m);
		expect(m.rows.at(-1)).toBe(first);
		// Folded ordinary journal reconnects to the persisted authoritative tree.
		const before = forkWorkNotes(m);
		releaseWorkTree(m);
		restored=manager("main", [first], { file });
		expect(forkWorkNotes(restored)).toEqual(before);
		expect(forkWorkNotes(restored).state[negative]).toEqual({ text: "negative" });
		recordNote(restored, "c", args({ op: "REPLACE", axes: { rounding: ["positive", "negative"], source: ["imported"] } }, [positive, imported]));
		expect(forkWorkNotes(restored).history).toEqual([[positive], [negative], [positive, imported]]);
		recordNote(restored, "d", args({ op: "REPLACE", axes: { rounding: ["positive", "negative"] } }, [positive]));
		expect(note(restored).error).toContain("Invalid combination");
		expect(note(restored).combination).toBeUndefined();
		compactWorkNotes(restored);
		expect(forkWorkNotes(restored).history).toEqual([[positive], [negative], [positive, imported]]);
		const last = forkWorkNotes(restored);
		releaseWorkTree(restored);
		twice=manager("main", [restored.rows.at(-1)], { file });
		expect(forkWorkNotes(twice)).toEqual(last);
	} finally {
		releaseWorkTree(m); if(restored)releaseWorkTree(restored); if(twice)releaseWorkTree(twice);
		rmSync(dir,{recursive:true,force:true});
	}
});

test("folded ordinary projection recovers one current boundary without stale views or altered receipts", () => {
	const m = manager("main");
	recordNote(m, "a", args({ op: "PUT", path: positive }, [positive]));
	recordNote(m, "b", args({ op: "REPLACE", axes: { rounding: ["negative"] } }, [negative]));
	compactWorkNotes(m);
	const partial = [result("a")]; // old receipt survives, compact source receipt was folded
	const out = projectWorkNotes(m, partial);
	expect(views(out)).toHaveLength(1);
	expect(views(out)[0].customType).toBe("herdchestra.work-notes-boundary");
	expect(views(out)[0].content).toContain("negative");
	expect(views(out)[0].content).not.toContain("positive");
	expect(out[1]).toBe(partial[0]);
	const restored = member("main", m, { kind:"memory" }, [m.rows.at(-1)]);
	const sourceReceipt = [result("b")]; // source receipt survives, ordinary journal entry does not
	const replay = projectWorkNotes(restored, sourceReceipt);
	expect(views(replay)).toHaveLength(1);
	expect(views(replay)[0].content).toContain("negative");
	expect(replay[1]).toBe(sourceReceipt[0]);
});

test("ordinary session receipt failure does not reverse an atomic tree commit; repeat cannot replay", () => {
	const m = manager("main"), child = member("child", m, {kind:"memory"});
	m.appendCustomEntry=()=>{throw new Error("synthetic note receipt unavailable")};
	const committed = recordNote(m,"invoice-1",args({op:"PUT",path:positive},[positive]));
	expect(committed).toMatchObject({applied:true, revision:1, source:"main", call:"invoice-1", notice:{op:"PUT",added:[positive],removed:[]}});
	expect(m.rows).toHaveLength(0);
	const head = forkWorkNotes(m);
	expect(head.state[positive]).toEqual({text:"positive"});
	expect(head.history).toEqual([[positive]]);
	expect(head.submittedAt).toBe(committed.submittedAt);
	expect(forkWorkNotes(child)).toEqual(head);
	expect(recordNote(m,"invoice-1",args({op:"PUT",path:negative},[negative]))).toBeUndefined();
	expect(forkWorkNotes(child)).toEqual(head);
	expect(m.rows).toHaveLength(0);
	const receipt = result("invoice-1");
	expect(projectWorkNotes(m,[receipt])[0]).toBe(receipt);
});
