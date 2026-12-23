import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordNote, ENTRY, COMBO, ELAB, presentWorkNotes, inheritWorkNotes } from "../../src/host/work-notes.mjs";
import { rootWorkTree, rememberWorkTreePointer, joinWorkTree, workTreeRef, releaseWorkTree } from "../../src/host/work-note-tree-binding.mjs";

const old = "/hindsight/rounding/tie";
const newer = "/hindsight/rounding/non-tie";
const fresh = "/hindsight/rounding/carry";
const args = (hindsight, combination) => ({
	hindsight,
	[COMBO]: combination,
	[ELAB]: "Compare invoice rounding on the actual neighboring example.",
});
const receipt = (id, label) => ({ role: "toolResult", toolCallId: id,
	content: [{ type: "text", text: label }] });
const put = path => ({ op: "PUT", path });

function manager(id, path, rows = []) {
	return {
		rows,
		getSessionId: () => id,
		getSessionFile: () => path,
		getCwd: () => "/ordinary-invoice-fixture",
		getBranch: () => rows,
		appendMessage: message => rows.push({ type: "message", message: structuredClone(message) }),
		appendCustomEntry: (customType, data) => rows.push({ type: "custom", customType, data: structuredClone(data) }),
	};
}
const observation = (manager, call) => manager.rows.find(
	row => row.customType === ENTRY && row.data.call === call)?.data;
// Derive the parent model's observed revision from its ordinary projected
// messages, not from an unobserved, newer store head.
function shownRevision(messages) {
	const revisions = [0];
	for (const message of messages) {
		if (message.role !== "custom" || typeof message.content !== "string") continue;
		for (const match of message.content.matchAll(/G2 r(\d+)/g)) revisions.push(Number(match[1]));
		const start = message.content.indexOf("\n");
		if (start < 0 || !message.content.slice(0,start).startsWith("Shared working-note")) continue;
		try {
			const data = JSON.parse(message.content.slice(start+1));
			if (Number.isSafeInteger(data.sharedSnapshot?.revision)) revisions.push(data.sharedSnapshot.revision);
		} catch { /* another ordinary custom message */ }
	}
	return Math.max(...revisions);
}


test("invoice batch shares its observed revision and cannot revive an earlier rounding axis; restart retains commits", () => {
	const dir = mkdtempSync(join(tmpdir(), "invoice-note-862-"));
	const parentFile = join(dir, "invoice-root.jsonl"), childFile = join(dir, "invoice-child.jsonl");
	const main = manager("invoice-main", parentFile), child = manager("invoice-child", childFile);
	let reopened;
	try {
		const ref = rootWorkTree(main), pointer = { sessionFile: parentFile };
		rememberWorkTreePointer(main, pointer);
		const first = recordNote(main, "first", args(put(old), [old]), 0);
		expect(first).toMatchObject({revision:1,baseRevision:0,mutationOutcome:"put"});
		expect(joinWorkTree(child, pointer, parentFile)).toBe(ref);
		inheritWorkNotes(child);
		// Parent and child each begin an ordinary invoice analysis request on r1.
		const parentInput = [receipt("first", "First invoice: a tie.")];
		const parentView = presentWorkNotes(main, parentInput);
		presentWorkNotes(child, []);
		const requestBase = shownRevision(parentView);
		expect(requestBase).toBe(1);

		const changed = recordNote(child, "correct", args(
			{op:"REPLACE",axes:{rounding:["non-tie"]}}, [newer]), requestBase);
		expect(changed).toMatchObject({revision:2,baseRevision:1,mutationOutcome:"replace"});
		expect(changed.state[old]).toBeUndefined();

		// Both calls were emitted from the same parent request. A later commit
		// by a sibling of that request must not silently refresh its base.
		const delayed = recordNote(main, "delayed-a", args(put(old), [old]), requestBase);
		const delayedSibling = recordNote(main, "delayed-b", args(put(old), [old]), requestBase);
		expect(delayed).toMatchObject({revision:3,baseRevision:1,mutationOutcome:"superseded"});
		expect(delayedSibling).toMatchObject({revision:4,baseRevision:1,mutationOutcome:"superseded"});
		expect(ref.store.read().state[old]).toBeUndefined();
		expect(ref.store.read().state[newer]).toBeDefined();
		expect(observation(main, "delayed-a")).toMatchObject({revision:3,baseRevision:1,mutationOutcome:"superseded"});
		expect(observation(main, "delayed-b")).toMatchObject({revision:4,baseRevision:1,mutationOutcome:"superseded"});

		const raw = [receipt("delayed-a", "Computed invoice A."), receipt("delayed-b", "Computed invoice B.")];
		const preserved = structuredClone(raw);
		const view = presentWorkNotes(main, raw);
		expect(view.filter(message => message.role === "toolResult")).toEqual(preserved);
		expect(raw).toEqual(preserved);

		releaseWorkTree(child);
		releaseWorkTree(main);
		reopened = manager("invoice-main", parentFile, structuredClone(main.rows));
		const recovered = rootWorkTree(reopened);
		const recoveredHead = recovered.store.read();
		expect(recoveredHead.revision).toBe(4);
		expect(recoveredHead.state[old]).toBeUndefined();
		expect(recoveredHead.state[newer]).toBeDefined();
		expect(recordNote(reopened,"delayed-a",args(put(old),[old]),1)).toBeUndefined();
		expect(recovered.store.read().revision).toBe(4);

		// A new invoice request genuinely sees r4 and can add a new finding.
		const nextView = presentWorkNotes(reopened, preserved);
		const nextBase = shownRevision(nextView);
		expect(nextBase).toBe(4);
		const next = recordNote(reopened,"new-invoice",args(put(fresh),[fresh]),nextBase);
		expect(next).toMatchObject({revision:5,baseRevision:4,mutationOutcome:"put"});
		expect(next.state[fresh]).toBeDefined();
		expect(next.state[newer]).toBeDefined();
		expect(next.state[old]).toBeUndefined();
		expect(observation(reopened,"new-invoice")).toMatchObject({revision:5,baseRevision:4,mutationOutcome:"put"});
	} finally {
		releaseWorkTree(child);
		releaseWorkTree(main);
		if (reopened) releaseWorkTree(reopened);
		rmSync(dir,{recursive:true,force:true});
	}
});
