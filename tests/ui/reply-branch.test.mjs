import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSubagentContext } from "../../src/host/process-registry.mjs";
import { replyLeaf } from "../../src/ui/domain/reply-branch.mjs";
import { REPLY_TIMING } from "../../src/ui/domain/reply-timing.mjs";
import { createClientCommandHandler } from "../../src/ui/runtime/client-command.mjs";
import { createGlobalIndex } from "../../src/ui/runtime/global-search-index.mjs";
import { scanMachineSessions } from "../../src/ui/runtime/machine-catalog.mjs";
import { savedHistory } from "../../src/ui/runtime/saved-history.mjs";
import { forkReplyTicket } from "../../src/ui/tickets/fork-reply.mjs";

const reply = { type: "message", id: "r", message: { role: "assistant", timestamp: 1000, content: "Answer" } };
const timing = { type: "custom", id: "t", customType: REPLY_TIMING,
	data: { role: "assistant", timestamp: 1000, startedAt: 900, endedAt: 1100, outcome: "completed" } };
const question = { type: "message", id: "q", message: { role: "user", content: "Later" } };
const input = { messageId: "r", timestamp: 1000, targetSessionId: "original", requestId: "request" };

test("fork points include only the selected reply and its own completion marker", () => {
	expect(replyLeaf([reply, timing, question], input)).toBe("t");
	expect(replyLeaf([reply, question, timing], input)).toBe("r");
	const live = { ...input, messageId: "assistant:1000:5" };
	expect(replyLeaf([reply], live)).toBe("r");
	expect(replyLeaf([reply, { ...reply, id: "other" }], live)).toBeUndefined();
	expect(replyLeaf([reply], { ...input, timestamp: 2000 })).toBeUndefined();
	expect(replyLeaf([question], { messageId: "q" })).toBeUndefined();
	for (const stopReason of ["toolUse", "aborted", "error"]) {
		expect(replyLeaf([{ ...reply, message: { ...reply.message, stopReason } }], input)).toBeUndefined();
	}
	expect(replyLeaf([reply, { ...timing, data: { ...timing.data, outcome: "aborted" } }], input)).toBeUndefined();
});

test("fork uses an isolated manager and privately returns only the new id", async () => {
	const calls = [];
	const source = { getSessionId: () => "original", getSessionFile: () => "/source", flush() { calls.push("flush"); } };
	const ctx = { sessionManager: source };
	const copy = {
		...source, getBranch: () => [reply, timing, question], getSessionName: () => "Title",
		createBranchedSession(leaf, options) {
			calls.push([leaf, options]);
			this.getSessionId = () => "branch";
			this.getSessionFile = () => "/branch";
		},
		setSessionName(...args) { calls.push(args); }, close() { calls.push("close"); },
	};
	const pi = { pi: { SessionManager: { open(file) { calls.push(file); return copy; } } } };
	const frames = [];
	const command = createClientCommandHandler({
		getServer: () => ({ sendToClient: (...args) => frames.push(args) }),
		getTickets: () => ({ forkReplyTicket: payload => forkReplyTicket(ctx, pi, payload) }),
	});
	await command({ type: "session.fork", payload: { ...input, file: "/untrusted" } }, "requester");
	expect(calls).toEqual(["flush", "/source", ["t", { trigger: "fork", copyArtifacts: true }],
		["分支 · Title", "user"], "flush", "close"]);
	expect(frames).toEqual([["requester", { type: "command.result", requestId: "request", ok: true, branchSessionId: "branch" }]]);
	expect(source.getSessionId()).toBe("original");
	calls.length = 0;
	expect((await forkReplyTicket({ ...ctx, isIdle: () => false }, pi, input)).ok).toBe(false);
	source.flush = () => { source.getSessionId = () => "another"; };
	expect((await forkReplyTicket(ctx, pi, input)).ok).toBe(false);
	expect(calls).toEqual([]);
});

test("forks are top-level in OMP, the catalog, saved history and search, while child agents stay private", async () => {
	const root = mkdtempSync(join(tmpdir(), "reply-fork-"));
	try {
		for (const id of ["source", "branch", "child"]) {
			const header = { type: "session", id, cwd: "/work", timestamp: 4000,
				parentSession: id === "source" ? undefined : join(root, "source.jsonl"),
				forkTrigger: id === "branch" ? "fork" : undefined };
			expect(isSubagentContext({ sessionManager: { getHeader: () => header } })).toBe(id === "child");
			const rows = id === "source" ? [header, question] : [header, reply, timing];
			writeFileSync(join(root, id + ".jsonl"), rows.map(x => JSON.stringify(x)).join("\n") + "\n");
		}
		const { sessions } = await scanMachineSessions({ roots: [root] });
		expect(sessions).toHaveLength(2);
		expect(sessions.find(s => s.id === "source").subagentCount).toBe(1);
		const fork = sessions.find(s => s.id === "branch");
		expect(fork.modified).toBe(4000);
		expect(savedHistory(fork).messages[0].replyTiming.endedAt).toBe(1100);
		const result = createGlobalIndex().search(sessions, { query: "Answer", role: "all", cwd: "", extras: false, limit: 5 });
		expect(result.hits.map(h => h.sessionId)).toEqual(["branch"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
