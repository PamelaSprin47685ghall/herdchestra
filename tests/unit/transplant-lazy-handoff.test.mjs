import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import { applyRelax, compactRule, noneRule } from "../../src/core/domain/relax.mjs";
import {
	applyLazyTransplants,
	buildWorkerTransplantMessages,
	formatSubscopeWakePrompt,
	normalizeTransplants,
} from "../../src/core/domain/transplant.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { capturePrefixPointer, createPrefixMaterializer } from "../../src/host/prefix-store.mjs";

function deepFreeze(value) {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const item of Object.values(value)) deepFreeze(item);
	}
	return value;
}

function allCalls(messages) {
	return (messages ?? []).flatMap((m) =>
		m.role === "assistant" && Array.isArray(m.content)
			? m.content.filter((b) => b?.type === "toolCall")
			: [],
	);
}

function allToolResults(messages) {
	return (messages ?? []).filter((m) => m.role === "toolResult");
}

function textOf(message) {
	if (!message || typeof message !== "object") return "";
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((b) => b?.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

// Structural pairing: every remaining toolCall is immediately followed by its
// toolResult, and no orphan/duplicate toolResults remain.
function expectPairing(messages) {
	for (let i = 0; i < messages.length; i += 1) {
		const m = messages[i];
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const calls = m.content.filter((b) => b?.type === "toolCall");
		for (let c = 0; c < calls.length; c += 1) {
			const res = messages[i + 1 + c];
			expect(res?.role).toBe("toolResult");
			expect(res?.toolCallId).toBe(calls[c].id);
		}
	}
	const callIds = allCalls(messages).map((c) => c.id);
	const resultIds = allToolResults(messages).map((r) => r.toolCallId);
	expect([...resultIds].sort()).toEqual([...callIds].sort());
}

function makeTempDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "herd-transplant-"));
}

function cleanup(dir) {
	fs.rmSync(dir, { recursive: true, force: true });
}

function makeFakeHost({ toolNames = ["read", "write", "edit", "bash", "goal"], messagesOf = () => [] } = {}) {
	return {
		tools: {
			listSpecs: () =>
				toolNames.map((name) => ({
					name,
					description: `${name} tool`,
					parameters: { type: "object" },
				})),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
			messagesOf,
		},
		prefix: {
			capture: (_ctx, live, parkedIds, relaxRules, transplants) =>
				createMemoryPointer({
					messages: live ?? [],
					excludeToolCallIds: [...(parkedIds ?? [])],
					relaxRules: relaxRules ?? {},
					transplants: transplants ?? [],
				}),
			materialize: (pointer) => (pointer?.kind === "memory" ? pointer.messages : []),
		},
		report: { record: () => {} },
	};
}

function makeDiskSession(dir) {
	const file = path.join(dir, "main.jsonl");
	let seq = 0;
	let leafId = null;
	const entries = [];
	fs.writeFileSync(
		file,
		`${JSON.stringify({ type: "session", version: 3, id: "sess-main", cwd: dir })}\n`,
		"utf8",
	);
	const manager = {
		getSessionFile: () => file,
		getLeafId: () => leafId,
		getCwd: () => dir,
		flushSync: () => {},
		buildSessionContext: () => ({
			messages: entries.filter((entry) => entry.type === "message").map((entry) => entry.message),
		}),
	};
	const appendMessage = (message) => {
		seq += 1;
		const id = `m${seq}`;
		const entry = {
			type: "message",
			id,
			parentId: leafId,
			timestamp: `2026-12-16T00:00:${String(seq).padStart(2, "0")}Z`,
			message,
		};
		entries.push(entry);
		leafId = id;
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
		return message;
	};
	const appendCompaction = (summary, firstKeptEntryId) => {
		seq += 1;
		const id = `c${seq}`;
		const entry = {
			type: "compaction",
			id,
			parentId: leafId,
			timestamp: `2026-12-16T00:01:${String(seq).padStart(2, "0")}Z`,
			summary,
			firstKeptEntryId,
		};
		entries.push(entry);
		leafId = id;
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
		return entry;
	};
	return {
		file,
		manager,
		entries,
		appendMessage,
		appendCompaction,
		raw: () => fs.readFileSync(file, "utf8"),
	};
}

function lastToolResultFor(messages, callId) {
	return messages.find((m) => m.role === "toolResult" && m.toolCallId === callId);
}

