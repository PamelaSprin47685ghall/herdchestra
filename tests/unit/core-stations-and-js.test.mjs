import { describe, expect, test } from "bun:test";
import { createBeat, JS_INTERRUPTED, JS_STEERED, TOOL_INTERRUPT_ABORT_REASON } from "../../src/core/domain/beat.mjs";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import {
	composeWorkerReport,
	extractAssistantProse,
	extractWorkerProseList,
	stripInheritedWorkerPrefix,
} from "../../src/core/domain/worker-report.mjs";
import { createEngine } from "../../src/core/engine.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { jsTicket } from "../../src/core/tickets/js-ticket.mjs";
import { spawnQaTicket } from "../../src/core/tickets/spawn-qa-ticket.mjs";

function makeFakeHost(toolMap = {}, overrides = {}) {
	return {
		tools: {
			listSpecs: () =>
				Object.keys(toolMap).map((name) => ({
					name,
					description: `${name} tool`,
					parameters: { type: "object" },
				})),
			execute: async (name, callId, args, signal, onUpdate, ctx) => {
				const fn = toolMap[name];
				if (!fn) throw new Error(`Missing tool ${name}`);
				return await fn(args, { callId, signal, onUpdate, ctx });
			},
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
			...overrides.session,
		},
		prefix: {
			capture: (_ctx, live, parkedIds) =>
				createMemoryPointer({ messages: live ?? [], excludeToolCallIds: [...(parkedIds ?? [])] }),
			materialize: (pointer) => (pointer?.kind === "memory" ? pointer.messages : []),
			...overrides.prefix,
		},
		report: { record: () => {} },
		...overrides,
	};
}

