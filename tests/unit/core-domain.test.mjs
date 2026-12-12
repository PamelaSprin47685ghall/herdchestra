import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
	advanceCapKeys,
	createProjectionState,
	projectCapabilities,
	renderConsoleReceipt,
	resetModeGuide,
	settleModeGuide,
	shouldEmitModeGuide,
} from "../../src/core/domain/capabilities.mjs";
import {
	defaultFeatures,
	mergeFeatures,
	parseFeatureEnv,
	parseHerdCommand,
} from "../../src/core/domain/features.mjs";
import {
	claimWake,
	createFlightState,
	decideStop,
	enterSyncScope,
	exitSyncScope,
	isSyncPhase,
	resetFlight,
	resumeDispatch,
	transitionSyncScope,
} from "../../src/core/domain/flight.mjs";
import {
	formatReports,
	qaBirthReceipt,
	stewardCompactGuide,
	stewardReceiptGuide,
} from "../../src/core/domain/guidance.mjs";
import {
	composeChildContextMessages,
	createDiskPointer,
	createMemoryPointer,
	hasCompactionBoundary,
	isValidPrefixPointer,
	startsWithPrefix,
} from "../../src/core/domain/prefix-pointer.mjs";
import { allocateScopeId, normalizeScopeName } from "../../src/core/domain/scope-id.mjs";
import {
	abortAllRunning,
	attachPrefixPointer,
	createScopeLedger,
	drainReadyReports,
	markScopeReady,
	peekReadyReports,
	pendingPrefixScopeIds,
	registerScope,
	restoreScopeLedger,
	serializeScopeLedger,
	workCounts,
} from "../../src/core/domain/scope-ledger.mjs";
import { stewardToolPolicy, withStewardWarning } from "../../src/core/domain/tool-policy.mjs";
import {
	NATIVE_BOUNDARY_SIG,
	nativeStewardBoundary,
	withoutParkedGoal,
} from "../../src/core/domain/transcript.mjs";
import { injectSystemPrompt, loadConstitution, SYSTEM_PROMPT_END, SYSTEM_PROMPT_START } from "../../src/core/prompts.mjs";
import { renderYamlView } from "../../src/core/yaml-view.mjs";

describe("scope-id allocation", () => {
	test("auto-allocates sequential qa-<n> ids when name is absent or blank", () => {
		const used = new Set();
		const first = allocateScopeId(used, null, 1);
		used.add(first);
		const second = allocateScopeId(used, "   ", 2);
		expect(first).toBe("qa-1");
		expect(second).toBe("qa-2");
	});

	test("normalizes path-like and non-ASCII names safely and deduplicates collisions", () => {
		expect(normalizeScopeName("/parser/tests")).toBe("parser-tests");
		expect(normalizeScopeName("///foo__bar.baz///")).toBe("foo__bar-baz");
		expect(normalizeScopeName("中文测试")).toBeNull();

		const used = new Set(["qa-parser-tests", "qa-parser-tests-5"]);
		const third = allocateScopeId(used, "/parser/tests", 5);
		expect(third).toBe("qa-parser-tests-6");
	});

	test("property: allocated scope ids are always unique, non-empty, and filename-safe", () => {
		fc.assert(
			fc.property(
				fc.array(fc.option(fc.string({ maxLength: 80 }), { nil: undefined }), { maxLength: 40 }),
				(names) => {
					const used = new Set();
					let seq = 1;
					for (const name of names) {
						const scopeId = allocateScopeId(used, name, seq);
						expect(scopeId.length).toBeGreaterThan(0);
						expect(scopeId.length).toBeLessThanOrEqual(52);
						expect(used.has(scopeId)).toBe(false);
						expect(/^qa-[a-z0-9_-]+$/.test(scopeId)).toBe(true);
						used.add(scopeId);
						seq += 1;
					}
				},
			),
		);
	});
});

