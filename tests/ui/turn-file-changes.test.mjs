import { expect, test } from "bun:test";
import { reconstructTranscriptFromEntries } from "../../src/ui/domain/transcript.mjs";
import { projectTurns } from "../../web/src/lib/turn-pages";
import { turnFileChanges } from "../../web/src/lib/turn-file-changes";

const cwd = "/work/playground";
function history(before, after) {
	const messages = [
		{ role: "user", content: "edit the document" },
		{ role: "assistant", content: [{ type: "toolCall", id: "edit-1", name: "edit", arguments: { path: "notes.txt" } }] },
		{ role: "toolResult", toolCallId: "edit-1", toolName: "edit", content: [{ type: "text", text: "edited" }],
			details: { path: cwd + "/notes.txt", op: "update", diff: "-" + before + "\n+" + after, snapshotsPruned: true } },
		{ role: "assistant", content: [{ type: "text", text: "done" }] },
	];
	return messages.map((message,i) => ({ id: "row" + i, type: "message", message }));
}
function reopen(entries) {
	const transcript = reconstructTranscriptFromEntries(JSON.parse(JSON.stringify(entries)));
	const [page] = projectTurns(transcript, null).pages;
	return turnFileChanges(page.processing.segments, cwd);
}
test("reopening either conversation projects its own successful edit of the same path", () => {
	const first = history("original", "first");
	const second = history("first", "second");
	expect(reopen(second)[0].changes[0].diff).toBe("-first\n+second");
	expect(reopen(first)).toMatchObject([{ path: "notes.txt", relative: "notes.txt", changes: [{ diff: "-original\n+first" }] }]);
});
test("groups confirmed operations by path and excludes unexecuted or failed edits and shell output", () => {
	const done = { id: "a", name: "edit", status: "completed", result: [], args: { path: "a" } };
	const native = { perFileResults: [{ path: cwd+"/a", op: "update", diff: "-a\n+b" }, { path: "b", op: "delete", diff: "-b" }] };
	const tools = [
		{ ...done, name:"write", args:{path:"./a"} }, { ...done, details: native }, { ...done, result: undefined },
		{ ...done, status:"failed" }, { ...done, status:"running" }, { ...done, details:{errorKind:"failed"} },
		{ ...done, name:"bash", result:"Wrote to filename" }, { ...done, args:{path:"b", oldText:"b", newText:"b"} },
	];
	const files = turnFileChanges([{ id:"a", steps:tools.map(tool => ({kind:"tool",tool})) }], cwd);
	expect(files.map(f=>f.path)).toEqual(["a","b"]);
	expect(files[0].changes.map(c=>c.action)).toEqual(["写入","编辑"]);
	expect(files[0].changes[0].before).toBeUndefined();
	expect(files[1].changes[0].action).toBe("删除");
});