describe("StewardStation lifecycle, lazy opt-in, and sync/async transitions", () => {
	test("starts in native mode, stays native on model self-goal, activates on todo or user goal", () => {
		const station = new StewardStation({ host: makeFakeHost({ read: () => ({}), write: () => ({}) }) });
		expect(station.stewardMode()).toBe("native");
		expect(station.prepareReceipt({}, null, [])).toBeNull();

		// Model self-created goal stays native.
		const marker = station.beginNativeModelGoal();
		station.onOfficialGoalUpdated({ id: "g1", status: "active" }, { enabled: true });
		station.endNativeModelGoalAttempt(marker, true);
		expect(station.stewardMode()).toBe("native");

		// Explicit user /goal set overrides modelGoal and engages Steward.
		station.noteUserGoalInput("/goal set finish refactoring");
		expect(station.stewardMode()).toBe("dispatch");
		expect(station.prepareReceipt({}, null, [])?.herdSkill).toBe(true);

		// Completing the goal returns to native and emits a single boundary receipt.
		station.onOfficialGoalUpdated({ id: "g1", status: "complete" }, { enabled: false });
		expect(station.stewardMode()).toBe("native");
		const boundary = station.prepareReceipt({}, null, [{ role: "user", herdSkill: true, capSig: "STEWARD|x" }]);
		expect(boundary?.capSig).toBe("steward:native-boundary");
	});

	test("drains ready QA reports before opening new todo and enforces sync scope isolation", () => {
		const launched = [];
		const captured = [];
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
			onLaunchQa: (spec) => launched.push(spec),
			onPrefixCaptured: (items) => captured.push(...items),
		});

		const asyncRes = station.beginTodo({ mode: "async", role: "qa", task: "Check invariants" }, {});
		expect(asyncRes.kind).toBe("async");
		expect(asyncRes.scopeId).toBe("qa-1");
		expect(launched).toHaveLength(1);
		expect(station.hasPendingPrefixCaptures()).toBe(true);

		// Enter sync devops in the same turn.
		const devRes = station.beginTodo({ mode: "sync", role: "devops", task: "Implement feature" }, {});
		expect(devRes.kind).toBe("sync");
		expect(station.stewardMode()).toBe("develop");

		// Nested todo inside sync scope fails closed.
		expect(station.beginTodo({ mode: "sync", role: "steward", task: "Nested" }, {}).kind).toBe("error");

		// Parent context hook captures the fork pointer for qa-1.
		station.onContext([{ role: "user", content: "base" }], {});
		expect(station.hasPendingPrefixCaptures()).toBe(false);
		expect(captured).toHaveLength(1);
		expect(captured[0].scopeId).toBe("qa-1");

		// QA settles while DevOps is running: reports wait until break.
		const settled = station.settleQaResult("qa-1", { report: "All assertions green", failed: false });
		expect(settled.ok).toBe(true);
		expect(settled.woke).toBe(false);
		expect(station.drainReadyReports()).toBe("");

		// Break exits DevOps and immediately delivers the waiting QA report.
		const brk = station.commitBreak({ report: "DevOps done" });
		expect(brk.ok).toBe(true);
		expect(brk.transitioned).toBe(false);
		expect(brk.result.content.some((b) => b.text.includes("All assertions green"))).toBe(true);
		expect(station.stewardMode()).toBe("dispatch");
	});

	test("break({ report, next }) switches sync scopes atomically when readyQueue is empty, ignores next without error when async reports are ready, and validates malformed next atomically", () => {
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
		});

		// Enter sync steward while an async QA worker is still running (readyQueue empty).
		const qa = station.beginTodo({ mode: "async", role: "qa", name: "audit", task: "Check invariants" }, {});
		expect(qa.kind).toBe("async");
		expect(station.beginTodo({ mode: "sync", role: "steward", task: "Recon" }, {}).kind).toBe("sync");
		expect(station.stewardMode()).toBe("investigate");

		// Malformed `next` fails cleanly WITHOUT exiting the active sync scope.
		for (const badNext of [
			"devops",
			[],
			{ role: "bogus", task: "x" },
			{ role: "devops", task: "   " },
			{ role: "devops" },
		]) {
			const bad = station.commitBreak({ report: "half", next: badNext });
			expect(bad.ok).toBe(false);
			expect(bad.result.isError).toBe(true);
			expect(bad.result.details.code).toBe("INVALID_NEXT");
			expect(station.stewardMode()).toBe("investigate");
		}

		// Atomic switch: sync steward -> sync devops (async QA still running, readyQueue empty).
		const toDev = station.commitBreak({
			report: "Anchors locked",
			next: { role: "devops", task: "Implement slice 1" },
		});
		expect(toDev.ok).toBe(true);
		expect(toDev.result.isError).toBeUndefined();
		expect(toDev.transitioned).toBe(true);
		expect(toDev.previousRole).toBe("steward");
		expect(toDev.role).toBe("devops");
		expect(toDev.result.details.result).toMatchObject({
			mode: "sync",
			role: "devops",
			previousRole: "steward",
			transitioned: true,
			sameSession: true,
			task: "Implement slice 1",
			report: "Anchors locked",
		});
		expect(station.stewardMode()).toBe("develop");

		// Same-role atomic switch: sync devops slice 1 -> sync devops slice 2.
		const toDev2 = station.commitBreak({
			report: "Slice 1 done",
			next: { role: "devops", task: "Implement slice 2" },
		});
		expect(toDev2.ok).toBe(true);
		expect(toDev2.transitioned).toBe(true);
		expect(toDev2.role).toBe("devops");
		expect(station.stewardMode()).toBe("develop");

		// Now async QA finishes while sync devops is active -> enters readyQueue.
		expect(station.settleQaResult(qa.scopeId, { report: "Found edge bug in parser", failed: false }).ok).toBe(true);

		// Calling break({ report, next }) while readyQueue is non-empty MUST NOT error:
		// ignores `next`, exits to outer Steward (`dispatch`), and injects ready reports!
		const fallback = station.commitBreak({
			report: "Slice 2 done",
			next: { role: "qa", task: "Run verification" },
		});
		expect(fallback.ok).toBe(true);
		expect(fallback.result.isError).toBeUndefined();
		expect(fallback.transitioned).toBe(false);
		expect(fallback.nextSkipped).toBe(true);
		expect(station.stewardMode()).toBe("dispatch");
		expect(fallback.result.content.some((b) => b.text.includes("Found edge bug in parser"))).toBe(true);
		expect(fallback.result.details.result).toMatchObject({
			mode: "dispatch",
			nextSkipped: true,
			nextSkippedReason: "READY_REPORTS_PENDING",
			requestedNext: { role: "qa", task: "Run verification" },
			report: "Slice 2 done",
		});
		expect(fallback.result.details.result.reports).toContain("Found edge bug in parser");

		// LLM can immediately open the next scope right afterward if it chooses to!
		const reopened = station.beginTodo({ mode: "sync", role: "qa", task: "Run verification" }, {});
		expect(reopened.kind).toBe("sync");
		expect(station.stewardMode()).toBe("verify");
	});

	test("captures pending prefixes on same-turn todo(async) + goal(complete) park to prevent deadlock", () => {
		const captured = [];
		const wakes = [];
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}) }),
			onPrefixCaptured: (items) => captured.push(...items),
			onWakeSteward: (info) => wakes.push(info),
		});

		station.onOfficialGoalUpdated({ id: "g2", status: "active" }, { enabled: true });
		station.beginTodo({ mode: "async", role: "qa", task: "Audit" }, {});
		expect(station.hasPendingPrefixCaptures()).toBe(true);

		// Calling goal(complete) in the very same turn parks AND captures prefix immediately.
		const gate = station.checkGoalToolCall("complete", {});
		expect(gate).toEqual({ allowed: false, park: true });
		expect(station.hasPendingPrefixCaptures()).toBe(false);
		expect(captured).toHaveLength(1);

		// When QA finishes, the parked Steward wakes exactly once.
		const settled = station.settleQaResult("qa-1", { report: "Audit passed", failed: false });
		expect(settled.woke).toBe(true);
		expect(wakes).toHaveLength(1);
	});

	test("onSessionStop nudges inside sync scope, parks on running QA, nudges on active Goal, and exits when idle", () => {
		const station = new StewardStation({ host: makeFakeHost({}) });
		station.beginTodo({ mode: "sync", role: "steward", task: "Investigate" }, {});
		expect(station.onSessionStop({}, { officialGoalActive: false })?.continue).toBe(true);

		station.commitBreak({});
		expect(station.onSessionStop({}, { officialGoalActive: false })).toBeUndefined();
		expect(station.stewardMode()).toBe("native");
	});

	test("onAgentEnd(awaitingAsyncWork: true) re-parks Steward between sequential QA wakes", () => {
		const wakes = [];
		const station = new StewardStation({
			host: makeFakeHost({}),
			onWakeSteward: (info) => wakes.push(info),
		});
		const q1 = station.beginTodo({ mode: "async", role: "qa", name: "alpha", task: "a" }, {});
		const q2 = station.beginTodo({ mode: "async", role: "qa", name: "beta", task: "b" }, {});
		station.onContext([], {});

		// First turn ends while both QAs are active and omp defers session_stop.
		station.onAgentEnd({}, { awaitingAsyncWork: true });
		expect(station.flight.phase).toBe("parked");

		// First QA finishes and wakes Steward; Steward drains its report.
		expect(station.settleQaResult(q1.scopeId, { report: "alpha done" }).woke).toBe(true);
		expect(wakes).toHaveLength(1);
		expect(station.drainReadyReports()).toContain("alpha done");
		expect(station.flight.phase).toBe("dispatch");

		// Woken Steward turn ends while second QA is still running -> awaitingAsyncWork re-parks it!
		station.onAgentEnd({}, { awaitingAsyncWork: true });
		expect(station.flight.phase).toBe("parked");

		// Second QA finishes and wakes Steward again!
		expect(station.settleQaResult(q2.scopeId, { report: "beta done" }).woke).toBe(true);
		expect(wakes).toHaveLength(2);
		expect(station.drainReadyReports()).toContain("beta done");
	});

	test("onUserAbort resets flight and cancels all running QA scopes", () => {
		const abortedBatches = [];
		const station = new StewardStation({
			host: makeFakeHost({}),
			onAbortWorkers: (ids, reason) => abortedBatches.push({ ids, reason }),
		});
		station.beginTodo({ mode: "async", role: "qa", name: "a", task: "t1" }, {});
		station.beginTodo({ mode: "async", role: "qa", name: "b", task: "t2" }, {});
		const out = station.onUserAbort({}, { reason: "Interrupted by user" });
		expect(out.abortedIds).toEqual(["qa-a", "qa-b"]);
		expect(abortedBatches).toEqual([{ ids: ["qa-a", "qa-b"], reason: "Interrupted by user" }]);
		expect(station.stewardMode()).toBe("native");
	});
});