describe("scope-ledger lifecycle & persistence", () => {
	test("tracks pending prefix -> attached pointer -> ready -> peek -> drain", () => {
		let ledger = createScopeLedger();
		const r1 = registerScope(ledger, { task: "Verify parser", name: "parser" });
		expect(r1.ok).toBe(true);
		expect(r1.scopeId).toBe("qa-parser");
		ledger = r1.ledger;

		const r2 = registerScope(ledger, { task: "Verify lexer" });
		expect(r2.ok).toBe(true);
		expect(r2.scopeId).toBe("qa-2");
		ledger = r2.ledger;

		expect(pendingPrefixScopeIds(ledger)).toEqual(["qa-parser", "qa-2"]);
		expect(workCounts(ledger)).toEqual({ runningCount: 2, readyCount: 0 });

		const pointer = createDiskPointer({ sessionFile: "/tmp/main.jsonl", byteOffset: 1024, leafId: "e2" });
		const attached = attachPrefixPointer(ledger, pendingPrefixScopeIds(ledger), pointer);
		expect(attached.attachedIds).toEqual(["qa-parser", "qa-2"]);
		ledger = attached.ledger;
		expect(pendingPrefixScopeIds(ledger)).toEqual([]);

		// Long QA report is preserved losslessly without silent truncation.
		const huge = `HEAD-${"x".repeat(25_000)}-TAIL`;
		const settled1 = markScopeReady(ledger, "qa-parser", { report: huge, failed: false });
		expect(settled1.ok).toBe(true);
		expect(settled1.record.report).toBe(huge);
		expect(settled1.record.report.length).toBe(huge.length);
		ledger = settled1.ledger;

		// Failed worker with no report preserves reason.
		const settled2 = markScopeReady(ledger, "qa-2", { report: "", failed: true, reason: "boom" });
		expect(settled2.ok).toBe(true);
		expect(settled2.record.failed).toBe(true);
		expect(settled2.record.reason).toBe("boom");
		ledger = settled2.ledger;

		// Double settlement is rejected.
		expect(markScopeReady(ledger, "qa-parser", { report: "dup" }).ok).toBe(false);

		expect(workCounts(ledger)).toEqual({ runningCount: 0, readyCount: 2 });
		expect(peekReadyReports(ledger).map((r) => r.scope)).toEqual(["qa-parser", "qa-2"]);
		expect(workCounts(ledger).readyCount).toBe(2);

		const drained = drainReadyReports(ledger);
		expect(drained.reports.map((r) => r.scope)).toEqual(["qa-parser", "qa-2"]);
		expect(workCounts(drained.ledger)).toEqual({ runningCount: 0, readyCount: 0 });
	});

	test("abortAllRunning aborts only running scopes and serialize/restore converts in-flight scopes to failed ready reports", () => {
		let ledger = createScopeLedger();
		const a = registerScope(ledger, { task: "task a" });
		ledger = a.ledger;
		const b = registerScope(ledger, { task: "task b" });
		ledger = b.ledger;
		ledger = markScopeReady(ledger, a.scopeId, { report: "done a" }).ledger;

		// Restore snapshot before abort: running scope b becomes failed-ready (interrupted); ready scope a survives.
		const snapshot = serializeScopeLedger(ledger);
		const restored = restoreScopeLedger(snapshot);
		expect(restored.seq).toBe(ledger.seq);
		expect(restored.scopes[a.scopeId].status).toBe("ready");
		expect(restored.scopes[b.scopeId].status).toBe("ready");
		expect(restored.scopes[b.scopeId].failed).toBe(true);
		expect(restored.scopes[b.scopeId].reason).toContain("interrupted");

		// Explicit abortAllRunning on live ledger abandons only b.
		const aborted = abortAllRunning(ledger, "user stop");
		expect(aborted.abortedIds).toEqual([b.scopeId]);
		expect(aborted.ledger.scopes[a.scopeId].status).toBe("ready");
		expect(aborted.ledger.scopes[b.scopeId].status).toBe("abandoned");
	});
});

