import { test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
	HERD_FORK_CUSTOM_TYPE,
	lookupInMemoryFork,
	readOfficialParentForkContext,
	recordOfficialForks,
} from "../../src/host/prefix-store.mjs";
import { makeHindsight, reflect } from "../../src/core/domain/work-hindsight.mjs";

const previous = "/hindsight/rounding/positive";
const current = "/hindsight/rounding/negative";
const seed = () => ({
	state: reflect(makeHindsight(), { op: "PUT", path: current }),
	history: [[previous], []],
});

test("in-memory ordinary notes frozen at fork and independent of later parent changes", () => {
	const snapshot = seed();
	const original = structuredClone(snapshot);
	const inMemoryStore = new Map();
	const pointer = { kind: "memory" };
	expect(recordOfficialForks(null, [
		{ scopeKey: "child-a", pointer },
		{ scopeKey: "child-b", pointer },
		{ scopeKey: "child-legacy", pointer, workNotesSnapshot: null },
	], { inMemoryStore, parentMeta: { workNotesSnapshot: snapshot } })).toBe(true);
	snapshot.state = reflect(snapshot.state, { op: "PUT", path: previous });
	snapshot.history.push([current]);
	const a = lookupInMemoryFork(null, inMemoryStore, "child-a");
	const b = lookupInMemoryFork(null, inMemoryStore, "child-b");
	expect(a.workNotesSnapshot).toEqual(original);
	expect(b.workNotesSnapshot).toEqual(original);
	expect(a.workNotesSnapshot).not.toBe(b.workNotesSnapshot);
	expect(lookupInMemoryFork(null, inMemoryStore, "child-legacy").workNotesSnapshot).toBeUndefined();
});

test("disk ordinary notes roundtrip after losing the in-memory map", () => {
	const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/var/tmp", "herd-work-notes-fork-"));
	try {
		const parentSessionFile = path.join(tmp, "parent.jsonl");
		const append = row => fs.appendFileSync(parentSessionFile, JSON.stringify(row) + "\n");
		append({ type: "session", version: 3, id: "ordinary-parent", cwd: tmp });
		const oldMarker = fs.readFileSync(parentSessionFile, "utf8");
		const pointer = { kind: "disk", sessionFile: parentSessionFile, byteOffset: fs.statSync(parentSessionFile).size, leafId: null };
		const manager = { appendCustomEntry: (customType, data) => append({ type: "custom", customType, data }), flushSync() {} };
		const original = seed();
		recordOfficialForks(manager, [
			{ scopeKey: "child-disk", pointer },
			{ scopeKey: "child-ordinary-legacy", pointer, workNotesSnapshot: null },
		], { parentMeta: { workNotesSnapshot: original } });
		expect(fs.readFileSync(parentSessionFile, "utf8").startsWith(oldMarker)).toBe(true);
		const rows = fs.readFileSync(parentSessionFile, "utf8").trim().split("\n").map(JSON.parse);
		expect(rows.find(r => r.customType === HERD_FORK_CUSTOM_TYPE && r.data.scopeKey === "child-disk").data.workNotesSnapshot).toEqual(original);
		expect(readOfficialParentForkContext({ parentSessionFile, scopeKey: "child-disk" }).workNotesSnapshot).toEqual(original);
		expect(readOfficialParentForkContext({ parentSessionFile, scopeKey: "child-ordinary-legacy" }).workNotesSnapshot).toBeUndefined();
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("ordinary snapshot projects only hindsight data and ignores malformed non-work state", () => {
	const valid = seed();
	const inMemoryStore = new Map();
	const pointer = { kind: "memory" };
	const decorated = { ...valid, unrelated: "not a work note" };
	recordOfficialForks(null, [
		{ scopeKey: "valid", pointer, workNotesSnapshot: decorated },
		{ scopeKey: "not-a-note", pointer, workNotesSnapshot: { state: { "/todo": { text: "not a note" } }, history: [] } },
	], { inMemoryStore });
	expect(lookupInMemoryFork(null, inMemoryStore, "valid").workNotesSnapshot).toEqual(valid);
	expect(lookupInMemoryFork(null, inMemoryStore, "not-a-note").workNotesSnapshot).toBeUndefined();
});
