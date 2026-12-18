import { describe, expect, test } from "bun:test";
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

	test("dispatches parallel async subscopes, captures fork pointers, and dispatches next task without draining ready reports", () => {
		const launched = [];
		const captured = [];
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
			onLaunchQa: (spec) => launched.push(spec),
			onPrefixCaptured: (items) => captured.push(...items),
		});

		const foreground = { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" };
		const qaRes = station.beginTask(
			{ context: "", sync: foreground, async: [{ agent: "qa", task: "Check invariants", solutionSpace: "" }] },
			{},
		);
		expect(qaRes.kind).toBe("mixed");
		expect(qaRes.scopeId).toBe("qa-1");
		expect(launched).toHaveLength(1);
		expect(station.hasPendingPrefixCaptures()).toBe(true);
		expect(station.stewardMode()).toBe("sync");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);

		// Dispatch parallel devops subscope after the foreground sync role yields.
		const devRes = station.beginTask(
			{ context: "", sync: foreground, async: [{ agent: "devops", task: "Implement feature", solutionSpace: "" }] },
			{},
		);
		expect(devRes.kind).toBe("mixed");
		expect(devRes.scopeId).toBe("devops-2");
		expect(station.stewardMode()).toBe("sync");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		expect(station.stewardMode()).toBe("dispatch");
		expect(launched).toHaveLength(2);

		// Parent context hook captures the fork pointer for both pending subscopes.
		station.onContext([{ role: "user", content: "base" }], {});
		expect(station.hasPendingPrefixCaptures()).toBe(false);
		expect(captured.map((c) => c.scopeId)).toEqual(["qa-1", "devops-2"]);

		// QA settles into readyQueue -> the next valid task call still dispatches
		// normally and leaves the ready report for host wake delivery.
		const settled = station.settleQaResult("qa-1", { report: "All assertions green", failed: false });
		expect(settled.ok).toBe(true);
		expect(settled.woke).toBe(false);

		const next = station.beginTask(
			{ context: "", sync: foreground, async: [{ agent: "qa", name: "followup", task: "Follow up", solutionSpace: "" }] },
			{},
			{ callId: "t-next" },
		);
		expect(next.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		expect(next.result.content[0].text).not.toContain("All assertions green");
		expect(station.workSummary()).toEqual({ runningCount: 2, readyCount: 1 });
		expect(station.peekReadyReportText()).toContain("All assertions green");
		expect(station.drainReadyReports()).toContain("All assertions green");
		expect(station.workSummary()).toEqual({ runningCount: 2, readyCount: 0 });
		expect(station.stewardMode()).toBe("dispatch");
	});

	test("commitBreak outside sync is a local no-op; sync yield exits only the overlay in the same session", () => {
		const station = new StewardStation({
			host: makeFakeHost({ read: () => ({}), write: () => ({}) }),
		});

		const qa = station.beginTask(
			{
				context: "",
				sync: { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" },
				async: [{ agent: "qa", name: "audit", task: "Check invariants", solutionSpace: "" }],
			},
			{},
		);
		expect(qa.kind).toBe("mixed");
		expect(station.stewardMode()).toBe("sync");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		expect(station.stewardMode()).toBe("dispatch");

		// No sync role is open: yield/commitBreak reports exitedScope=false and mutates nothing.
		const before = JSON.stringify(station.serializeState());
		const noScope = station.commitBreak({ data: { done: true }, error: null });
		expect(noScope.ok).toBe(true);
		expect(noScope.exitedScope).toBe(false);
		expect(noScope.result.details.result).toEqual({ exitedScope: false, scope: "main" });
		expect(station.stewardMode()).toBe("dispatch");
		expect(JSON.stringify(station.serializeState())).toBe(before);

		// Sync yield exits only the overlay in the same session (non-terminal).
		const syncStation = new StewardStation({ host: makeFakeHost({ read: () => ({}), write: () => ({}) }) });
		const entered = syncStation.beginTask({ context: "", sync: { agent: "qa", name: "inline", task: "check", solutionSpace: "" } }, {});
		expect(entered.kind).toBe("sync");
		const exited = syncStation.commitYield({ data: { done: true }, error: null });
		expect(exited.ok).toBe(true);
		expect(exited.exitedScope).toBe(true);
		expect(exited.result.details).toMatchObject({
			status: "success",
			type: ["herd-sync"],
			result: { sameSession: true, exitedScope: true, role: "qa", scope: "main" },
		});
		expect(exited.result.details.complete).not.toBe(true);
		expect(syncStation.stewardMode()).toBe("dispatch");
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
		const started = station.beginTask(
			{
				context: "",
				sync: { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" },
				async: [{ agent: "qa", task: "Audit", solutionSpace: "" }],
			},
			{},
		);
		expect(started.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		expect(station.stewardMode()).toBe("dispatch");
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
		const s1 = station.beginTask(
			{
				context: "",
				sync: { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" },
				async: [{ agent: "scout", task: "Investigate", solutionSpace: "" }],
			},
			{},
		);
		expect(s1.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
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
		const foreground = { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" };
		const q1 = station.beginTask(
			{ context: "", sync: foreground, async: [{ agent: "qa", name: "alpha", task: "a", solutionSpace: "" }] },
			{},
		);
		expect(q1.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		const q2 = station.beginTask(
			{ context: "", sync: foreground, async: [{ agent: "qa", name: "beta", task: "b", solutionSpace: "" }] },
			{},
		);
		expect(q2.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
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
		const foreground = { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" };
		const a = station.beginTask(
			{ context: "", sync: foreground, async: [{ agent: "qa", name: "a", task: "t1", solutionSpace: "" }] },
			{},
		);
		expect(a.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		const b = station.beginTask(
			{ context: "", sync: foreground, async: [{ agent: "qa", name: "b", task: "t2", solutionSpace: "" }] },
			{},
		);
		expect(b.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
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

		// Only the root outer session may dispatch: a worker's task is refused
		// outright (in the sync and async fields alike) with no side effects.
		for (const args of [
			{ context: "ctx", async: [{ agent: "side", name: "child", task: "nested work", solutionSpace: "narrow" }] },
			{ context: "ctx", sync: { agent: "side", name: "child", task: "nested work", solutionSpace: "narrow" } },
			{ context: "ctx" },
			{ context: "ctx", async: [], sync: { agent: "devops", task: "nested work", solutionSpace: "narrow" } },
		]) {
			const refused = worker.beginTask(args);
			expect(refused.kind).toBe("error");
			expect(refused.result.isError).toBe(true);
		}
		expect(worker.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(worker.checkGoalToolCall().allowed).toBe(true);

		const ctxResult = worker.onContext([{ role: "user", content: [{ type: "text", text: "qa own" }] }]);
		expect(ctxResult.messages).toHaveLength(2);
		expect(ctxResult.messages[0].content[0].text).toBe("parent history");
		expect(ctxResult.messages[1].content[0].text).toBe("qa own");

		expect(worker.consumeReturnNudge()).toBe(true);
		expect(worker.consumeReturnNudge()).toBe(true);
		expect(worker.consumeReturnNudge()).toBe(false);

		const brk = worker.commitBreak({ data: { done: true }, error: null });
		expect(brk.ok).toBe(true);
		expect(brk.result.details.stopLoop).toBe(true);
		expect(brk.result.details.result.delivered).toBe(true);
		expect(worker.commitBreak({ data: { done: true }, error: null }).ok).toBe(false);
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

	test("StewardStation compaction retirement keeps stale transplants out of later fork pointers while handoff switch still clears them", () => {
		const makeRestoredState = () => ({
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
						capture: (_ctx, live, parkedIds, transplants) =>
							createMemoryPointer({
								messages: live ?? [],
								excludeToolCallIds: [...(parkedIds ?? [])],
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
		const started = station.beginTask(
			{
				context: "",
				sync: { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" },
				async: [{ agent: "scout", name: "next-wave", task: "follow up", solutionSpace: "" }],
			},
			{},
			{ callId: "todo-next-wave" },
		);
		expect(started.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		station.onContext(
			[{ role: "user", content: [{ type: "text", text: "post-compact parent" }], timestamp: 302 }],
			{},
		);
		expect(captured).toHaveLength(1);
		expect(captured[0].pointer.transplants).toEqual([]);
		expect(JSON.stringify(captured[0].pointer)).not.toContain("STALE_FORK_TRANSPLANT_TEXT");

		const handoffStation = new StewardStation({
			host: makeFakeHost({ read: () => ({}) }),
			env: {},
			restoredState: makeRestoredState(),
		});
		handoffStation.onSessionSwitch({ reason: "handoff" }, {});
		expect(handoffStation.transplants).toEqual([]);
		expect(Object.hasOwn(handoffStation.serializeState(), "relax")).toBe(false);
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

		// Full spawnQaTicket delivery: session messages contain inherited parent prose + birth prompt + multi-turn child prose + yield({ data }).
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
										{ type: "toolCall", id: "w2", name: "yield", arguments: { data: { note: "done" }, error: null } },
									],
									stopReason: "toolUse",
									timestamp: 23,
								},
							);
							workerStation.commitBreak({ data: { note: "done" }, error: null });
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

		// Worker that stops without calling yield still delivers its own prose to the parent!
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

	test("mixed sync+async workers inherit only the parent batch pair, never the foreground sync instruction", () => {
		const launched = [];
		let pendingForCapture = null;
		const station = new StewardStation({
			host: makeFakeHost({}, {
				prefix: {
					capture: (_ctx, live, parkedIds, transplants) =>
						createMemoryPointer({ messages: live ?? [], excludeToolCallIds: [...(parkedIds ?? [])], transplants: transplants ?? [] }),
					materialize: (pointer) => (pointer.kind === "memory" ? pointer.messages : []),
				},
			}),
			onLaunchQa: (spec) => launched.push(spec),
			onPrefixCaptured: (captures) => { pendingForCapture = captures[0].pointer; },
		});
		const parent = [
			{ role: "user", content: [{ type: "text", text: "PARENT_HISTORY" }], timestamp: 1 },
			{ role: "assistant", content: [{ type: "toolCall", id: "main-1", name: "read", arguments: { path: "src/a.mjs" }, thoughtSignature: "PARENT_SIGNATURE" }], stopReason: "toolUse", timestamp: 2 },
			{ role: "toolResult", toolCallId: "main-1", toolName: "read", content: [{ type: "text", text: "PARENT_RESULT" }], timestamp: 3 },
			{
				role: "assistant",
				stopReason: "toolUse",
				timestamp: 4,
				content: [{
					type: "toolCall",
					id: "mix-1",
					name: "task",
					arguments: {
						context: "SHARDCONTEXT_MARKER",
						sync: { agent: "devops", name: "front", task: "FRONTEND_MARKER", solutionSpace: "foreground only" },
						async: [{ agent: "qa", name: "back", task: "BACKGROUND_MARKER", solutionSpace: "background" }],
					},
				}],
			},
			{ role: "toolResult", toolCallId: "mix-1", toolName: "task", content: [{ type: "text", text: "RESULT_MARKER" }], timestamp: 5 },
		];
		const before = JSON.stringify(parent);
		const verdict = station.beginTask({
			context: "SHARDCONTEXT_MARKER",
			sync: { agent: "devops", name: "front", task: "FRONTEND_MARKER", solutionSpace: "foreground only" },
			async: [{ agent: "qa", name: "back", task: "BACKGROUND_MARKER", solutionSpace: "background" }],
		}, { messages: parent }, { callId: "mix-1" });
		expect(verdict.kind).toBe("mixed");
		expect(verdict.launchSpecs).toHaveLength(1);
		expect(launched).toEqual(verdict.launchSpecs);
		station.onContext(parent, {});
		expect(pendingForCapture).not.toBeNull();
		expect(verdict.launchSpec.birthReceipt).toContain("SHARDCONTEXT_MARKER");
		expect(verdict.launchSpec.birthReceipt).toContain("BACKGROUND_MARKER");
		const parentToChild = verdict.launchSpec.birthReceipt;
		expect(parentToChild).not.toContain("FRONTEND_MARKER");
		expect(parentToChild).not.toContain("Entered sync");
		expect(parentToChild).not.toContain("mixed");
		const worker = new WorkerStation({ scopeId: verdict.scopeId, workerRole: verdict.launchSpec.role, prefixPointer: pendingForCapture, birthReceipt: parentToChild, materializePrefix: (p) => p.messages });
		const childView = JSON.stringify(worker.composeContext([{ role: "user", content: [{ type: "text", text: "CHILD_OWN" }], timestamp: 9 }]));
		expect(childView).toContain("PARENT_HISTORY");
		expect(childView).toContain("CHILD_OWN");
		expect(childView).not.toContain("mix-1");
		expect(childView).not.toContain("FRONTEND_MARKER");
		expect(childView).not.toContain("SHARDCONTEXT_MARKER");
		expect(childView).not.toContain("BACKGROUND_MARKER");
		expect(childView).not.toContain("RESULT_MARKER");
		expect(childView).not.toContain("Entered sync");
		expect(JSON.stringify(parent)).toBe(before);
		const joined = verdict.result.content.map((c) => c.text ?? "").join("\n");
		expect(joined).toContain("FRONTEND_MARKER");
		expect(joined).toContain(verdict.scopeId);
	});

	test("second launch failure cancels the first worker and restores MAIN", () => {
		const aborted = [];
		const station = new StewardStation({
			host: makeFakeHost(),
			onLaunchQa: spec => { if (spec.role === "side") throw new Error("launch boom"); },
			onAbortWorkers: ids => aborted.push(...ids),
		});
		const beforeLedger = station.ledger;
		const beforeFlight = station.flight;
		const verdict = station.beginTask({
			context: "ctx",
			sync: { agent: "devops", name: "front", task: "FRONTEND_MARKER", solutionSpace: "foreground" },
			async: [{ agent: "qa", name: "back", task: "BACKGROUND_MARKER", solutionSpace: "background" }, { agent: "side", task: "second", solutionSpace: "" }],
		}, {}, { callId: "mix-fail" });
		expect(verdict.kind).toBe("error");
		expect(aborted).toEqual(["qa-back"]);
		expect(verdict.result.isError).toBe(true);
		expect(station.ledger).toBe(beforeLedger);
		expect(station.flight).toEqual(beforeFlight);
		expect(station.syncScopeRole()).toBeNull();
		expect(station.stewardMode()).not.toBe("sync");
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
	});

	test("createEngine coordinates parent fork capture -> QA sub-session -> yield -> parked Steward wake", async () => {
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
							// Worker states its report in prose and immediately calls yield.
							session.agent.state.messages.push({
								role: "assistant",
								content: [{ type: "text", text: `Done ${scopeId}` }],
								stopReason: "stop",
							});
							const brk = engine.tools.find((t) => t.name === "yield");
							await brk.execute(
								"call-brk",
								{ data: { ok: true }, error: null },
								undefined,
								undefined,
								{ agent: { id: scopeId } },
							);
						},
					};
					return { ok: true, session };
				},
				disposeSubSession: async () => {},
			},
		});

		const ownerCtx = { sessionManager: { id: "root-sm" }, agent: { id: "Main" } };
		const taskTool = engine.tools.find((t) => t.name === "task");
		const started = await taskTool.execute(
			"c1",
			{
				context: "",
				sync: { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" },
				async: [{ agent: "qa", name: "edge", task: "Check edges", solutionSpace: "" }],
			},
			undefined,
			undefined,
			ownerCtx,
		);
		expect(started.content[0].text).toContain("edge");

		const station = engine.station(ownerCtx);
		expect(station.stewardMode()).toBe("sync");
		const yieldTool = engine.tools.find((t) => t.name === "yield");
		const exited = await yieldTool.execute("sync-exit", { data: { done: true }, error: null }, undefined, undefined, ownerCtx);
		expect(exited.isError).toBeUndefined();
		expect(station.stewardMode()).toBe("dispatch");

		// Park outer Steward (simulating normal stop while QA is running).
		station.onSessionStop(ownerCtx, { officialGoalActive: false });
		// Wait for async QA coroutine + microtask wake.
		await new Promise((resolve) => setTimeout(resolve, 25));

		expect(createdWorker).not.toBeNull();
		expect(subPrompts).toHaveLength(1);
		expect(steered).toHaveLength(1);
		expect(steered[0]).toContain("qa-edge");
		// Structured payload appears exactly once, in the final wake prompt.
		expect(steered[0].split("Structured yield (qa-edge)").length).toBe(2);
		expect(steered[0]).toContain('"ok": true');

		// Outbound onContext lazily splices the worker's working record right before the wake user prompt.
		const wakeMsg = { role: "user", content: [{ type: "text", text: steered[0] }], timestamp: 200 };
		const outbound = station.onContext([wakeMsg], ownerCtx).messages;
		expect(outbound.at(-1)).toBe(wakeMsg);
		expect(outbound.some((m) => m.role === "assistant" && m.content?.[0]?.text === "Done qa-edge")).toBe(true);
		// Transplanted record carries no yield call or result; the payload lives only in the final wake message.
		const transplanted = JSON.stringify(outbound.slice(0, -1));
		expect(transplanted).not.toContain("call-brk");
		expect(transplanted).not.toMatch(/"name"\s*:\s*"yield"/);
		expect(transplanted).not.toContain("Structured yield (qa-edge)");
	});
});