describe("flight state machine & stop decisions", () => {
	test("enforces sync scope exclusivity and single wake claim", () => {
		const initial = createFlightState();
		expect(isSyncPhase(initial.phase)).toBe(false);

		const inv = enterSyncScope(initial, "steward");
		expect(inv.ok).toBe(true);
		expect(inv.state.phase).toBe("investigate");
		expect(isSyncPhase(inv.state.phase)).toBe(true);

		// Cannot nest sync scope via enterSyncScope, but can atomically transition via transitionSyncScope.
		expect(enterSyncScope(inv.state, "devops").ok).toBe(false);
		expect(transitionSyncScope(initial, "devops").ok).toBe(false);
		expect(transitionSyncScope(inv.state, "bogus").ok).toBe(false);

		const dev = transitionSyncScope(inv.state, "devops");
		expect(dev.ok).toBe(true);
		expect(dev.state.phase).toBe("develop");

		const devNext = transitionSyncScope(dev.state, "devops");
		expect(devNext.ok).toBe(true);
		expect(devNext.state.phase).toBe("develop");

		const ver = transitionSyncScope(devNext.state, "qa");
		expect(ver.ok).toBe(true);
		expect(ver.state.phase).toBe("verify");

		const back = exitSyncScope(ver.state);
		expect(back.ok).toBe(true);
		expect(back.state.phase).toBe("dispatch");

		// Park while running QA is active.
		const parked = decideStop(back.state, { runningCount: 1, readyCount: 0, goalActive: false });
		expect(parked.action).toBe("park");
		expect(parked.state.phase).toBe("parked");

		// Only the first claimWake succeeds.
		const wake1 = claimWake(parked.state, true);
		expect(wake1.ok).toBe(true);
		expect(wake1.state.wakePending).toBe(true);
		const wake2 = claimWake(wake1.state, true);
		expect(wake2.ok).toBe(false);

		const resumed = resumeDispatch(wake1.state);
		expect(resumed.ok).toBe(true);
		expect(resumed.state).toEqual(resetFlight());
	});

	test("exhaustive decideStop truth table across all phases and counts", () => {
		const inv = enterSyncScope(createFlightState(), "steward").state;
		const dev = enterSyncScope(createFlightState(), "devops").state;
		const disp = createFlightState();

		expect(decideStop(inv, { runningCount: 0, readyCount: 0 }).action).toBe("nudge");
		expect(decideStop(dev, { runningCount: 0, readyCount: 0 }).action).toBe("nudge");
		expect(decideStop(disp, { runningCount: 1, readyCount: 1 }).action).toBe("drain");
		expect(decideStop(disp, { runningCount: 0, readyCount: 1 }).action).toBe("drain");
		expect(decideStop(disp, { runningCount: 2, readyCount: 0 }).action).toBe("park");
		expect(decideStop(disp, { runningCount: 0, readyCount: 0, goalActive: true, completeGoal: false }).action).toBe("nudge");
		expect(decideStop(disp, { runningCount: 0, readyCount: 0, goalActive: true, completeGoal: true }).action).toBe("complete-goal");
		expect(decideStop(disp, { runningCount: 0, readyCount: 0, goalActive: false }).action).toBe("stop");
	});
});