describe("Worker transplant sanitization and exit-control removal", () => {
	test("strips thinking/redactedThinking/herd injections, relaxes own calls against a frozen transcript, and removes the legacy break call/result entirely", () => {
		const scopeId = "qa-auth";
		const birthReceipt = [
			`You are now in the scope ${scopeId},`,
			"Role: QA (qa). Follow system prompt §Herdchestra Workflow & §Mode: QA.",
			"Task: Audit auth",
			"Finish with `break({ relax })`: ...",
		].join("\n");
		const parentPrefix = deepFreeze([
			{ role: "user", content: [{ type: "text", text: "PARENT_TASK" }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "thinking", thinking: "PARENT_THINKING_HIDDEN" },
					{ type: "toolCall", id: "p1", name: "read", arguments: { path: "src/parent.ts" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "p1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "PARENT_RAW_HIDDEN" }],
				timestamp: 3,
			},
		]);
		const workerMessages = deepFreeze([
			{
				role: "user",
				herdSkill: true,
				capSig: "sig-1",
				content: [{ type: "text", text: "mode: QA\nrole: qa\nscope: qa-auth" }],
				timestamp: 10,
			},
			{ role: "developer", content: [{ type: "text", text: birthReceipt }], timestamp: 11 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 12,
				content: [
					{ type: "thinking", thinking: "CHILD_THINKING_HIDDEN" },
					{ type: "redactedThinking", data: "CHILD_REDACTED_CAMEL_HIDDEN" },
					{ type: "redacted_thinking", data: "CHILD_REDACTED_SNAKE_HIDDEN" },
					{ type: "text", text: "Checked auth module." },
					{ type: "toolCall", id: "w1", name: "read", arguments: { path: "src/auth.ts" } },
					{ type: "toolCall", id: "w2", name: "bash", arguments: { command: "grep auth" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "w1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "CHILD_READ_RAW_HIDDEN" }],
				details: { raw: "big-meta" },
				timestamp: 13,
			},
			{
				role: "toolResult",
				toolCallId: "w2",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "CHILD_BASH_RAW_HIDDEN" }],
				timestamp: 14,
			},
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 15,
				content: [{ type: "toolCall", id: "goal-1", name: "goal", arguments: { op: "complete" } }],
			},
			{
				role: "toolResult",
				toolCallId: "goal-1",
				toolName: "goal",
				isError: false,
				content: [{ type: "text", text: "PARKED_GOAL_HIDDEN" }],
				details: { stewardPark: true, stopLoop: true },
				timestamp: 16,
			},
			{
				role: "assistant",
				stopReason: "stop",
				timestamp: 17,
				content: [{ type: "text", text: "Dead-end search note." }],
			},
			{
				role: "developer",
				content: [{ type: "text", text: "Use break to exit QA. Report the result and any unfinished work." }],
				timestamp: 18,
			},
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 19,
				content: [
					{ type: "text", text: "Auth boundary verified." },
					{
						type: "toolCall",
						id: "brk-1",
						name: "break",
						arguments: { relax: "1. read, none\n2. bash, none" },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "brk-1",
				toolName: "break",
				isError: false,
				content: [{ type: "text", text: "VERBOSE_RELAX_SUMMARY_SHOULD_BE_REPLACED" }],
				details: { stopLoop: true, result: { delivered: true } },
				timestamp: 20,
			},
			{
				role: "user",
				content: [{ type: "text", text: "> ({ api: Object.keys(api), ...state })\nmode: QA" }],
				timestamp: 21,
			},
		]);

		const beforeWorkerJson = JSON.stringify(workerMessages);
		const beforeParentJson = JSON.stringify(parentPrefix);

		const transplant = buildWorkerTransplantMessages(workerMessages, {
			parentPrefix,
			birthReceipt,
			scopeId,
			role: "qa",
			relaxRules: {
				p1: noneRule(),
				w1: compactRule(0.5, "auth.ts exports verifySession()", true),
				w2: noneRule(),
			},
			breakCallId: "brk-1",
		});

		// Originals remain untouched and result is frozen.
		expect(JSON.stringify(workerMessages)).toBe(beforeWorkerJson);
		expect(JSON.stringify(parentPrefix)).toBe(beforeParentJson);
		expect(Object.isFrozen(transplant)).toBe(true);

		const serialized = JSON.stringify(transplant);
		for (const forbidden of [
			"PARENT_TASK",
			"PARENT_THINKING_HIDDEN",
			"PARENT_RAW_HIDDEN",
			"CHILD_THINKING_HIDDEN",
			"CHILD_REDACTED_CAMEL_HIDDEN",
			"CHILD_REDACTED_SNAKE_HIDDEN",
			"CHILD_READ_RAW_HIDDEN",
			"CHILD_BASH_RAW_HIDDEN",
			"PARKED_GOAL_HIDDEN",
			"Use break to exit QA",
			"VERBOSE_RELAX_SUMMARY_SHOULD_BE_REPLACED",
			"mode: QA",
			"herdSkill",
			"Object.keys(api)",
		]) {
			expect(serialized, `must not contain ${forbidden}`).not.toContain(forbidden);
		}

		// Own prose is preserved (including content merged across the removed break nudge).
		expect(serialized).toContain("Checked auth module.");
		expect(serialized).toContain("Dead-end search note.");
		expect(serialized).toContain("Auth boundary verified.");

		// w1 read call kept with its result replaced; w2 bash call + result removed by none.
		// The final exit-control (legacy `break`) call AND its toolResult are removed
		// entirely from the transplant copy: the structured payload lives only in the
		// wake prompt, so carrying the call/result here would duplicate it (DRY).
		const allToolCalls = transplant.flatMap((m) =>
			m.role === "assistant" && Array.isArray(m.content)
				? m.content.filter((b) => b?.type === "toolCall")
				: [],
		);
		expect(allToolCalls.map((c) => c.id)).toEqual(["w1"]);
		const w1Result = lastToolResultFor(transplant, "w1");
		expect(w1Result?.content).toEqual([
			{ type: "text", text: "REPLACED BY RELAX -- auth.ts exports verifySession()" },
		]);
		expect(w1Result?.details).toBeUndefined();
		expect(lastToolResultFor(transplant, "w2")).toBeUndefined();
		expect(lastToolResultFor(transplant, "brk-1")).toBeUndefined();
		expect(serialized).not.toContain("brk-1");
		expect(serialized).not.toContain("Exited subscope qa-auth");

		// Structural validity: no empty/whitespace messages, every toolCall followed immediately by its toolResult.
		expect(transplant.every((m) => m && m.role)).toBe(true);
		for (let i = 0; i < transplant.length; i += 1) {
			const msg = transplant[i];
			if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
			const calls = msg.content.filter((b) => b?.type === "toolCall");
			for (let c = 0; c < calls.length; c += 1) {
				const res = transplant[i + 1 + c];
				expect(res?.role, `toolResult for ${calls[c].id}`).toBe("toolResult");
				expect(res?.toolCallId).toBe(calls[c].id);
			}
		}
		expect(transplant.some((m) => m.stopReason === "toolUse" && !m.content.some((b) => b.type === "toolCall"))).toBe(
			false,
		);

		// Wake prompt explains the record above and outer Steward return.
		const wake = formatSubscopeWakePrompt([
			{ scope: scopeId, role: "qa", transplantMessages: transplant, failed: false, report: "Prose:\n..." },
		]);
		expect(wake).toContain("messages above are the relaxed working record");
		expect(wake).not.toContain("ending in `yield`");
		expect(wake).toContain("qa-auth");
		expect(wake).toContain("back in outer Steward");
		expect(wake).not.toContain("Prose:\n...");
	});

	test("removes a js-wrapped sole break entirely from the transplant copy", () => {
		const scopeId = "qa-js";
		const birthReceipt = `You are now in the scope ${scopeId},\nRole: QA (qa).`;
		const workerMessages = [
			{ role: "user", content: [{ type: "text", text: birthReceipt }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "text", text: "JS_BREAK_PROSE" },
					{
						type: "toolCall",
						id: "js-1",
						name: "js",
						arguments: {
							code: "await api.break({ relax: '1. read, SECRET_JS_RELAX_LIST' })",
							inputs: { note: "keep-or-drop", relax: "SECRET_JS_INPUT_RELAX" },
						},
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "js-1",
				toolName: "js",
				isError: false,
				content: [{ type: "text", text: "> await AsyncFunction()\nSECRET_JS_BREAK_OUTCOME" }],
				details: {
					stopLoop: true,
					innerCalls: [
						{
							id: "js-1#0",
							name: "break",
							args: { relax: "1. read, SECRET_JS_RELAX_LIST" },
							resultText: "SECRET_JS_BREAK_RESULT",
							isError: false,
						},
					],
				},
				timestamp: 3,
			},
		];

		const transplant = buildWorkerTransplantMessages(workerMessages, {
			birthReceipt,
			scopeId,
			role: "qa",
			relaxRules: {},
			breakCallId: "js-1#0",
		});
		const serialized = JSON.stringify(transplant);
		expect(serialized).toContain("JS_BREAK_PROSE");
		expect(serialized).not.toContain("SECRET_JS_BREAK_OUTCOME");
		expect(serialized).not.toContain("SECRET_JS_RELAX_LIST");
		expect(serialized).not.toContain("SECRET_JS_INPUT_RELAX");
		expect(serialized).not.toContain("SECRET_JS_BREAK_RESULT");

		// Sole-purpose js exit: the whole js call and its toolResult are removed
		// from the transplant copy (inner yield entry must not survive either).
		const jsCall = transplant
			.flatMap((m) => (m.role === "assistant" && Array.isArray(m.content) ? m.content : []))
			.find((b) => b?.type === "toolCall" && b.id === "js-1");
		expect(jsCall).toBeUndefined();
		expect(transplant.find((m) => m.role === "toolResult" && m.toolCallId === "js-1")).toBeUndefined();
	});
});

describe("Shared-prefix relax intersection and lazy transplant splicing", () => {
	test("concurrent subscope relaxRules intersect monotonically into main (none absorbs; compact by min importance + newer note) and project into PrefixPointer", () => {
		const captured = [];
		const host = makeFakeHost();
		const station = new StewardStation({
			host,
			env: {},
			restoredState: {
				relax: {
					p1: compactRule(0.5, "parent summary", true),
					p2: compactRule(0.8, "parent note", true),
					p3: noneRule(),
					p4: compactRule(0.5, "parent note 4", true),
				},
			},
			onPrefixCaptured: (caps) => captured.push(...caps),
		});

		const first = station.beginTask({ context: "", async: [{ agent: "qa", name: "a", task: "a", solutionSpace: "" }] }, {}, { callId: "t1" });
		const second = station.beginTask({ context: "", async: [{ agent: "devops", name: "b", task: "b", solutionSpace: "" }] }, {}, { callId: "t2" });
		expect(first.kind).toBe("async");
		expect(second.kind).toBe("async");

		// Settle in FIFO order: qa-a first, devops-b second.
		station.settleQaResult(first.scopeId, {
			report: "qa report",
			relaxRules: {
				p1: noneRule(),
				p2: compactRule(0.8, "qa summary", true),
				w1: noneRule(),
			},
			transplantMessages: [
				{ role: "assistant", content: [{ type: "text", text: "QA work" }], stopReason: "stop", timestamp: 30 },
			],
			failed: false,
		});
		station.settleQaResult(second.scopeId, {
			report: "devops report",
			relaxRules: {
				p1: compactRule(0.1, "attempt replacement", true),
				p2: compactRule(0.3, "devops refined summary", true),
				w2: compactRule(0.5, "devops note"),
			},
			transplantMessages: [
				{ role: "assistant", content: [{ type: "text", text: "DevOps work" }], stopReason: "stop", timestamp: 31 },
			],
			failed: false,
		});

		const drained = station.drainReadyReports({ anchorKind: "user", anchorText: "DRAIN_ANCHOR" });
		expect(drained).toContain(first.scopeId);
		expect(drained).toContain(second.scopeId);

		expect(station.relaxRulesSnapshot()).toEqual({
			p1: noneRule(),
			p2: compactRule(0.3, "devops refined summary", true),
			p3: noneRule(),
			p4: compactRule(0.5, "parent note 4", true),
			w1: noneRule(),
			w2: compactRule(0.5, "devops note"),
		});

		// Main context projection honors the intersected rules.
		const conversation = [
			{ role: "user", content: [{ type: "text", text: "Parent" }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "toolCall", id: "p1", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolCall", id: "p2", name: "bash", arguments: { command: "ls" } },
				],
			},
			{ role: "toolResult", toolCallId: "p1", toolName: "read", content: [{ type: "text", text: "RAW1" }], timestamp: 3 },
			{ role: "toolResult", toolCallId: "p2", toolName: "bash", content: [{ type: "text", text: "RAW2" }], timestamp: 4 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 5,
				content: [{ type: "toolCall", id: "p3", name: "read", arguments: { path: "c.ts" } }],
			},
			{ role: "toolResult", toolCallId: "p3", toolName: "read", content: [{ type: "text", text: "RAW3" }], timestamp: 6 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 7,
				content: [
					{ type: "toolCall", id: "p4", name: "read", arguments: { path: "d.ts" } },
					{ type: "toolCall", id: "p5", name: "read", arguments: { path: "e.ts" } },
				],
			},
			{ role: "toolResult", toolCallId: "p4", toolName: "read", content: [{ type: "text", text: "RAW4" }], timestamp: 8 },
			{ role: "toolResult", toolCallId: "p5", toolName: "read", content: [{ type: "text", text: "RAW5" }], timestamp: 9 },
			{ role: "user", content: [{ type: "text", text: "DRAIN_ANCHOR" }], timestamp: 10 },
		];
		const projected = station.onContext(conversation, {}).messages;
		const projectedJson = JSON.stringify(projected);
		expect(projectedJson).not.toContain("RAW1");
		expect(projectedJson).not.toContain("RAW2");
		expect(projectedJson).not.toContain("RAW3");
		// Worker's unlisted p4 could not loosen main's existing applied replacement; p5 (no rule) remains verbatim.
		expect(projectedJson).not.toContain("RAW4");
		expect(projectedJson).toContain("REPLACED BY RELAX -- parent note 4");
		expect(projectedJson).toContain("RAW5");
		expect(projectedJson).toContain("REPLACED BY RELAX -- devops refined summary");
		// Drained ready reports are lazily spliced before the wake anchor.
		expect(projectedJson).toContain("QA work");
		expect(projectedJson).toContain("DevOps work");

		// Next wave's PrefixPointer inherits the intersected relax rules and the transplant batches.
		const third = station.beginTask({ context: "", async: [{ agent: "scout", name: "c", task: "c", solutionSpace: "" }] }, {}, { callId: "t3" });
		expect(third.kind).toBe("async");
		station.onContext(conversation, {});
		expect(captured).toHaveLength(1);
		const pointer = captured[0].pointer;
		expect(pointer.relaxRules).toEqual({
			p1: noneRule(),
			p2: compactRule(0.3, "devops refined summary", true),
			p3: noneRule(),
			p4: compactRule(0.5, "parent note 4", true),
			w1: noneRule(),
			w2: compactRule(0.5, "devops note"),
		});
		expect(pointer.transplants).toHaveLength(1);
		expect(pointer.transplants[0].anchorText).toBe("DRAIN_ANCHOR");
		expect(pointer.transplants[0].scopes.map((s) => s.scopeId)).toEqual([first.scopeId, second.scopeId]);
	});

	test("applyLazyTransplants is idempotent, non-mutating, inserts alternating user separators, and skips compacted/missing anchors", () => {
		const batches = normalizeTransplants([
			{
				anchorKind: "user",
				anchorText: "WAKE_PROMPT_ONE",
				exitPromptText: "WAKE_PROMPT_ONE",
				scopes: [
					{
						scopeId: "qa-one",
						role: "qa",
						messages: [
							{ role: "assistant", content: [{ type: "text", text: "QA_ONE_TEXT" }], stopReason: "stop", timestamp: 101 },
						],
					},
					{
						scopeId: "devops-two",
						role: "devops",
						messages: [
							{ role: "assistant", content: [{ type: "text", text: "DEVOPS_TWO_TEXT" }], stopReason: "stop", timestamp: 102 },
						],
					},
				],
			},
			{
				anchorKind: "toolResult",
				anchorToolCallId: "todo-drain",
				anchorText: "DRAIN_WAKE_TEXT",
				exitPromptText: "DRAIN_WAKE_TEXT",
				scopes: [
					{
						scopeId: "qa-three",
						role: "qa",
						messages: [
							{
								role: "assistant",
								content: [
									{ type: "text", text: "QA_THREE_TEXT" },
									{ type: "toolCall", id: "brk-3", name: "break", arguments: {} },
								],
								stopReason: "toolUse",
								timestamp: 103,
							},
							{
								role: "toolResult",
								toolCallId: "brk-3",
								toolName: "break",
								isError: false,
								content: [{ type: "text", text: "Exited subscope qa-three (qa)." }],
								timestamp: 104,
							},
						],
					},
				],
			},
		]);

		const base = deepFreeze([
			{ role: "user", content: [{ type: "text", text: "Base" }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [{ type: "toolCall", id: "todo-drain", name: "todo", arguments: { role: "qa", task: "follow" } }],
			},
			{
				role: "toolResult",
				toolCallId: "todo-drain",
				toolName: "todo",
				content: [{ type: "text", text: "Settled subscope working record(s) drained." }],
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "sibling-call",
				toolName: "read",
				content: [{ type: "text", text: "Sibling result must stay in the same toolResult group." }],
				timestamp: 4,
			},
			{
				role: "assistant",
				stopReason: "stop",
				timestamp: 5,
				content: [{ type: "text", text: "Prior main assistant reply" }],
			},
			{ role: "user", content: [{ type: "text", text: "WAKE_PROMPT_ONE" }], timestamp: 6 },
		]);
		const baseJson = JSON.stringify(base);

		const once = applyLazyTransplants(base, batches);
		expect(JSON.stringify(base)).toBe(baseJson);
		expect(once).not.toBe(base);

		const onceJson = JSON.stringify(once);
		expect(onceJson).toContain("QA_ONE_TEXT");
		expect(onceJson).toContain("DEVOPS_TWO_TEXT");
		expect(onceJson).toContain("QA_THREE_TEXT");
		expect(onceJson).not.toContain("Exited subscope qa-three (qa).");
		expect(onceJson).not.toContain("brk-3");

		// toolResult batch inserted after the entire sibling toolResult group, then user exit prompt.
		const siblingIdx = once.findIndex((m) => m.role === "toolResult" && m.toolCallId === "sibling-call");
		expect(once[siblingIdx + 1].role).toBe("assistant");
		expect(JSON.stringify(once[siblingIdx + 1])).toContain("QA_THREE_TEXT");
		const drainExitIdx = once.findIndex(
			(m) => m.role === "user" && m.content?.[0]?.text === "DRAIN_WAKE_TEXT",
		);
		expect(drainExitIdx).toBeGreaterThan(siblingIdx);

		// User anchor batch: preceding main message is assistant -> synthetic user separator prevents assistant->assistant.
		const wakeIdx = once.findIndex((m) => m.role === "user" && m.content?.[0]?.text === "WAKE_PROMPT_ONE");
		expect(once[wakeIdx - 1].role).toBe("assistant");
		expect(JSON.stringify(once[wakeIdx - 1])).toContain("DEVOPS_TWO_TEXT");
		expect(once[wakeIdx - 2].role).toBe("user");
		expect(once[wakeIdx - 2].content[0].text).toContain("Subscope devops-two (devops) working record:");
		// Between qa-one (assistant end) and devops-two (assistant start) a user separator was inserted too.
		const separators = once.filter(
			(m) => m.role === "user" && typeof m.content?.[0]?.text === "string" && m.content[0].text.startsWith("Subscope "),
		);
		expect(separators).toHaveLength(2);

		// Idempotent re-application returns the exact same array without duplicating records.
		const twice = applyLazyTransplants(once, batches);
		expect(twice).toBe(once);
		expect(JSON.stringify(twice)).toBe(onceJson);

		// Missing anchor after compaction drops the target: clean no-op, no throw, no mutation.
		const compacted = deepFreeze([
			{ role: "compactionSummary", summary: "Compacted summary", timestamp: 500 },
			{ role: "user", content: [{ type: "text", text: "Later user message" }], timestamp: 501 },
		]);
		const unchanged = applyLazyTransplants(compacted, batches);
		expect(unchanged).toBe(compacted);

		// toolResult transplant without explicit exitPromptText gets a generated English wake prompt fallback.
		const fallbackBatch = normalizeTransplants([
			{
				anchorKind: "toolResult",
				anchorToolCallId: "todo-fallback",
				scopes: [
					{
						scopeId: "qa-fallback",
						role: "qa",
						messages: [
							{ role: "assistant", content: [{ type: "text", text: "FALLBACK_RECORD" }], stopReason: "stop", timestamp: 501 },
						],
					},
				],
			},
		]);
		expect(fallbackBatch).toHaveLength(1);
		expect(fallbackBatch[0].exitPromptText).toContain("qa-fallback");
		expect(fallbackBatch[0].exitPromptText).toContain("outer Steward");

		// JS inner todo call anchor matching through details.innerCalls.
		const jsDrainMessages = [
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 600,
				content: [{ type: "toolCall", id: "js-1", name: "js", arguments: { code: "await api.todo(...)" } }],
			},
			{
				role: "toolResult",
				toolCallId: "js-1",
				toolName: "js",
				content: [{ type: "text", text: "> await AsyncFunction...\nok" }],
				details: { innerCalls: [{ id: "js-1#0", name: "todo", args: {} }] },
				timestamp: 601,
			},
			{ role: "assistant", stopReason: "stop", timestamp: 602, content: [{ type: "text", text: "After js" }] },
		];
		const jsBatch = normalizeTransplants([
			{
				anchorKind: "toolResult",
				anchorToolCallId: "js-1#0",
				anchorText: "JS_DRAIN_WAKE",
				exitPromptText: "JS_DRAIN_WAKE",
				scopes: [
					{
						scopeId: "qa-js",
						role: "qa",
						messages: [
							{ role: "assistant", content: [{ type: "text", text: "QA_JS_RECORD" }], stopReason: "stop", timestamp: 603 },
						],
					},
				],
			},
		]);
		const jsWired = applyLazyTransplants(jsDrainMessages, jsBatch);
		expect(jsWired[2].role).toBe("assistant");
		expect(JSON.stringify(jsWired[2])).toContain("QA_JS_RECORD");
		expect(jsWired[3].role).toBe("user");
		expect(jsWired[3].content[0].text).toBe("JS_DRAIN_WAKE");
		expect(applyLazyTransplants(jsWired, jsBatch)).toBe(jsWired);
	});
});

describe("Disk-backed lazy transplant, JSONL immutability, and recursive PrefixPointer inheritance", () => {
	test("wave1 worker break tightens shared prefix, transplants on drain, and wave2 inherits the record via PrefixPointer without mutating main JSONL", () => {
		const dir = makeTempDir();
		try {
			const disk = makeDiskSession(dir);
			const materializer = createPrefixMaterializer();

			const u0 = disk.appendMessage({
				role: "user",
				content: [{ type: "text", text: "PARENT_USER_REQUEST" }],
				timestamp: 1,
			});
			const a0 = disk.appendMessage({
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "thinking", thinking: "PARENT_THINKING" },
					{ type: "toolCall", id: "p1", name: "read", arguments: { path: "src/a.ts" } },
					{ type: "toolCall", id: "p2", name: "bash", arguments: { command: "ls" } },
				],
			});
			const r0 = disk.appendMessage({
				role: "toolResult",
				toolCallId: "p1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "PARENT_READ_RAW_1" }],
				timestamp: 3,
			});
			const r1 = disk.appendMessage({
				role: "toolResult",
				toolCallId: "p2",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "PARENT_BASH_RAW_2".repeat(60) }],
				timestamp: 4,
			});

			const captured = [];
			const hostTools = ["read", "write", "edit", "bash", "goal"];
			const makeHost = (messagesOf = () => disk.manager.buildSessionContext().messages) => ({
				tools: {
					listSpecs: () =>
						hostTools.map((name) => ({
							name,
							description: `${name} tool`,
							parameters: { type: "object" },
						})),
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
				session: {
					isReadOnlySubagent: () => false,
					agentIdOf: (ctx) => ctx?.agent?.id ?? null,
					sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
					messagesOf,
				},
				prefix: {
					capture: (ctx, live, parkedIds, relaxRules, transplants) =>
						capturePrefixPointer(
							disk.manager,
							live,
							parkedIds,
							relaxRules,
							transplants,
						),
					materialize: materializer.materialize,
				},
				report: { record: () => {} },
			});

			const station = new StewardStation({
				host: makeHost(),
				env: {},
				onPrefixCaptured: (caps) => captured.push(...caps),
			});

			const initialDiskRaw = disk.raw();

			// Main dispatches wave1 QA; context hook captures disk pointer before any relax/transplant.
			const wave1 = station.beginTask({ context: "", async: [{ agent: "qa", name: "wave1", task: "recon auth", solutionSpace: "" }] }, {}, { callId: "todo-1" });
			expect(wave1.kind).toBe("async");
			station.onContext([u0, a0, r0, r1], {});
			expect(captured).toHaveLength(1);
			const pointer1 = captured[0].pointer;
			expect(pointer1.kind).toBe("disk");
			expect(pointer1.kind === "disk" ? pointer1.byteOffset : 0).toBe(Buffer.byteLength(initialDiskRaw, "utf8"));

			// Wave1 worker owns its own messages only (zero parent history in child JSONL).
			const wave1Birth = `You are now in the scope qa-wave1,\nRole: QA (qa). Follow system prompt §Herdchestra Workflow & §Mode: QA.\nTask: recon auth`;
			const wave1Own = [
				{ role: "user", content: [{ type: "text", text: wave1Birth }], timestamp: 20 },
				{
					role: "user",
					herdSkill: true,
					capSig: "wave1-sig",
					content: [{ type: "text", text: "mode: QA\nrole: qa\nscope: qa-wave1" }],
					timestamp: 21,
				},
				{
					role: "assistant",
					stopReason: "toolUse",
					timestamp: 22,
					content: [
						{ type: "thinking", thinking: "WAVE1_THINKING_HIDDEN" },
						{ type: "text", text: "WAVE1_FOUND_AUTH_CONTRACT." },
						{ type: "toolCall", id: "w1", name: "read", arguments: { path: "src/auth.ts" } },
						{ type: "toolCall", id: "w2", name: "bash", arguments: { command: "grep -n auth src" } },
					],
				},
				{
					role: "toolResult",
					toolCallId: "w1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "WAVE1_AUTH_RAW_HIDDEN".repeat(60) }],
					timestamp: 23,
				},
				{
					role: "toolResult",
					toolCallId: "w2",
					toolName: "bash",
					isError: false,
					content: [{ type: "text", text: "WAVE1_GREP_RAW_HIDDEN" }],
					timestamp: 24,
				},
				{
					role: "assistant",
					stopReason: "toolUse",
					timestamp: 25,
					content: [
						{ type: "text", text: "WAVE1_CONTRACT_READY." },
						{
							type: "toolCall",
							id: "brk-wave1",
							name: "break",
							arguments: {
								relax: "1. read, none\n2. bash, compact 0.5 parent bash summary\n3. read, compact 0.5 auth.ts exports verifySession\n4. bash, none",
							},
						},
					],
				},
				{
					role: "toolResult",
					toolCallId: "brk-wave1",
					toolName: "break",
					isError: false,
					content: [{ type: "text", text: "WAVE1_BREAK_VERBOSE" }],
					timestamp: 26,
				},
			];
			const wave1Worker = new WorkerStation({
				scopeId: "qa-wave1",
				workerRole: "qa",
				prefixPointer: pointer1,
				birthReceipt: wave1Birth,
				host: makeHost(() => wave1Own),
				materializePrefix: materializer.materialize,
			});
			const workerCtx = { agent: { id: "qa-wave1" } };

			// Break aligns against full composed context: parent p1,p2 + own w1,w2.
			const brk = wave1Worker.commitBreak(
				{ relax: "1. read, none\n2. bash, compact 0.5 parent bash summary\n3. read, compact 0.5 auth.ts exports verifySession\n4. bash, none" },
				workerCtx,
				{ callId: "brk-wave1" },
			);
			expect(brk.ok).toBe(true);
			// Pre-compaction preprocessing activates pending compact rules
			// (lowest importance first, tie -> oldest first) until the view
			// falls below 1/3 of the window, then cancels host compaction.
			expect(wave1Worker.onBeforeCompact({ contextWindow: 900 }, workerCtx)).toEqual({ cancel: true });
			expect(wave1Worker.relaxRulesSnapshot()).toEqual({
				p1: noneRule(),
				p2: compactRule(0.5, "parent bash summary", true),
				w1: compactRule(0.5, "auth.ts exports verifySession", true),
				w2: noneRule(),
			});

			const wave1Transplant = wave1Worker.collectTransplantMessages(wave1Own, materializer.materialize);
			const wave1TransplantJson = JSON.stringify(wave1Transplant);
			expect(wave1TransplantJson).toContain("WAVE1_FOUND_AUTH_CONTRACT.");
			expect(wave1TransplantJson).toContain("WAVE1_CONTRACT_READY.");
			expect(wave1TransplantJson).toContain("REPLACED BY RELAX -- auth.ts exports verifySession");
			expect(wave1TransplantJson).not.toContain("WAVE1_THINKING_HIDDEN");
			expect(wave1TransplantJson).not.toContain("WAVE1_AUTH_RAW_HIDDEN");
			expect(wave1TransplantJson).not.toContain("WAVE1_GREP_RAW_HIDDEN");
			expect(wave1TransplantJson).not.toContain("WAVE1_BREAK_VERBOSE");
			expect(wave1TransplantJson).not.toContain(wave1Birth);
			const wave1BreakCall = wave1Transplant
				.flatMap((m) => (m.role === "assistant" && Array.isArray(m.content) ? m.content : []))
				.find((b) => b?.type === "toolCall" && b.id === "brk-wave1");
			expect(wave1BreakCall).toBeUndefined();
			expect(wave1TransplantJson).not.toContain("brk-wave1");
			expect(wave1TransplantJson).not.toContain("Exited subscope");

			// Settle wave1 into main (not parked -> waits in readyQueue).
			station.settleQaResult(
				"qa-wave1",
				{
					report: "WAVE1_PROSE",
					relaxRules: wave1Worker.relaxRulesSnapshot(),
					transplantMessages: wave1Transplant,
					failed: false,
				},
				{},
			);

			// Model calls todo while wave1 is ready -> drain branch anchors at the todo toolResult.
			const drainVerdict = station.beginTask({ context: "", async: [{ agent: "devops", name: "wave2", task: "implement", solutionSpace: "" }] }, {}, { callId: "todo-2" });
			expect(drainVerdict.kind).toBe("drain");
			const drainToolText = drainVerdict.result.content[0].text;
			expect(drainToolText).toContain("working record");
			expect(drainToolText).not.toContain("WAVE1_FOUND_AUTH_CONTRACT.");
			expect(station.relaxRulesSnapshot()).toEqual({
				p1: noneRule(),
				p2: compactRule(0.5, "parent bash summary", true),
				w1: compactRule(0.5, "auth.ts exports verifySession", true),
				w2: noneRule(),
			});

			// Persist the raw draining todo tool call + toolResult to main JSONL (normal main history, no transplant).
			const todo2Assistant = disk.appendMessage({
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 5,
				content: [{ type: "toolCall", id: "todo-2", name: "todo", arguments: { role: "devops", name: "wave2", task: "implement" } }],
			});
			const todo2Result = disk.appendMessage({
				role: "toolResult",
				toolCallId: "todo-2",
				toolName: "todo",
				isError: false,
				content: [{ type: "text", text: drainToolText }],
				timestamp: 6,
			});
			const diskRawBeforeTransplant = disk.raw();
			expect(diskRawBeforeTransplant).not.toContain("WAVE1_FOUND_AUTH_CONTRACT.");

			const mainMessages = [u0, a0, r0, r1, todo2Assistant, todo2Result];
			// Repeat outbound context calls: idempotent, no duplication, no disk mutation.
			const outbound1 = station.onContext(mainMessages, {}).messages;
			const outbound2 = station.onContext(mainMessages, {}).messages;
			expect(JSON.stringify(outbound2)).toBe(JSON.stringify(outbound1));
			expect(disk.raw()).toBe(diskRawBeforeTransplant);
			expect(JSON.stringify(mainMessages)).not.toContain("WAVE1_FOUND_AUTH_CONTRACT.");

			// Sequence: sibling-free toolResult(todo-2) -> wave1 record -> user exit prompt (anchor).
			const todo2ResultIdx = outbound1.findIndex((m) => m.role === "toolResult" && m.toolCallId === "todo-2");
			const exitPromptIdx = outbound1.findIndex(
				(m) => m.role === "user" && typeof m.content?.[0]?.text === "string" && m.content[0].text.includes("back in outer Steward"),
			);
			expect(todo2ResultIdx).toBeGreaterThanOrEqual(0);
			expect(exitPromptIdx).toBeGreaterThan(todo2ResultIdx);
			const outboundJson = JSON.stringify(outbound1);
			expect(outboundJson).toContain("WAVE1_FOUND_AUTH_CONTRACT.");
			expect(outboundJson).toContain("WAVE1_CONTRACT_READY.");
			expect(outboundJson).not.toContain("WAVE1_THINKING_HIDDEN");
			expect(outboundJson).not.toContain("PARENT_READ_RAW_1");
			expect(outboundJson).not.toContain("PARENT_BASH_RAW_2");
			expect(outbound1[exitPromptIdx].content[0].text).toContain("qa-wave1");
			// Exit prompt is preceded by the last non-exit record message; the
			// exit call/result must not appear anywhere in the outbound copy.
			expect(JSON.stringify(outbound1[exitPromptIdx - 1])).toContain("WAVE1_CONTRACT_READY.");
			expect(JSON.stringify(outbound1)).not.toContain("brk-wave1");
			expect(JSON.stringify(outbound1)).not.toContain("Exited subscope qa-wave1");

			// Now wave2 dispatch happens on the next turn; its pointer inherits relaxRules + wave1 transplant.
			const wave2 = station.beginTask({ context: "", async: [{ agent: "devops", name: "wave2", task: "implement", solutionSpace: "" }] }, {}, { callId: "todo-3" });
			expect(wave2.kind).toBe("async");
			station.onContext(mainMessages, {});
			expect(captured.length).toBe(2);
			const pointer2 = captured[1].pointer;
			expect(pointer2.relaxRules).toEqual({
				p1: noneRule(),
				p2: compactRule(0.5, "parent bash summary", true),
				w1: compactRule(0.5, "auth.ts exports verifySession", true),
				w2: noneRule(),
			});
			expect(pointer2.transplants).toHaveLength(1);
			expect(pointer2.transplants[0].anchorKind).toBe("toolResult");
			expect(pointer2.transplants[0].anchorToolCallId).toBe("todo-2");

			// Wave2 worker lazily composes parent disk prefix + transplanted wave1 record on every context hook.
			const wave2Own = [
				{
					role: "user",
					content: [{ type: "text", text: "You are now in the scope devops-wave2,\nRole: DevOps (devops)." }],
					timestamp: 40,
				},
				{
					role: "assistant",
					stopReason: "stop",
					timestamp: 41,
					content: [{ type: "text", text: "WAVE2_OWN_NOTE" }],
				},
			];
			const wave2Worker = new WorkerStation({
				scopeId: "devops-wave2",
				workerRole: "devops",
				prefixPointer: pointer2,
				host: makeHost(() => wave2Own),
				materializePrefix: materializer.materialize,
			});
			const wave2View = wave2Worker.composeContext(wave2Own, materializer.materialize);
			const wave2ViewJson = JSON.stringify(wave2View);
			// Inherited wave1 transplant is recursively available to wave2.
			expect(wave2ViewJson).toContain("WAVE1_FOUND_AUTH_CONTRACT.");
			expect(wave2ViewJson).toContain("WAVE1_CONTRACT_READY.");
			expect(wave2ViewJson).toContain("REPLACED BY RELAX -- auth.ts exports verifySession");
			expect(wave2ViewJson).toContain("back in outer Steward");
			expect(wave2ViewJson).toContain("WAVE2_OWN_NOTE");
			// Parent shared-prefix rules are projected to wave2 too; wave1's own thinking was stripped
			// during transplant, while inherited parent history keeps its original thinking blocks.
			expect(wave2ViewJson).not.toContain("PARENT_READ_RAW_1");
			expect(wave2ViewJson).toContain("REPLACED BY RELAX -- parent bash summary");
			expect(wave2ViewJson).not.toContain("WAVE1_THINKING_HIDDEN");
			expect(wave2ViewJson).toContain("PARENT_THINKING");
			// Own messages appear after inherited prefix.
			expect(wave2View.at(-1)).toBe(wave2Own[1]);
			// Main JSONL still never includes transplants or relaxed copies.
			expect(disk.raw()).toBe(diskRawBeforeTransplant);
			expect(disk.raw()).not.toContain("WAVE1_FOUND_AUTH_CONTRACT.");
		} finally {
			cleanup(dir);
		}
	});

	test("compaction boundary in main JSONL drops the transplant anchor cleanly during materialization", () => {
		const dir = makeTempDir();
		try {
			const disk = makeDiskSession(dir);
			const materializer = createPrefixMaterializer();

			disk.appendMessage({ role: "user", content: [{ type: "text", text: "OLD_USER" }], timestamp: 1 });
			disk.appendMessage({
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [{ type: "toolCall", id: "todo-old", name: "todo", arguments: {} }],
			});
			disk.appendMessage({
				role: "toolResult",
				toolCallId: "todo-old",
				toolName: "todo",
				content: [{ type: "text", text: "Settled subscope drained." }],
				timestamp: 3,
			});
			const kept = disk.appendMessage({
				role: "user",
				content: [{ type: "text", text: "KEPT_AFTER_COMPACTION" }],
				timestamp: 4,
			});
			const keptEntry = disk.entries.find((entry) => entry.message === kept);
			disk.appendCompaction("Summary of earlier conversation", keptEntry.id);

			const pointer = capturePrefixPointer(disk.manager, null, [], { p1: noneRule() }, [
				{
					anchorKind: "toolResult",
					anchorToolCallId: "todo-old",
					anchorText: "Old drain wake",
					exitPromptText: "Old drain wake",
					scopes: [
						{
							scopeId: "qa-old",
							role: "qa",
							messages: [
								{ role: "assistant", content: [{ type: "text", text: "STALE_TRANSPLANT_RECORD" }], stopReason: "stop", timestamp: 9 },
							],
						},
					],
				},
			]);
			const materialized = materializer.materialize(pointer);
			expect(materialized[0].role).toBe("compactionSummary");
			expect(materialized[0].summary).toBe("Summary of earlier conversation");
			expect(JSON.stringify(materialized)).toContain("KEPT_AFTER_COMPACTION");
			expect(JSON.stringify(materialized)).not.toContain("STALE_TRANSPLANT_RECORD");
			expect(JSON.stringify(materialized)).not.toContain("OLD_USER");
		} finally {
			cleanup(dir);
		}
	});

	test("StewardStation splices transplants before compaction, retires them at the state layer on session_compact, and does not resurrect them from snapshots", () => {
		const transplantBatch = {
			anchorKind: "toolResult",
			anchorToolCallId: "todo-steward-compact",
			anchorText: "STEWARD_COMPACT_DRAIN_WAKE",
			exitPromptText: "STEWARD_COMPACT_DRAIN_WAKE",
			scopes: [
				{
					scopeId: "qa-steward-compact",
					role: "qa",
					messages: [
						{
							role: "assistant",
							content: [{ type: "text", text: "STEWARD_COMPACT_TRANSPLANT_TEXT" }],
							stopReason: "stop",
							timestamp: 201,
						},
					],
				},
			],
		};
		const persisted = [];
		const station = new StewardStation({
			host: makeFakeHost(),
			env: {},
			restoredState: {
				relax: { "steward-compact-read": noneRule() },
				transplants: [transplantBatch],
			},
			onPersist: (state) => persisted.push(state),
		});
		const anchoredMessages = [
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 200,
				content: [
					{
						type: "toolCall",
						id: "todo-steward-compact",
						name: "todo",
						arguments: { role: "qa", task: "audit" },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "todo-steward-compact",
				toolName: "todo",
				content: [{ type: "text", text: "Settled subscope working record(s) drained." }],
				timestamp: 202,
			},
			{ role: "user", content: [{ type: "text", text: "continue after drain" }], timestamp: 203 },
		];

		const beforeCompact = station.onContext(anchoredMessages, {}).messages;
		expect(JSON.stringify(beforeCompact)).toContain("STEWARD_COMPACT_TRANSPLANT_TEXT");
		expect(station.transplantsSnapshot()).toHaveLength(1);
		expect(station.relaxRulesSnapshot()).toEqual({ "steward-compact-read": noneRule() });

		station.onSessionCompact({});
		expect(station.transplants).toEqual([]);
		expect(station.transplantsSnapshot()).toEqual([]);
		expect(station.relaxRulesSnapshot()).toEqual({ "steward-compact-read": noneRule() });
		expect(persisted.at(-1)?.transplants).toEqual([]);

		// The anchor still exists in the caller-supplied messages; retirement is a Station-state
		// transition, not merely materializer anchor-loss skipping.
		const afterCompact = station.onContext(anchoredMessages, {}).messages;
		expect(JSON.stringify(afterCompact)).not.toContain("STEWARD_COMPACT_TRANSPLANT_TEXT");
		expect(JSON.stringify(afterCompact)).toContain("Settled subscope working record(s) drained.");

		const restored = new StewardStation({
			host: makeFakeHost(),
			env: {},
			restoredState: persisted.at(-1),
		});
		expect(restored.transplants).toEqual([]);
		expect(JSON.stringify(restored.onContext(anchoredMessages, {}).messages)).not.toContain(
			"STEWARD_COMPACT_TRANSPLANT_TEXT",
		);

		station.onSessionCompact({});
		expect(station.transplants).toEqual([]);
		expect(persisted.at(-1)?.transplants).toEqual([]);
	});
});

describe("Settlement delivery paths anchor and splice transplanted records", () => {
	test("onSessionStop drain returns exit/wake prompt as additionalContext and splices the subscope record before it on outbound context", () => {
		const host = makeFakeHost();
		const station = new StewardStation({ host, env: {} });
		const started = station.beginTask({ context: "", async: [{ agent: "qa", name: "drain", task: "check", solutionSpace: "" }] }, {}, { callId: "todo-start" });
		expect(started.kind).toBe("async");
		// Capture prefix for the running scope so settling is realistic.
		station.onContext([], {});

		const record = [
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 70,
				content: [
					{ type: "text", text: "DRAINED_CHILD_PROSE" },
					{ type: "toolCall", id: "brk-drain", name: "break", arguments: {} },
				],
			},
			{
				role: "toolResult",
				toolCallId: "brk-drain",
				toolName: "break",
				isError: false,
				content: [{ type: "text", text: "Exited subscope qa-drain (qa)." }],
				timestamp: 71,
			},
		];
		station.settleQaResult(
			started.scopeId,
			{
				report: "DRAIN_REPORT",
				relaxRules: { p1: noneRule(), p2: compactRule(0.5, "drained prefix note") },
				transplantMessages: record,
				failed: false,
			},
			{},
		);

		const feedback = station.onSessionStop({}, { officialGoalActive: false });
		expect(feedback?.continue).toBe(true);
		expect(feedback?.additionalContext).toContain(started.scopeId);
		expect(feedback?.additionalContext).toContain("back in outer Steward");
		expect(feedback?.additionalContext).not.toContain("DRAINED_CHILD_PROSE");

		// Intersection applied even on the onSessionStop drain path.
		expect(station.relaxRulesSnapshot()).toEqual({ p1: noneRule(), p2: compactRule(0.5, "drained prefix note") });
		expect(station.transplantsSnapshot()).toHaveLength(1);
		expect(station.transplantsSnapshot()[0]).toMatchObject({
			anchorKind: "user",
			anchorText: feedback.additionalContext,
		});

		const wake = { role: "user", content: [{ type: "text", text: feedback.additionalContext }], timestamp: 72 };
		const input = deepFreeze([
			{ role: "user", content: [{ type: "text", text: "Earlier parent user" }], timestamp: 1 },
			wake,
		]);
		const outbound = station.onContext(input, {}).messages;
		expect(JSON.stringify(input)).not.toContain("DRAINED_CHILD_PROSE");
		expect(outbound.at(-1)).toBe(wake);
		expect(outbound[outbound.length - 2].role).toBe("assistant");
		expect(JSON.stringify(outbound)).not.toContain("brk-drain");
		expect(JSON.stringify(outbound)).not.toContain("Exited subscope");
		expect(JSON.stringify(outbound.slice(0, -1))).toContain("DRAINED_CHILD_PROSE");
		expect(JSON.stringify(outbound)).not.toContain("DRAIN_REPORT");
		// Repeated onContext returns the same outbound splice without duplicating the record.
		const again = station.onContext(input, {}).messages;
		expect(JSON.stringify(again)).toBe(JSON.stringify(outbound));
	});
});

describe("Exit-control (yield/break) is never transplanted back: payload lives only in the wake prompt", () => {
	const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;

	test("direct yield in a mixed batch: call+result removed, sibling read kept/paired, unlisted cannot resurrect, payload occurs exactly once (in wake prompt), original untouched", () => {
		const scopeId = "qa-dry";
		const birthReceipt = `You are now in the scope ${scopeId},\nRole: QA (qa).`;
		const workerMessages = deepFreeze([
			{ role: "user", content: [{ type: "text", text: birthReceipt }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "text", text: "DRY_PROSE" },
					{ type: "toolCall", id: "r-dry", name: "read", arguments: { path: "src/a.mjs" } },
					{
						type: "toolCall",
						id: "y-dry",
						name: "yield",
						arguments: { data: { note: "DRY_PAYLOAD_MARKER" }, error: null, key: "k1", relax: "1. read, compact 0.5 DRY_PAYLOAD_MARKER" },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "r-dry",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "DRY_READ_RAW" }],
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "y-dry",
				toolName: "yield",
				isError: false,
				content: [{ type: "text", text: "DRY_YIELD_RESULT_MARKER" }],
				details: { stopLoop: true, result: { delivered: true } },
				timestamp: 4,
			},
		]);
		const beforeJson = JSON.stringify(workerMessages);

		const transplant = buildWorkerTransplantMessages(workerMessages, {
			birthReceipt,
			scopeId,
			role: "qa",
			relaxRules: { "r-dry": compactRule(0.5, "read summary", true) },
			breakCallId: "y-dry",
		});

		expect(JSON.stringify(workerMessages)).toBe(beforeJson);
		expect(allCalls(transplant).map((c) => c.id)).toEqual(["r-dry"]);
		expect(allToolResults(transplant).map((r) => r.toolCallId)).toEqual(["r-dry"]);
		expectPairing(transplant);
		expect(textOf(transplant.at(-2))).toContain("DRY_PROSE");
		expect(lastToolResultFor(transplant, "r-dry")?.content).toEqual([
			{ type: "text", text: "REPLACED BY RELAX -- read summary" },
		]);
		const serialized = JSON.stringify(transplant);
		for (const leaked of ["y-dry", "DRY_PAYLOAD_MARKER", "DRY_YIELD_RESULT_MARKER", "DRY_READ_RAW"]) {
			expect(serialized, `transplant must not contain ${leaked}`).not.toContain(leaked);
		}

		const wake = formatSubscopeWakePrompt([
			{
				scope: scopeId,
				role: "qa",
				transplantMessages: transplant,
				failed: false,
				yieldPayload: { key: "k1", data: { note: "DRY_PAYLOAD_MARKER" }, error: null },
			},
		]);
		const outbound = [...transplant, { role: "user", content: [{ type: "text", text: wake }] }];
		expect(countOccurrences(JSON.stringify(outbound), "DRY_PAYLOAD_MARKER")).toBe(1);
		expect(wake).toContain("DRY_PAYLOAD_MARKER");
	});

	test("nested-dry worker: bash evidence and nested-task refusal survive transplant while yield call/result and payload stay out", () => {
		const scopeId = "qa-offline";
		const birthReceipt = `You are now in the scope ${scopeId},\nRole: QA (qa).`;
		const workerMessages = deepFreeze([
			{ role: "user", content: [{ type: "text", text: birthReceipt }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "toolCall", id: "w-bash", name: "bash", arguments: { command: "printf 'WORKER_BASH_MARKER'" } },
					{
						type: "toolCall",
						id: "w-nested",
						name: "task",
						arguments: {
							context: "Nested dispatch attempt from inside a worker.",
							async: [
								{
									agent: "devops",
									name: "Grandchild",
									task: "GRANDCHILD_SHOULD_NOT_RUN",
									solutionSpace: "must be rejected: multi-level task is forbidden",
								},
							],
						},
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "w-bash",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "WORKER_BASH_MARKER" }],
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "w-nested",
				toolName: "task",
				isError: true,
				content: [{ type: "text", text: "Only MAIN may dispatch task. In a worker or sync role, yield to MAIN first." }],
				details: { code: "DISPATCH_OUTSIDE_ONLY" },
				timestamp: 4,
			},
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 5,
				content: [
					{
						type: "toolCall",
						id: "w-yield",
						name: "yield",
						arguments: {
							data: { marker: "DRY_PAYLOAD_MARKER", from: "offline-worker" },
							error: null,
							key: "offline-smoke",
							relax: "1. bash, compact 1 kept\n2. task, compact 1 kept",
						},
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "w-yield",
				toolName: "yield",
				isError: false,
				content: [{ type: "text", text: "QA subscope exited: qa-offline." }],
				details: { stopLoop: true, result: { delivered: true } },
				timestamp: 6,
			},
		]);

		const transplant = buildWorkerTransplantMessages(workerMessages, {
			birthReceipt,
			scopeId,
			role: "qa",
			relaxRules: {},
			breakCallId: "w-yield",
		});

		expectPairing(transplant);
		expect(allCalls(transplant).map((c) => c.id)).toEqual(["w-bash", "w-nested"]);
		expect(allToolResults(transplant).map((r) => r.toolCallId)).toEqual(["w-bash", "w-nested"]);
		const serialized = JSON.stringify(transplant);
		expect(serialized).toContain("WORKER_BASH_MARKER");
		expect(serialized).toContain("DISPATCH_OUTSIDE_ONLY");
		expect(serialized).toContain("Only MAIN may dispatch task");
		for (const leaked of ["w-yield", "DRY_PAYLOAD_MARKER", "QA subscope exited"]) {
			expect(serialized, `transplant must not contain ${leaked}`).not.toContain(leaked);
		}

		const wake = formatSubscopeWakePrompt([
			{
				scope: scopeId,
				role: "qa",
				transplantMessages: transplant,
				failed: false,
				yieldPayload: {
					key: "offline-smoke",
					data: { marker: "DRY_PAYLOAD_MARKER", from: "offline-worker" },
					error: null,
				},
			},
		]);
		const outbound = [...transplant, { role: "user", content: [{ type: "text", text: wake }] }];
		expect(wake).toContain("Structured yield");
		expect(wake).toContain("messages above are the relaxed working record");
		expect(countOccurrences(JSON.stringify(outbound), "DRY_PAYLOAD_MARKER")).toBe(1);
	});

	test("legacy break, double yield and orphan yield result: every exit call/result vanishes, prose keeps order", () => {
		const scopeId = "qa-orphan";
		const birthReceipt = `You are now in the scope ${scopeId},\nRole: QA (qa).`;
		const workerMessages = [
			{ role: "user", content: [{ type: "text", text: birthReceipt }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [{ type: "text", text: "ORPHAN_PROSE_ONE" }, { type: "toolCall", id: "y-a", name: "yield", arguments: { data: 1 } }],
			},
			{ role: "toolResult", toolCallId: "y-a", toolName: "yield", isError: false, content: [{ type: "text", text: "ORPHAN_YA" }], timestamp: 3 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 4,
				content: [{ type: "text", text: "ORPHAN_PROSE_TWO" }, { type: "toolCall", id: "y-b", name: "break", arguments: {} }],
			},
			{ role: "toolResult", toolCallId: "y-orphan", toolName: "yield", isError: false, content: [{ type: "text", text: "ORPHAN_RESULT" }], timestamp: 5 },
		];

		const transplant = buildWorkerTransplantMessages(workerMessages, {
			birthReceipt,
			scopeId,
			role: "qa",
			relaxRules: {},
			breakCallId: "y-a",
		});

		expect(allCalls(transplant)).toEqual([]);
		expect(allToolResults(transplant)).toEqual([]);
		expectPairing(transplant);
		const joined = transplant.map(textOf).join("\n");
		expect(joined).toContain("ORPHAN_PROSE_ONE");
		expect(joined).toContain("ORPHAN_PROSE_TWO");
		expect(joined.indexOf("ORPHAN_PROSE_ONE")).toBeLessThan(joined.indexOf("ORPHAN_PROSE_TWO"));
		const serialized = JSON.stringify(transplant);
		for (const leaked of ["y-a", "y-b", "y-orphan", "ORPHAN_YA", "ORPHAN_RESULT"]) {
			expect(serialized, `transplant must not contain ${leaked}`).not.toContain(leaked);
		}
	});

	for (const wrapper of ["js", "eval"]) test(`mixed ${wrapper}: outer wrapper retained with cleared arguments, non-exit inner call kept, exit inner entry removed`, () => {
		const scopeId = "qa-jsmix";
		const birthReceipt = `You are now in the scope ${scopeId},\nRole: QA (qa).`;
		const workerMessages = [
			{ role: "user", content: [{ type: "text", text: birthReceipt }], timestamp: 1 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "text", text: "JS_MIXED_PROSE" },
					{
						type: "toolCall",
						id: "js-9", name: wrapper,
						arguments: { code: "await api.yield({ data: 'JS_MIXED_SECRET' })", inputs: { relax: "JS_MIXED_SECRET" } },
					},
				],
			},
			{
				role: "toolResult",
				toolCallId: "js-9",
				toolName: wrapper,
				isError: false,
				content: [{ type: "text", text: "JS_MIXED_SECRET: YIELD_OUTCOME" }],
				details: {
					innerCalls: [
						{ id: "js-9#0", name: "read", args: { path: "src/b.mjs" }, resultText: "READ_OUTCOME", isError: false },
						{ id: "js-9#1", name: "yield", args: { data: { note: "JS_MIXED_SECRET" } }, resultText: "YIELD_OUTCOME", isError: false },
					],
				},
				timestamp: 3,
			},
		];

		const transplant = buildWorkerTransplantMessages(workerMessages, {
			birthReceipt,
			scopeId,
			role: "qa",
			relaxRules: {},
			breakCallId: "js-9#1",
		});

		const jsCall = allCalls(transplant).find((c) => c.id === "js-9");
		expect(jsCall).toEqual({ type: "toolCall", id: "js-9", name: wrapper, arguments: {} });
		const jsResult = transplant.find((m) => m.role === "toolResult" && m.toolCallId === "js-9");
		expect(jsResult).toBeDefined();
		expect(textOf(jsResult)).toContain("READ_OUTCOME");
		expect(jsResult.details.innerCalls).toHaveLength(1);
		expect(jsResult.details.innerCalls[0].name).toBe("read");
		expect(jsResult.details.innerCalls[0].resultText).toBe("READ_OUTCOME");
		expectPairing(transplant);
		const serialized = JSON.stringify(transplant);
		for (const leaked of ["JS_MIXED_SECRET", "YIELD_OUTCOME", "js-9#1"]) {
			expect(serialized, `transplant must not contain ${leaked}`).not.toContain(leaked);
		}
	});

	test("old persisted batches are cleaned on normalize+splice, identical text in different scopes is not de-duplicated, parent-local yield is untouched, re-apply is idempotent", () => {
		const batches = normalizeTransplants([
			{
				anchorKind: "user",
				anchorText: "WAKE_OLD_BATCH",
				exitPromptText: "WAKE_OLD_BATCH",
				scopes: [
					{
						scopeId: "qa-old-a",
						role: "qa",
						messages: [
							{
								role: "assistant",
								stopReason: "toolUse",
								timestamp: 11,
								content: [
									{ type: "text", text: "SAME_TEXT_BODY" },
									{ type: "toolCall", id: "old-y1", name: "yield", arguments: { data: "OLD_SECRET" } },
								],
							},
							{ role: "toolResult", toolCallId: "old-y1", toolName: "yield", isError: false, content: [{ type: "text", text: "OLD_YIELD_RESULT" }], timestamp: 12 },
						],
					},
					{
						scopeId: "qa-old-b",
						role: "qa",
						messages: [
							{ role: "assistant", stopReason: "stop", timestamp: 13, content: [{ type: "text", text: "SAME_TEXT_BODY" }] },
						],
					},
				],
			},
		]);
		expect(batches).toHaveLength(1);

		const base = deepFreeze([
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 1,
				content: [{ type: "toolCall", id: "parent-y1", name: "yield", arguments: { data: "PARENT_LOCAL" } }],
			},
			{ role: "toolResult", toolCallId: "parent-y1", toolName: "yield", isError: false, content: [{ type: "text", text: "PARENT_LOCAL_RESULT" }], timestamp: 2 },
			{ role: "user", content: [{ type: "text", text: "WAKE_OLD_BATCH" }], timestamp: 3 },
		]);

		const once = applyLazyTransplants(base, batches);
		const onceJson = JSON.stringify(once);
		expect(countOccurrences(onceJson, "SAME_TEXT_BODY")).toBe(2);
		expect(onceJson).not.toContain("old-y1");
		expect(onceJson).not.toContain("OLD_SECRET");
		expect(onceJson).not.toContain("OLD_YIELD_RESULT");
		// The parent's own local yield call/result in the base history must survive.
		expect(onceJson).toContain("parent-y1");
		expect(onceJson).toContain("PARENT_LOCAL_RESULT");

		const twice = applyLazyTransplants(once, batches);
		expect(twice).toBe(once);
		expect(JSON.stringify(twice)).toBe(onceJson);
	});

	test("legacy exit-only tool anchors retain one handover across replay", () => {
		const batches = normalizeTransplants([{ anchorKind: "toolResult", anchorToolCallId: "d", exitPromptText: "HANDOVER", scopes: [{ scopeId: "qa-old", messages: [
			{ role: "assistant", content: [{ type: "toolCall", name: "yield", id: "y" }] },
			{ role: "toolResult", toolName: "yield", toolCallId: "y", content: "HANDOVER" },
		] }] }]);
		const base = [{ role: "toolResult", toolName: "task", toolCallId: "d", content: "drained" }];
		const once = applyLazyTransplants(base, batches);
		expect(once.map(textOf)).toEqual(["drained", "HANDOVER"]);
		expect(applyLazyTransplants(once, batches)).toBe(once);
	});

	test("exit-only scope still hands over its payload exactly once via the wake prompt (no transplant record)", () => {
		const wake = formatSubscopeWakePrompt([
			{
				scope: "qa-only",
				role: "qa",
				transplantMessages: [],
				failed: false,
				yieldPayload: { key: "only", data: { note: "ONLY_PAYLOAD_MARKER" }, error: null },
			},
		]);
		expect(countOccurrences(wake, "ONLY_PAYLOAD_MARKER")).toBe(1);
		expect(wake).not.toContain("messages above");
	});

	test("wake prompt consumed inside a sync scope does not claim a return to outer Steward", () => {
		const single = formatSubscopeWakePrompt(
			[
				{
					scope: "qa-sync-in",
					role: "qa",
					transplantMessages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "IN_SYNC_BODY" }] }],
					failed: false,
					yieldPayload: { key: "k", data: { v: 1 }, error: null },
				},
			],
			"devops",
		);
		expect(single).toContain("devops");
		expect(single).not.toContain("back in outer Steward");
		expect(single).toMatch(/same session|still in|sync scope/i);

		const multi = formatSubscopeWakePrompt(
			[
				{ scope: "qa-m1", role: "qa", transplantMessages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "M1" }] }], failed: false },
				{ scope: "devops-m2", role: "devops", transplantMessages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "M2" }] }], failed: false },
			],
			"qa",
		);
		expect(multi).toContain("qa");
		expect(multi).not.toContain("back in outer Steward");
		expect(multi).toMatch(/same session|still in|sync scope/i);
	});
});
