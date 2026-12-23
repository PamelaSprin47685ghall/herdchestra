import { test, expect } from "bun:test";
import {
	ENTRY, SNAP, COMBO, ELAB, recordNote, forkWorkNotes,
	inheritWorkNotes, compactWorkNotes, projectWorkNotes,
} from "../../src/host/work-notes.mjs";
import { makeHindsight, reflect } from "../../src/core/domain/work-hindsight.mjs";

const positive = "/hindsight/rounding/positive";
const negative = "/hindsight/rounding/negative";
const imported = "/hindsight/source/imported";
const args = (hindsight, combination, elaboration = "Check the neighboring case.") => ({
	hindsight, [COMBO]: combination, [ELAB]: elaboration,
});
function manager(sid, initial = []) {
	const rows = structuredClone(initial);
	return {
		rows,
		getSessionId: () => sid,
		getBranch: () => rows,
		appendCustomEntry: (customType, data) => rows.push({ type: "custom", customType, data: structuredClone(data) }),
	};
}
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

test("forked ordinary notes are independent, with prior combinations still remembered", () => {
	const m = manager("main");
	recordNote(m, "a", args({ op: "PUT", path: positive }, [positive]));
	const child = manager("child");
	inheritWorkNotes(child, forkWorkNotes(m));
	recordNote(m, "b", args({ op: "PUT", path: negative }, [negative]));
	expect(forkWorkNotes(child).state[negative]).toBeUndefined();
	recordNote(child, "child-a", args("sorry", [positive]));
	expect(note(child).error).toContain("Invalid combination");
	recordNote(child, "child-b", args({ op: "REPLACE", axes: { source: ["imported"] } }, [imported]));
	expect(forkWorkNotes(m).state[imported]).toBeUndefined();
	expect(forkWorkNotes(child).history).toEqual([[positive], [imported]]);
});

test("compact snapshot restores geometry and full history after older work entries fold", () => {
	const m = manager("main");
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
	// The ordinary journal was folded; only the preserved snapshot and later entries survive.
	const restored = manager("main", [first]);
	expect(forkWorkNotes(restored).state[negative]).toEqual({ text: "negative" });
	recordNote(restored, "c", args({ op: "REPLACE", axes: { rounding: ["positive", "negative"], source: ["imported"] } }, [positive, imported]));
	expect(forkWorkNotes(restored).history).toEqual([[positive], [negative], [positive, imported]]);
	recordNote(restored, "d", args({ op: "REPLACE", axes: { rounding: ["positive", "negative"] } }, [positive]));
	expect(note(restored).error).toContain("Invalid combination");
	expect(note(restored).combination).toBeUndefined();
	compactWorkNotes(restored);
	expect(forkWorkNotes(restored).history).toEqual([[positive], [negative], [positive, imported]]);
	const twice = manager("main", [restored.rows.at(-1)]);
	expect(forkWorkNotes(twice).history).toEqual([[positive], [negative], [positive, imported]]);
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
	const restored = manager("main", [m.rows.at(-1)]);
	const sourceReceipt = [result("b")]; // source receipt survives, ordinary journal entry does not
	const replay = projectWorkNotes(restored, sourceReceipt);
	expect(views(replay)).toHaveLength(1);
	expect(views(replay)[0].content).toContain("negative");
	expect(replay[1]).toBe(sourceReceipt[0]);
});

test("do not broadcast a working-note change that could not be recorded", () => {
 const m = manager("main");
 m.appendCustomEntry=()=>{throw new Error("synthetic note store unavailable")};
 expect(recordNote(m,"invoice-1",args({op:"PUT",path:positive},[positive]))).toBeUndefined();
 expect(forkWorkNotes(m)).toBeNull();
});