describe("prefix-pointer & transcript filtering", () => {
	test("validates disk/memory pointers and strips parked goal calls on composition", () => {
		expect(() => createDiskPointer({ sessionFile: "", byteOffset: 0 })).toThrow();
		expect(() => createDiskPointer({ sessionFile: "/a.jsonl", byteOffset: -1 })).toThrow();
		expect(() => createMemoryPointer({ messages: "bad" })).toThrow();

		const disk = createDiskPointer({
			sessionFile: "/tmp/s.jsonl",
			byteOffset: 42,
			leafId: "leaf-1",
			excludeToolCallIds: ["park-1", "park-1"],
		});
		expect(isValidPrefixPointer(disk)).toBe(true);
		expect(disk.excludeToolCallIds).toEqual(["park-1"]);

		const parentMessages = [
			{ role: "user", content: [{ type: "text", text: "hi" }] },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "parking" },
					{ type: "toolCall", id: "park-1", name: "goal", arguments: { op: "complete" } },
				],
			},
			{ role: "toolResult", toolCallId: "park-1", details: { stewardPark: true }, content: [] },
		];
		const childMessages = [{ role: "user", content: [{ type: "text", text: "qa birth" }] }];
		const composed = composeChildContextMessages(parentMessages, childMessages, ["park-1"]);
		expect(composed).toHaveLength(3);
		expect(composed[1].content).toEqual([{ type: "text", text: "parking" }]);
		expect(composed[2].content[0].text).toBe("qa birth");
	});

	test("composeChildContextMessages retires parent prefix once child messages carry a compaction boundary while staying idempotent for pre-compacted parents", () => {
		const pUser = { role: "user", content: [{ type: "text", text: "parent turn" }], timestamp: 10 };
		const pAsst = { role: "assistant", content: [{ type: "text", text: "parent reply" }], timestamp: 11 };
		const pCompact = { role: "compactionSummary", summary: "Parent summary", tokensBefore: 50000, timestamp: 100 };
		const wBirth = { role: "user", content: [{ type: "text", text: "worker birth" }], timestamp: 20 };
		const wCompactSameTs = { role: "compactionSummary", summary: "Worker summary", tokensBefore: 80000, timestamp: 100 };
		const wBranch = { role: "branchSummary", summary: "Worker branch", timestamp: 200 };
		const wKept = { role: "assistant", content: [{ type: "text", text: "worker kept" }], timestamp: 201 };

		expect(hasCompactionBoundary([wBirth])).toBe(false);
		expect(hasCompactionBoundary([wCompactSameTs, wKept])).toBe(true);
		expect(hasCompactionBoundary([wBranch, wKept])).toBe(true);

		// Distinct compaction summaries at identical timestamps never falsely match.
		expect(startsWithPrefix([wCompactSameTs, wKept], [pCompact])).toBe(false);
		expect(startsWithPrefix([pCompact, wBirth], [pCompact])).toBe(true);

		const cases = [
			// Uncompacted parent + uncompacted child -> prepends parent prefix.
			{ prefix: [pUser, pAsst], child: [wBirth], expected: [pUser, pAsst, wBirth] },
			// Already-composed context -> idempotent (no duplicate prepend).
			{ prefix: [pUser, pAsst], child: [pUser, pAsst, wBirth], expected: [pUser, pAsst, wBirth] },
			// Parent compacted before fork + uncompacted child -> inherits parent's compacted prefix.
			{ prefix: [pCompact, pAsst], child: [wBirth], expected: [pCompact, pAsst, wBirth] },
			// Parent compacted before fork + already-composed context -> stays idempotent.
			{ prefix: [pCompact, pAsst], child: [pCompact, pAsst, wBirth], expected: [pCompact, pAsst, wBirth] },
			// Uncompacted parent + compacted child -> MUST NOT re-inject old parent prefix.
			{ prefix: [pUser, pAsst], child: [wCompactSameTs, wKept], expected: [wCompactSameTs, wKept] },
			// Parent compacted (1-element prefix, identical timestamp) + child compacted -> MUST NOT re-inject old parent prefix.
			{ prefix: [pCompact], child: [wCompactSameTs, wKept], expected: [wCompactSameTs, wKept] },
			// Child branch summary -> MUST NOT re-inject old parent prefix.
			{ prefix: [pUser, pAsst], child: [wBranch, wKept], expected: [wBranch, wKept] },
		];

		for (const { prefix, child, expected } of cases) {
			expect(composeChildContextMessages(prefix, child)).toEqual(expected);
		}
	});

	test("nativeStewardBoundary emits only once when returning from engaged history", () => {
		expect(nativeStewardBoundary([{ role: "user", content: "hi" }])).toBeNull();
		const engagedHistory = [
			{ role: "user", herdSkill: true, capSig: "STEWARD|..." },
			{ role: "assistant", content: "done" },
		];
		const boundary = nativeStewardBoundary(engagedHistory);
		expect(boundary).not.toBeNull();
		expect(boundary.capSig).toBe(NATIVE_BOUNDARY_SIG);
		expect(nativeStewardBoundary([...engagedHistory, boundary])).toBeNull();

		// Direct withoutParkedGoal strips purely-parked assistant message entirely.
		const purelyParked = [
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "p2", name: "goal", arguments: { op: "complete" } }],
			},
			{ role: "toolResult", toolCallId: "p2", details: { stewardPark: true }, content: [] },
		];
		expect(withoutParkedGoal(purelyParked, ["p2"])).toEqual([]);
	});
});

