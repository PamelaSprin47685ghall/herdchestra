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

	test("dispatches parallel async subscopes, captures fork pointers, and drains ready reports before opening new todo", () => {
		const launched = [];
		const captured = [];
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
			onLaunchQa: (spec) => launched.push(spec),
			onPrefixCaptured: (items) => captured.push(...items),
		});

		const qaRes = station.beginTodo({ role: "qa", task: "Check invariants" }, {});
		expect(qaRes.kind).toBe("async");
		expect(qaRes.scopeId).toBe("qa-1");
		expect(launched).toHaveLength(1);
		expect(station.hasPendingPrefixCaptures()).toBe(true);

		// Dispatch parallel devops subscope in the same turn (no sync mode).
		const devRes = station.beginTodo({ role: "devops", task: "Implement feature" }, {});
		expect(devRes.kind).toBe("async");
		expect(devRes.scopeId).toBe("devops-2");
		expect(station.stewardMode()).toBe("dispatch");
		expect(launched).toHaveLength(2);

		// Parent context hook captures the fork pointer for both pending subscopes.
		station.onContext([{ role: "user", content: "base" }], {});
		expect(station.hasPendingPrefixCaptures()).toBe(false);
		expect(captured.map((c) => c.scopeId)).toEqual(["qa-1", "devops-2"]);

		// QA settles into readyQueue -> next todo call drains ready reports first.
		const settled = station.settleQaResult("qa-1", { report: "All assertions green", failed: false });
		expect(settled.ok).toBe(true);
		expect(settled.woke).toBe(false);

		const drained = station.beginTodo({ role: "steward", task: "Follow up" }, {}, { callId: "t-drain" });
		expect(drained.kind).toBe("drain");
		expect(drained.result.content[0].text).toContain("All assertions green");
		expect(station.stewardMode()).toBe("dispatch");
	});

	test("break requires a valid relax list, fails atomically on invalid input, and applies relax without leaving outer dispatch", () => {
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
		});

		const qa = station.beginTodo({ role: "qa", name: "audit", task: "Check invariants" }, {});
		expect(qa.kind).toBe("async");
		expect(station.stewardMode()).toBe("dispatch");

		// Missing or malformed `relax` fails cleanly without mutating state.
		for (const badArgs of [
			{},
			{ relax: "" },
			{ relax: "not a numbered list with no delimiter" },
			{ relax: "1. \n2. " },
		]) {
			const bad = station.commitBreak(badArgs);
			expect(bad.ok).toBe(false);
			expect(bad.result.isError).toBe(true);
			expect(bad.result.details.code).toBe("INVALID_RELAX_LIST");
			expect(station.stewardMode()).toBe("dispatch");
		}

		// Valid break in outer Steward applies relax and leaves mode unchanged.
		const relaxed = station.commitBreak({ relax: "1. read, NONE" });
		expect(relaxed.ok).toBe(true);
		expect(relaxed.exitedScope).toBe(false);
		expect(station.stewardMode()).toBe("dispatch");
		expect(relaxed.result.details.result).toMatchObject({
			visibleCalls: 0,
			droppedEntries: 1,
		});
	});

	test("captures pending prefixes on same-turn todo + goal(complete) park to prevent deadlock", () => {
		const captured = [];
		const wakes = [];
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}) }),
			onPrefixCaptured: (items) => captured.push(...items),
			onWakeSteward: (info) => wakes.push(info),
		});

		station.onOfficialGoalUpdated({ id: "g2", status: "active" }, { enabled: true });
		station.beginTodo({ role: "qa", task: "Audit" }, {});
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

	test("onSessionStop parks on running subscope, drains ready reports, nudges on active Goal, and exits when idle", () => {
		const station = new StewardStation({ host: makeFakeHost({}) });
		const s1 = station.beginTodo({ role: "steward", task: "Investigate" }, {});
		// Running subscope -> parks cleanly (returns undefined, flight enters parked).
		expect(station.onSessionStop({}, { officialGoalActive: false })).toBeUndefined();
		expect(station.flight.phase).toBe("parked");

		// Settling while not woken -> readyCount > 0 -> onSessionStop drains with continueFeedback.
		station.resumeDispatchFromWake();
		station.settleQaResult(s1.scopeId, { report: "Recon complete", failed: false });
		const drained = station.onSessionStop({}, { officialGoalActive: false });
		expect(drained?.continue).toBe(true);
		expect(drained?.additionalContext).toContain("Recon complete");

		// Idle with active Goal -> nudges; idle without Goal -> stops and returns to native.
		expect(station.onSessionStop({}, { officialGoalActive: true })?.continue).toBe(true);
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

		const workerTodo = worker.beginTodo();
		expect(workerTodo.kind).toBe("restricted");
		expect(workerTodo.result.isError).toBeUndefined();
		expect(workerTodo.result.content[0].text).toContain("Role reminder");
		expect(workerTodo.result.content[0].text).toContain("Only the outer Steward may dispatch");
		expect(workerTodo.result.content[0].text).toContain("next time");
		expect(worker.checkGoalToolCall().allowed).toBe(true);

		const ctxResult = worker.onContext([{ role: "user", content: [{ type: "text", text: "qa own" }] }]);
		expect(ctxResult.messages).toHaveLength(2);
		expect(ctxResult.messages[0].content[0].text).toBe("parent history");
		expect(ctxResult.messages[1].content[0].text).toBe("qa own");

		expect(worker.consumeReturnNudge()).toBe(true);
		expect(worker.consumeReturnNudge()).toBe(true);
		expect(worker.consumeReturnNudge()).toBe(false);

		const brk = worker.commitBreak({ relax: "1. read, FULL" });
		expect(brk.ok).toBe(true);
		expect(brk.result.details.stopLoop).toBe(true);
		expect(brk.result.details.result.delivered).toBe(true);
		expect(worker.commitBreak({ relax: "1. read, FULL" }).ok).toBe(false);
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

		// Emit compact DRY receipt pointing to system prompt §Mode: QA.
		const firstReceipt = worker.prepareReceipt({});
		expect(firstReceipt.content[0].text).toContain("§Mode: QA");
		expect(firstReceipt.content[0].text).toContain("强制以简体中文思考");
		worker.onMessageEnd({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "own finding 1" }], timestamp: 61 } });
		// Unchanged signature returns cached previous receipt reference.
		expect(worker.prepareReceipt({}, firstReceipt)).toBe(firstReceipt);

		// Defense-in-depth BEFORE onSessionCompact: a child compactionSummary alone prevents old prefix injection.
		const childCompactSummary = { role: "compactionSummary", summary: "Worker summary carrying parent semantics", timestamp: 100 };
		const keptChildMsg = { role: "assistant", content: [{ type: "text", text: "own kept work" }], timestamp: 101 };
		const directPostCompact = worker.composeContext([childCompactSummary, keptChildMsg]);
		expect(directPostCompact).toEqual([childCompactSummary, keptChildMsg]);

		// Authoritative host compaction event: permanently retires parent prefix (zero further materialization).
		const callsBeforeCompact = materializeCalls;
		worker.onSessionCompact({});
		expect(worker.isPrefixRetired()).toBe(true);

		const plainPostCompact = [{ role: "user", content: [{ type: "text", text: "post-compact follow-up" }], timestamp: 102 }];
		expect(worker.composeContext(plainPostCompact)).toBe(plainPostCompact);
		expect(worker.onContext(plainPostCompact).messages).toBe(plainPostCompact);
		expect(materializeCalls).toBe(callsBeforeCompact);

		// Post-compaction receipt still emits the crisp pointer to §Mode: QA.
		const postCompactReceipt = worker.prepareReceipt({});
		expect(postCompactReceipt.content[0].text).toContain("§Mode: QA");

		// Prose collection after compaction still excludes any parent prose cleanly.
		expect(worker.collectOwnProse([childCompactSummary, keptChildMsg])).toEqual(["own kept work"]);
	});

	test("StewardStation compaction retirement keeps stale transplants out of later fork pointers while handoff switch still clears both state families", () => {
		const makeRestoredState = () => ({
			relax: { "fork-read": "NONE" },
			transplants: [
				{
					anchorKind: "toolResult",
					anchorToolCallId: "todo-fork-compact",
					anchorText: "FORK_COMPACT_DRAIN_WAKE",
					exitPromptText: "FORK_COMPACT_DRAIN_WAKE",
					scopes: [
						{
							scopeId: "qa-fork-compact",
							role: "qa",
							messages: [
								{
									role: "assistant",
									content: [{ type: "text", text: "STALE_FORK_TRANSPLANT_TEXT" }],
									stopReason: "stop",
									timestamp: 301,
								},
							],
						},
					],
				},
			],
		});
		const captured = [];
		const station = new StewardStation({
			host: makeFakeHost(
				{ read: () => ({}) },
				{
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
				},
			),
			env: {},
			restoredState: makeRestoredState(),
			onPrefixCaptured: (items) => captured.push(...items),
		});

		expect(station.transplantsSnapshot()).toHaveLength(1);
		station.onSessionCompact({});
		const started = station.beginTodo(
			{ role: "steward", name: "next-wave", task: "follow up" },
			{},
			{ callId: "todo-next-wave" },
		);
		expect(started.kind).toBe("async");
		station.onContext(
			[{ role: "user", content: [{ type: "text", text: "post-compact parent" }], timestamp: 302 }],
			{},
		);
		expect(captured).toHaveLength(1);
		expect(captured[0].pointer.transplants).toEqual([]);
		expect(JSON.stringify(captured[0].pointer)).not.toContain("STALE_FORK_TRANSPLANT_TEXT");
		expect(captured[0].pointer.relaxRules).toEqual({ "fork-read": "NONE" });

		const handoffStation = new StewardStation({
			host: makeFakeHost({ read: () => ({}) }),
			env: {},
			restoredState: makeRestoredState(),
		});
		handoffStation.onSessionSwitch({ reason: "handoff" }, {});
		expect(handoffStation.transplants).toEqual([]);
		expect(handoffStation.relaxRulesSnapshot()).toEqual({});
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

		// Full spawnQaTicket delivery: session messages contain inherited parent prose + birth prompt + multi-turn child prose + break({ relax }).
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
										{ type: "toolCall", id: "w2", name: "break", arguments: { relax: "1. read, FULL" } },
									],
									stopReason: "toolUse",
									timestamp: 23,
								},
							);
							workerStation.commitBreak({ relax: "1. read, FULL" });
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
			"Prose:\nInspected src/parser.mjs: found EOF bug.\n\nWrote adversarial RED test reproducing EOF panic.",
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

		// Mixing break with another in-flight tool call in one beat is rejected (and worker stays undelivered).
		const hostSlow = makeFakeHost({
			read: () => new Promise((resolve) => setTimeout(() => resolve({ content: [{ type: "text", text: "late" }] }), 30)),
		});
		const slowEngine = createEngine({ host: hostSlow });
		const slowWorker = new WorkerStation({ scopeId: "devops-slow", workerRole: "devops", host: hostSlow });
		slowEngine.registerWorker("devops-slow", slowWorker);
		const slowCtx = { sessionManager: { id: "js-slow" }, agent: { id: "devops-slow" } };
		const mixed = await slowEngine.tools.find((t) => t.name === "js").execute(
			"js-2",
			{ code: "const p = api.read({ path: 'a.txt' }); await api.break({ relax: '1. read, FULL' }); await p;" },
			undefined,
			undefined,
			slowCtx,
		);
		expect(mixed.isError).toBe(true);
		expect(mixed.content[0].text).toContain("MIXED_RETURN_TOOL_CALLS");
		expect(slowWorker.hasDelivered()).toBe(false);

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
					const session = {
						agent: { state: { stopReason: "stop", messages: [] } },
						prompt: async (text) => {
							subPrompts.push(text);
							// Worker states its report in prose and immediately calls break.
							session.agent.state.messages.push({
								role: "assistant",
								content: [{ type: "text", text: `Done ${scopeId}` }],
								stopReason: "stop",
							});
							const brk = engine.tools.find((t) => t.name === "break");
							await brk.execute("call-brk", { relax: "1. read, FULL" }, undefined, undefined, {
								agent: { id: scopeId },
							});
						},
					};
					return { ok: true, session };
				},
				disposeSubSession: async () => {},
			},
		});

		const ownerCtx = { sessionManager: { id: "root-sm" }, agent: { id: "Main" } };
		const todoTool = engine.tools.find((t) => t.name === "todo");
		const started = await todoTool.execute(
			"c1",
			{ role: "qa", name: "edge", task: "Check edges" },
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
		expect(steered[0]).toContain("qa-edge");
		expect(steered[0]).toContain("exited that subscope");

		// Outbound onContext lazily splices the worker's working record right before the wake user prompt.
		const wakeMsg = { role: "user", content: [{ type: "text", text: steered[0] }], timestamp: 200 };
		const outbound = station.onContext([wakeMsg], ownerCtx).messages;
		expect(outbound.at(-1)).toBe(wakeMsg);
		expect(outbound.some((m) => m.role === "assistant" && m.content?.[0]?.text === "Done qa-edge")).toBe(true);
	});
});