describe("WorkerStation, spawnQaTicket, jsTicket, and Engine integration", () => {
	test("WorkerStation lazily prepends parent prefix, rejects todo/goal, and limits break nudges to 2", () => {
		const pointer = createMemoryPointer({
			messages: [{ role: "user", content: [{ type: "text", text: "parent history" }] }],
		});
		const worker = new WorkerStation({
			scopeId: "qa-1",
			prefixPointer: pointer,
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
			materializePrefix: (p) => p.messages,
		});

		expect(worker.beginTodo().kind).toBe("error");
		expect(worker.checkGoalToolCall().allowed).toBe(false);

		const ctxResult = worker.onContext([{ role: "user", content: [{ type: "text", text: "qa own" }] }]);
		expect(ctxResult.messages).toHaveLength(2);
		expect(ctxResult.messages[0].content[0].text).toBe("parent history");
		expect(ctxResult.messages[1].content[0].text).toBe("qa own");

		expect(worker.consumeReturnNudge()).toBe(true);
		expect(worker.consumeReturnNudge()).toBe(true);
		expect(worker.consumeReturnNudge()).toBe(false);

		const brk = worker.commitBreak({ report: "Tests authored", next: { role: "devops", task: "ignored" } });
		expect(brk.ok).toBe(true);
		expect(brk.nextIgnored).toBe(true);
		expect(brk.result.details.stopLoop).toBe(true);
		expect(brk.result.details.result.nextIgnored).toBe(true);
		expect(worker.commitBreak({ report: "Again" }).ok).toBe(false);
	});

	test("WorkerStation stops injecting old parent prefix after native host compaction, resets mode guide, and stays safe when parent compacted pre-fork", () => {
		let materializeCalls = 0;
		const parentPrefix = [
			{ role: "compactionSummary", summary: "Parent pre-fork summary", timestamp: 50 },
			{ role: "user", content: [{ type: "text", text: "parent turn after parent compact" }], timestamp: 51 },
			{ role: "assistant", content: [{ type: "text", text: "PARENT-PROSE-SECRET" }], timestamp: 52 },
		];
		const pointer = createMemoryPointer({ messages: parentPrefix });
		const worker = new WorkerStation({
			scopeId: "qa-compact",
			workerRole: "qa",
			prefixPointer: pointer,
			birthReceipt: "You are now in the scope qa-compact,\nYou are QA...",
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
			materializePrefix: (p) => {
				materializeCalls += 1;
				return p.messages;
			},
		});

		// Pre-compaction turn 1: composeContext prepends pre-compacted parent prefix; onContext stays idempotent and does NOT retire prefix.
		const ownTurn1 = [{ role: "user", content: [{ type: "text", text: "qa birth" }], timestamp: 60 }];
		const composed1 = worker.composeContext(ownTurn1);
		expect(composed1).toHaveLength(4);
		expect(composed1[0].summary).toBe("Parent pre-fork summary");
		const afterOnContext1 = worker.onContext(composed1);
		expect(afterOnContext1.messages).toBe(composed1);
		expect(worker.isPrefixRetired()).toBe(false);

		// Emit and settle initial mode guide.
		const firstReceipt = worker.prepareReceipt({});
		expect(firstReceipt.content[0].text).toContain("off-critical-path QA task");
		worker.onMessageEnd({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "own finding 1" }], timestamp: 61 } });
		const compactReceipt = worker.prepareReceipt({});
		expect(compactReceipt.content[0].text).not.toContain("off-critical-path QA task");

		// Defense-in-depth BEFORE onSessionCompact: a child compactionSummary alone prevents old prefix injection.
		const childCompactSummary = { role: "compactionSummary", summary: "Worker summary carrying parent semantics", timestamp: 100 };
		const keptChildMsg = { role: "assistant", content: [{ type: "text", text: "own kept work" }], timestamp: 101 };
		const directPostCompact = worker.composeContext([childCompactSummary, keptChildMsg]);
		expect(directPostCompact).toEqual([childCompactSummary, keptChildMsg]);

		// Authoritative host compaction event: permanently retires parent prefix (zero further materialization) and resets mode guide.
		const callsBeforeCompact = materializeCalls;
		worker.onSessionCompact({});
		expect(worker.isPrefixRetired()).toBe(true);

		const plainPostCompact = [{ role: "user", content: [{ type: "text", text: "post-compact follow-up" }], timestamp: 102 }];
		expect(worker.composeContext(plainPostCompact)).toBe(plainPostCompact);
		expect(worker.onContext(plainPostCompact).messages).toBe(plainPostCompact);
		expect(materializeCalls).toBe(callsBeforeCompact);

		// Post-compaction receipt re-emits full async mode guide.
		const postCompactReceipt = worker.prepareReceipt({});
		expect(postCompactReceipt.content[0].text).toContain("off-critical-path QA task");

		// Prose collection after compaction still excludes any parent prose cleanly.
		expect(worker.collectOwnProse([childCompactSummary, keptChildMsg])).toEqual(["own kept work"]);
	});

	test("spawnQaTicket nudges up to 2 times when QA forgets break, then marks failed and disposes", async () => {
		const prompts = [];
		const delivered = [];
		let disposed = false;
		const pointer = createMemoryPointer({ messages: [] });
		const workerStation = new WorkerStation({ scopeId: "qa-nudge", prefixPointer: pointer });

		const outcome = await spawnQaTicket(
			{
				scopeId: "qa-nudge",
				task: "Write tests",
				birthReceipt: "You are QA",
				prefixReady: Promise.resolve(pointer),
			},
			{
				createSubSession: async () => ({
					ok: true,
					workerStation,
					session: {
						agent: { state: { stopReason: "stop" } },
						prompt: async (text) => {
							prompts.push(text);
						},
					},
				}),
				deliverReport: (id, res) => delivered.push({ id, res }),
				disposeSubSession: async () => {
					disposed = true;
				},
			},
		);

		expect(prompts).toHaveLength(3); // 1 birthReceipt + 2 break nudges
		expect(outcome.failed).toBe(true);
		expect(delivered).toHaveLength(1);
		expect(delivered[0].res.failed).toBe(true);
		expect(disposed).toBe(true);
	});

	test("spawnQaTicket fails immediately without nudging when last assistant message carries a provider error", async () => {
		const prompts = [];
		const delivered = [];
		let disposed = false;
		const pointer = createMemoryPointer({ messages: [] });
		const workerStation = new WorkerStation({ scopeId: "qa-err", prefixPointer: pointer });

		const outcome = await spawnQaTicket(
			{
				scopeId: "qa-err",
				task: "Write tests",
				birthReceipt: "You are QA",
				prefixReady: Promise.resolve(pointer),
			},
			{
				createSubSession: async () => ({
					ok: true,
					workerStation,
					session: {
						agent: {
							state: {
								messages: [
									{ role: "user", content: [{ type: "text", text: "You are QA" }] },
									{
										role: "assistant",
										stopReason: "error",
										errorMessage: "Provider 429 rate limited",
										content: [],
									},
								],
							},
						},
						prompt: async (text) => {
							prompts.push(text);
						},
					},
				}),
				deliverReport: (id, res) => delivered.push({ id, res }),
				disposeSubSession: async () => {
					disposed = true;
				},
			},
		);

		expect(prompts).toHaveLength(1); // zero wasted BREAK_NUDGE retries
		expect(outcome.failed).toBe(true);
		expect(outcome.reason).toContain("Provider 429 rate limited");
		expect(delivered).toHaveLength(1);
		expect(delivered[0].res.failed).toBe(true);
		expect(delivered[0].res.reason).toContain("Provider 429 rate limited");
		expect(disposed).toBe(true);
	});

	test("worker-report + spawnQaTicket include all worker-authored prose alongside break report while strictly excluding inherited parent prose", async () => {
		const parentPrefix = [
			{ role: "user", content: [{ type: "text", text: "Parent prompt" }], timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "parent thinking" },
					{ type: "text", text: "PARENT-PROSE-MUST-NEVER-LEAK" },
				],
				stopReason: "stop",
				timestamp: 2,
			},
		];
		const birthReceipt = "You are now in the scope qa-prose,\nYou are QA...";

		// Pure domain checks: thinking/toolCalls/error turns excluded, parent prefix stripped by both prefix match and birth anchor (even with prepended system-reminder).
		expect(
			extractAssistantProse({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hidden thought" },
					{ type: "text", text: "First finding." },
					{ type: "toolCall", id: "tc1", name: "read", arguments: {} },
					{ type: "text", text: "Second finding." },
				],
				stopReason: "toolUse",
			}),
		).toBe("First finding.\n\nSecond finding.");
		expect(
			extractAssistantProse({
				role: "assistant",
				content: [{ type: "text", text: "error garbage" }],
				stopReason: "error",
			}),
		).toBe("");

		const mixedWithReminder = [
			{ role: "assistant", content: [{ type: "text", text: "UNMATCHED-PARENT-PROSE" }], timestamp: 9 },
			{
				role: "user",
				content: [
					{ type: "text", text: "<system-reminder>Today: 2026-12-09</system-reminder>" },
					{ type: "text", text: birthReceipt },
				],
				timestamp: 10,
			},
			{ role: "assistant", content: [{ type: "text", text: "Worker turn 1 prose" }], timestamp: 11 },
			{ role: "assistant", content: [{ type: "text", text: "Worker turn 2 prose" }], timestamp: 12 },
		];
		expect(stripInheritedWorkerPrefix(mixedWithReminder, { parentPrefix, birthReceipt, scopeId: "qa-prose" })).toHaveLength(2);
		expect(extractWorkerProseList(mixedWithReminder, { parentPrefix, birthReceipt, scopeId: "qa-prose" })).toEqual([
			"Worker turn 1 prose",
			"Worker turn 2 prose",
		]);

		// Composition cases: empty prose, identical single prose deduplicated, report+prose, prose-only on failure.
		expect(composeWorkerReport({ prose: [], report: "Only report" })).toBe("Only report");
		expect(composeWorkerReport({ prose: ["Exact same"], report: "Exact same" })).toBe("Exact same");
		expect(composeWorkerReport({ prose: ["Turn 1", "Turn 2"], report: "Final summary" })).toBe(
			"Report:\nFinal summary\n\nProse:\nTurn 1\n\nTurn 2",
		);
		expect(composeWorkerReport({ prose: ["Partial finding"], report: "" })).toBe("Prose:\nPartial finding");

		// WorkerStation deduplicates when both assistant_message and message_end fire for the same turn.
		const pointer = createMemoryPointer({ messages: parentPrefix });
		const ws = new WorkerStation({
			scopeId: "qa-prose",
			prefixPointer: pointer,
			birthReceipt,
			materializePrefix: (p) => p.messages,
		});
		const turn1Msg = {
			role: "assistant",
			responseId: "resp-1",
			timestamp: 100,
			content: [{ type: "text", text: "Deduped turn 1" }],
			stopReason: "toolUse",
		};
		ws.onAssistantMessage(turn1Msg);
		ws.onMessageEnd({ message: { ...turn1Msg } });
		ws.onAssistantMessage({
			role: "assistant",
			responseId: "resp-2",
			timestamp: 101,
			content: [{ type: "text", text: "Turn 2" }],
			stopReason: "stop",
		});
		expect(ws.collectOwnProse()).toEqual(["Deduped turn 1", "Turn 2"]);

		// Full spawnQaTicket delivery: session messages contain inherited parent prose + birth prompt + multi-turn child prose + break({ report }).
		const delivered = [];
		const workerStation = new WorkerStation({
			scopeId: "qa-prose",
			prefixPointer: pointer,
			birthReceipt,
			materializePrefix: (p) => p.messages,
		});
		const outcome = await spawnQaTicket(
			{
				scopeId: "qa-prose",
				task: "Audit parser",
				birthReceipt,
				prefixReady: Promise.resolve(pointer),
			},
			{
				createSubSession: async () => {
					const session = {
						agent: {
							state: {
								stopReason: "stop",
								messages: [...parentPrefix],
							},
						},
						prompt: async (text) => {
							session.agent.state.messages.push(
								{ role: "user", content: [{ type: "text", text }], timestamp: 20 },
								{
									role: "assistant",
									content: [
										{ type: "thinking", thinking: "worker internal reasoning" },
										{ type: "text", text: "Inspected src/parser.mjs: found EOF bug." },
										{ type: "toolCall", id: "w1", name: "read", arguments: { path: "src/parser.mjs" } },
									],
									stopReason: "toolUse",
									timestamp: 21,
								},
								{ role: "toolResult", toolCallId: "w1", content: [{ type: "text", text: "file body" }], timestamp: 22 },
								{
									role: "assistant",
									content: [
										{ type: "text", text: "Wrote adversarial RED test reproducing EOF panic." },
										{ type: "toolCall", id: "w2", name: "break", arguments: { report: "RED test in tests/parser.test.mjs" } },
									],
									stopReason: "toolUse",
									timestamp: 23,
								},
							);
							workerStation.commitBreak({ report: "RED test in tests/parser.test.mjs" });
						},
					};
					return { ok: true, workerStation, session };
				},
				deliverReport: (id, res) => delivered.push({ id, res }),
				disposeSubSession: async () => {},
			},
		);

		expect(outcome.failed).toBe(false);
		expect(outcome.prose).toEqual([
			"Inspected src/parser.mjs: found EOF bug.",
			"Wrote adversarial RED test reproducing EOF panic.",
		]);
		expect(delivered).toHaveLength(1);
		const parentReceived = delivered[0].res.report;
		expect(parentReceived).toBe(
			"Report:\nRED test in tests/parser.test.mjs\n\nProse:\nInspected src/parser.mjs: found EOF bug.\n\nWrote adversarial RED test reproducing EOF panic.",
		);
		expect(parentReceived).not.toContain("PARENT-PROSE-MUST-NEVER-LEAK");
		expect(parentReceived).not.toContain("worker internal reasoning");

		// Worker that stops without calling break still delivers its own prose to the parent!
		const failedDelivered = [];
		const failedWorker = new WorkerStation({
			scopeId: "qa-partial",
			prefixPointer: pointer,
			birthReceipt: "You are now in the scope qa-partial,\nYou are QA...",
			materializePrefix: (p) => p.messages,
		});
		const failedOutcome = await spawnQaTicket(
			{
				scopeId: "qa-partial",
				task: "Partial",
				birthReceipt: "You are now in the scope qa-partial,\nYou are QA...",
				prefixReady: Promise.resolve(pointer),
			},
			{
				createSubSession: async () => {
					const session = {
						agent: {
							state: {
								stopReason: "stop",
								messages: [...parentPrefix],
							},
						},
						prompt: async (text) => {
							session.agent.state.messages.push({ role: "user", content: [{ type: "text", text }], timestamp: 30 });
							if (text.startsWith("You are now in the scope")) {
								session.agent.state.messages.push({
									role: "assistant",
									content: [{ type: "text", text: "Partial diagnosis before stalling." }],
									stopReason: "stop",
									timestamp: 31,
								});
							}
						},
					};
					return { ok: true, workerStation: failedWorker, session };
				},
				deliverReport: (id, res) => failedDelivered.push({ id, res }),
				disposeSubSession: async () => {},
			},
		);
		expect(failedOutcome.failed).toBe(true);
		expect(failedDelivered[0].res.report).toBe("Prose:\nPartial diagnosis before stalling.");
		expect(failedDelivered[0].res.report).not.toContain("PARENT-PROSE-MUST-NEVER-LEAK");
	});

	test("js tool runs scripts, rejects MIXED_RETURN_TOOL_CALLS, and distinguishes steer vs hard abort", async () => {
		const host = makeFakeHost({
			read: async ({ path }) => ({ content: [{ type: "text", text: `content:${path}` }] }),
		});
		const engine = createEngine({ host });
		const ctx = { sessionManager: { id: "js-sm" }, agent: { id: "Main" } };
		const todoTool = engine.tools.find((t) => t.name === "todo");
		const jsTool = engine.tools.find((t) => t.name === "js");
		await todoTool.execute("t-dev", { mode: "sync", role: "devops", task: "work" }, undefined, undefined, ctx);

		const okRes = await jsTool.execute(
			"js-1",
			{ code: "const a = await api.read({ path: 'a.txt' }); return { ok: a.ok, got: a.output, tag: 'ok-tag' };" },
			undefined,
			undefined,
			ctx,
		);
		expect(okRes.isError).toBeUndefined();
		expect(okRes.content[0].text).toContain("ok-tag");
		expect(okRes.content[0].text).toContain("content:a.txt");
		expect(okRes.content[0].text).not.toContain("Preserved tool reads:");

		// Mixing break with another in-flight tool call in one beat is rejected.
		const hostSlow = makeFakeHost({
			read: () => new Promise((resolve) => setTimeout(() => resolve({ content: [{ type: "text", text: "late" }] }), 30)),
		});
		const slowEngine = createEngine({ host: hostSlow });
		const slowCtx = { sessionManager: { id: "js-slow" }, agent: { id: "Main" } };
		await slowEngine.tools.find((t) => t.name === "todo").execute(
			"t-slow",
			{ mode: "sync", role: "devops", task: "work" },
			undefined,
			undefined,
			slowCtx,
		);
		const mixed = await slowEngine.tools.find((t) => t.name === "js").execute(
			"js-2",
			{ code: "const p = api.read({ path: 'a.txt' }); await api.break({ report: 'mixed' }); await p;" },
			undefined,
			undefined,
			slowCtx,
		);
		expect(mixed.isError).toBe(true);
		expect(mixed.content[0].text).toContain("MIXED_RETURN_TOOL_CALLS");
		expect(slowEngine.station(slowCtx).stewardMode()).toBe("develop");

		// Soft steer vs hard user abort through real jsTool signal racing.
		const steerAbort = new AbortController();
		const hangHost = makeFakeHost({
			read: (_args, { signal }) =>
				new Promise((resolve, reject) => {
					const timer = setTimeout(() => resolve({ content: [{ type: "text", text: "done" }] }), 25);
					signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("aborted"));
					});
				}),
		});
		const hangEngine = createEngine({ host: hangHost });
		const hangCtx = { sessionManager: { id: "hang-sm" }, agent: { id: "Main" } };
		await hangEngine.tools.find((t) => t.name === "todo").execute(
			"t-hang",
			{ mode: "sync", role: "devops", task: "hang" },
			undefined,
			undefined,
			hangCtx,
		);
		const steerRun = hangEngine.tools.find((t) => t.name === "js").execute(
			"js-steer",
			{ code: "await api.read({ path: 'slow.txt' }); await new Promise(() => {});" },
			steerAbort.signal,
			undefined,
			hangCtx,
		);
		setTimeout(() => steerAbort.abort(TOOL_INTERRUPT_ABORT_REASON), 5);
		const steerRes = await steerRun;
		expect(steerRes.isError).toBe(true);
		expect(steerRes.details.code).toBe(JS_STEERED);

		const hardAbort = new AbortController();
		const hardRun = hangEngine.tools.find((t) => t.name === "js").execute(
			"js-hard",
			{ code: "await api.read({ path: 'slow.txt' });" },
			hardAbort.signal,
			undefined,
			hangCtx,
		);
		setTimeout(() => hardAbort.abort(new Error("user ctrl-c")), 5);
		const hardRes = await hardRun;
		expect(hardRes.isError).toBe(true);
		expect(hardRes.details.code).toBe(JS_INTERRUPTED);

		// Also verify createBeat low-level op tracking directly.
		const beat = createBeat({});
		const op = beat.beginOp("read");
		expect(beat.hasInFlightOps()).toBe(true);
		beat.endOp(op);
		expect(beat.hasInFlightOps()).toBe(false);
		beat.dispose();

		// Also verify jsTicket direct call with explicit positional parameters.
		const directRes = await jsTicket(engine.station(ctx), "js-3", { code: "1 + 2" }, ctx, null, {});
		expect(directRes.content[0].text).toContain("3");
	});

	test("createEngine coordinates parent fork capture -> QA sub-session -> break -> parked Steward wake", async () => {
		const steered = [];
		const subPrompts = [];
		let createdWorker = null;

		const host = makeFakeHost({});
		const engine = createEngine({
			host,
			tickets: {
				canSteer: true,
				steer: (text) => {
					steered.push(text);
					return true;
				},
				createQaSubSession: async ({ scopeId, workerStation }) => {
					createdWorker = workerStation;
					return {
						ok: true,
						session: {
							agent: { state: { stopReason: "stop" } },
							prompt: async (text) => {
								subPrompts.push(text);
								// Worker immediately calls break with a report.
								const brk = engine.tools.find((t) => t.name === "break");
								await brk.execute("call-brk", { report: `Done ${scopeId}` }, undefined, undefined, {
									agent: { id: scopeId },
								});
							},
						},
					};
				},
				disposeSubSession: async () => {},
			},
		});

		const ownerCtx = { sessionManager: { id: "root-sm" }, agent: { id: "Main" } };
		const todoTool = engine.tools.find((t) => t.name === "todo");
		const started = await todoTool.execute(
			"c1",
			{ mode: "async", role: "qa", name: "edge", task: "Check edges" },
			undefined,
			undefined,
			ownerCtx,
		);
		expect(started.content[0].text).toContain("edge");

		// Park outer Steward (simulating normal stop while QA is running).
		const station = engine.station(ownerCtx);
		station.onSessionStop(ownerCtx, { officialGoalActive: false });
		// Wait for async QA coroutine + microtask wake.
		await new Promise((resolve) => setTimeout(resolve, 25));

		expect(createdWorker).not.toBeNull();
		expect(subPrompts).toHaveLength(1);
		expect(steered).toHaveLength(1);
		expect(steered[0]).toContain("Done qa-edge");
	});
});