describe("features, tool-policy, capabilities, guidance, yaml, prompts", () => {
	test("parses feature env and /herd commands cleanly", () => {
		expect(defaultFeatures()).toEqual({
			chinese: "on",
			stewardModel: "inherit",
			qaModel: "inherit",
			devopsModel: "inherit",
		});
		expect(parseFeatureEnv({ HERD_CHINESE: "OFF" })).toEqual({
			ok: true,
			explicit: { chinese: "off" },
			values: {
				chinese: "off",
				stewardModel: "inherit",
				qaModel: "inherit",
				devopsModel: "inherit",
			},
		});
		expect(parseFeatureEnv({ HERD_CHINESE: "maybe" }).ok).toBe(false);
		expect(mergeFeatures(defaultFeatures(), { chinese: "off" })).toEqual({
			chinese: "off",
			stewardModel: "inherit",
			qaModel: "inherit",
			devopsModel: "inherit",
		});

		expect(parseHerdCommand("", defaultFeatures()).kind).toBe("list");
		expect(parseHerdCommand("chinese off", defaultFeatures())).toEqual({
			kind: "set",
			feature: "chinese",
			previous: "on",
			state: "off",
			text: "",
			message: "chinese=off",
		});
		expect(parseHerdCommand("chinese on 请用中文", { ...defaultFeatures(), chinese: "off" }).text).toBe("请用中文");
		expect(parseHerdCommand("unknown on", defaultFeatures()).kind).toBe("refuse");
	});

	test("enforces Steward direct-write denials and outer read warnings", () => {
		expect(stewardToolPolicy("write", {}, "dispatch")).toEqual({ denied: true });
		expect(stewardToolPolicy("edit", {}, "investigate")).toEqual({ denied: true });
		expect(stewardToolPolicy("write", {}, "develop")).toBeNull();
		expect(stewardToolPolicy("write", {}, "worker")).toBeNull();
		expect(stewardToolPolicy("write", {}, "native")).toBeNull();

		expect(stewardToolPolicy("lsp", { action: "rename" }, "dispatch")).toEqual({ denied: true });
		expect(stewardToolPolicy("lsp", { action: "rename", apply: false }, "dispatch")).toEqual({ denied: false });
		expect(stewardToolPolicy("lsp", { action: "code_actions", apply: true }, "investigate")).toEqual({ denied: true });
		expect(stewardToolPolicy("lsp", { action: "diagnostics" }, "dispatch")).toEqual({ denied: false });

		const readDispatch = stewardToolPolicy("read", {}, "dispatch");
		expect(readDispatch.denied).toBe(false);
		expect(readDispatch.warning).toContain("outside a scope");
		const wrapped = withStewardWarning({ content: [{ type: "text", text: "ok" }] }, readDispatch);
		expect(wrapped.content).toHaveLength(2);
		expect(stewardToolPolicy("read", {}, "investigate")).toEqual({ denied: false, warning: null });
	});

	test("projects capabilities, computes removed keys, and settles guides on assistant reply", () => {
		const state = createProjectionState(["read", "write", "todo", "break"]);
		const disp = projectCapabilities({
			stewardMode: "dispatch",
			stewardRunning: 2,
			scopeId: "main",
			unreceived: 2,
			hostToolNames: ["read", "write", "bash", "goal"],
		});
		expect(disp.mode).toBe("STEWARD");
		expect(disp.tools).toContain("todo");
		expect(disp.tools).not.toContain("write");
		expect(disp.tools).not.toContain("break");
		expect(disp.state.scopes_summary).toContain("8 of 10");

		const removed = advanceCapKeys(state, disp.tools);
		expect(removed).toEqual(["write", "break"]);
		const receipt = renderConsoleReceipt(disp, { removedKeys: removed, chinese: "on" });
		expect(receipt).toContain("> delete api.break");
		expect(receipt).toContain("> delete api.write");
		expect(receipt).toContain("强制以简体中文思考");

		expect(shouldEmitModeGuide(state, "STEWARD")).toBe(true);
		settleModeGuide(state, { role: "assistant", stopReason: "stop" });
		expect(shouldEmitModeGuide(state, "STEWARD")).toBe(false);
		resetModeGuide(state);
		expect(shouldEmitModeGuide(state, "STEWARD")).toBe(true);

		expect(stewardReceiptGuide("DEVOPS")).toContain("EXACT SAME session");
		expect(stewardReceiptGuide("DEVOPS", { async: true })).toContain("asynchronous DevOps");
		expect(stewardCompactGuide("QA", { async: true })).toContain("QA (inherited prefix, async)");
		expect(stewardCompactGuide("QA")).toContain("QA (same session)");
		for (const guide of [stewardReceiptGuide, stewardCompactGuide]) {
			for (const isAsync of [false, true]) {
				const qa = guide("QA", { async: isAsync });
				expect(qa).toContain("axes from Algorithm G as case coordinates");
				expect(qa).toContain("ordered requirement subset");
			expect(qa).toContain("one row can cover several");
			expect(qa).toContain("not by default");
				expect(guide("DEVOPS", { async: isAsync })).not.toContain("axes from Algorithm G as case coordinates");
			}
		}
		expect(qaBirthReceipt("qa-1", "test edge cases")).toContain("You are QA");
		expect(formatReports([{ scopeId: "qa-1", failed: false, report: "all green" }])).toContain("all green");
	});

	test("renders YAML views cleanly and injects constitution idempotently", () => {
		const yaml = renderYamlView({ mode: "STEWARD", list: ["a", "b"], note: "line1\nline2" });
		expect(yaml).toContain("mode: STEWARD");
		expect(yaml).toContain("  - a");
		expect(yaml).toContain("note: |");

		const constitution = loadConstitution();
		expect(constitution.core.length).toBeGreaterThan(20);
		expect(constitution.steward.length).toBeGreaterThan(20);

		const once = injectSystemPrompt("Base prompt");
		expect(once).toContain(SYSTEM_PROMPT_START);
		expect(once).toContain(SYSTEM_PROMPT_END);
		expect(once).toContain(constitution.core);
		expect(once).not.toContain(constitution.steward);
		expect(injectSystemPrompt(once)).toBe(once);

		const arrOnce = injectSystemPrompt(["Static head", "Dynamic tail"]);
		expect(Array.isArray(arrOnce)).toBe(true);
		expect(injectSystemPrompt(arrOnce)).toEqual(arrOnce);
	});
});
