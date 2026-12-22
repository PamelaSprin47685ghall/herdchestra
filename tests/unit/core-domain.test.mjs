import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
	advanceCapKeys,
	createProjectionState,
	projectCapabilities,
	renderConsoleReceipt,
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
	resetFlight,
	resumeDispatch,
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
	test("enforces dispatch/parked lifecycle and single wake claim", () => {
		const initial = createFlightState();
		expect(initial).toEqual({ phase: "dispatch", wakePending: false });

		// Park while running subscope is active.
		const parked = decideStop(initial, { runningCount: 1, readyCount: 0, goalActive: false });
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

	test("exhaustive decideStop truth table across counts and goal states", () => {
		const disp = createFlightState();

		expect(decideStop(disp, { runningCount: 1, readyCount: 1 }).action).toBe("drain");
		expect(decideStop(disp, { runningCount: 0, readyCount: 1 }).action).toBe("drain");
		expect(decideStop(disp, { runningCount: 2, readyCount: 0 }).action).toBe("park");
		expect(decideStop(disp, { runningCount: 0, readyCount: 0, goalActive: true, completeGoal: false }).action).toBe("nudge");
		expect(decideStop(disp, { runningCount: 0, readyCount: 0, goalActive: true, completeGoal: true }).action).toBe("complete-goal");
		expect(decideStop(disp, { runningCount: 0, readyCount: 0, goalActive: false }).action).toBe("stop");
	});
});

describe("prefix-pointer & transcript filtering", () => {
	test("validates disk/memory pointers, strips parked goal calls, and composes child context", () => {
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
		const filteredParent = withoutParkedGoal(parentMessages, ["park-1"]);
		const composed = composeChildContextMessages(filteredParent, childMessages);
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
			model: "inherit",
		});
		expect(parseFeatureEnv({ HERD_CHINESE: "OFF" })).toEqual({
			ok: true,
			explicit: { chinese: "off" },
			values: {
				chinese: "off",
				model: "inherit",
			},
		});
		expect(parseFeatureEnv({ HERD_CHINESE: "maybe" }).ok).toBe(false);
		expect(mergeFeatures(defaultFeatures(), { chinese: "off" })).toEqual({
			chinese: "off",
			model: "inherit",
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

	test("attaches optimistic role warnings for Steward direct-write restrictions and outer reads", () => {
		for (const [name, args, phase, mode] of [
			["write", {}, "dispatch", "STEWARD"],
			["edit", {}, "worker", "INVESTIGATE"],
			["lsp", { action: "rename" }, "dispatch", "STEWARD"],
			["lsp", { action: "code_actions", apply: true }, "worker", "INVESTIGATE"],
			["goal", {}, "worker", "QA"],
		]) {
			const policy = stewardToolPolicy(name, args, phase, mode);
			expect(policy.denied).toBe(false);
			expect(policy.warning).toContain(`"${name}"`);
			expect(policy.warning).toContain(mode);
			expect(policy.warning).toContain("do not use");
			expect(policy.warning).toContain("next time");
		}
		expect(stewardToolPolicy("write", {}, "dispatch").warning).toContain("MAIN");
		expect(stewardToolPolicy("write", {}, "worker", "DEVOPS")).toBeNull();
		expect(stewardToolPolicy("write", {}, "worker", "QA")).toBeNull();
		expect(stewardToolPolicy("write", {}, "native")).toBeNull();
		expect(stewardToolPolicy("lsp", { action: "rename", apply: false }, "dispatch")).toEqual({ denied: false });
		expect(stewardToolPolicy("lsp", { action: "diagnostics" }, "dispatch")).toEqual({ denied: false });

		const readDispatch = stewardToolPolicy("read", {}, "dispatch");
		expect(readDispatch.denied).toBe(false);
		expect(readDispatch.warning).toContain("Outside a scope");
		const wrapped = withStewardWarning({ content: [{ type: "text", text: "ok" }] }, readDispatch);
		expect(wrapped.content).toHaveLength(2);
		expect(stewardToolPolicy("read", {}, "worker", "INVESTIGATE")).toEqual({ denied: false, warning: null });
	});

	test("projects capabilities, computes removed keys, and keeps per-turn guides as DRY pointers to system prompt", () => {
		const state = createProjectionState(["read", "write", "edit", "task", "yield"]);
		const disp = projectCapabilities({
			stewardMode: "dispatch",
			runningCount: 2,
			scopeId: "main",
			readyCount: 1,
			hostToolNames: ["read", "write", "bash", "goal"],
		});
		expect(disp.mode).toBe("MAIN");
		expect(disp.state).toMatchObject({ running: 2, ready: 1 });
		expect(disp.tools).toContain("task");
		expect(disp.tools).toContain("yield");
		expect(disp.tools).toContain("write");
		expect(disp.state.scopes_summary).toContain("8 of 10");
		expect(disp.state).not.toHaveProperty("blog_active");
		expect(disp.state).not.toHaveProperty("todo_budget");

		const removed = advanceCapKeys(state, disp.tools);
		expect(removed).toEqual(["edit"]);
		const receipt = renderConsoleReceipt(disp, { removedKeys: removed, chinese: "on" });
		expect(receipt).not.toContain("> delete tool.yield");
		expect(receipt).toContain("> delete tool.edit");
		expect(receipt).toContain("  - read # management & agent:// / proc:// / local:// inspection only");
		expect(receipt).toContain("  - write # management & agent:// / proc:// messaging only");
		expect(receipt).toContain('> eval("({ tool: Object.keys(tool), ...state })")');
		expect(receipt).toContain("强制以简体中文思考");
		expect(renderConsoleReceipt(disp, { removedKeys: [], chinese: "off" })).not.toContain("强制以简体中文思考");

		// Per-turn guides stay crisp one-line pointers referencing system prompt sections.
		for (const [mode, anchor] of [
			["MAIN", "§Mode: MAIN"],
			["INVESTIGATE", "§Mode: SCOUT"],
			["QA", "§Mode: QA"],
			["DEVOPS", "§Mode: DEVOPS"],
			["SIDE", "§Mode: SIDE"],
		]) {
			const g = stewardReceiptGuide(mode);
			expect(g).toContain(anchor);
			expect(g).toBe(stewardCompactGuide(mode));
			expect(g.length).toBeLessThan(220);
		}
		expect(stewardReceiptGuide("QA")).toContain("§Algorithm G");
		expect(stewardReceiptGuide("DEVOPS")).not.toContain("§Algorithm G");
		expect(qaBirthReceipt("qa-1", "test edge cases")).toContain("Role: QA");
		expect(qaBirthReceipt("qa-1", "test edge cases")).toContain("§Mode: QA");
		expect(formatReports([{ scope: "qa-1", role: "qa", failed: false, report: "all green" }])).toContain("all green");
	});

	test("wait is visible in engaged/native projections (except strict read-only roster), and only root projects `task`", () => {
		const hostToolNames = ["read", "write", "bash", "goal", "wait", "task", "yield"];
		const rows = [
			{ label: "native", input: { stewardMode: "native" }, toolsWait: true, allToolsWait: true, task: true },
			{ label: "dispatch", input: { stewardMode: "dispatch" }, toolsWait: true, allToolsWait: true, task: true },
			{ label: "worker scout", input: { stewardMode: "worker", workerRole: "scout" }, toolsWait: true, allToolsWait: true, task: false },
			{ label: "worker qa", input: { stewardMode: "worker", workerRole: "qa" }, toolsWait: true, allToolsWait: true, task: false },
			{ label: "worker devops", input: { stewardMode: "worker", workerRole: "devops" }, toolsWait: true, allToolsWait: true, task: false },
			{ label: "worker side", input: { stewardMode: "worker", workerRole: "side" }, toolsWait: true, allToolsWait: true, task: false },
			{ label: "sync scout", input: { stewardMode: "sync", workerRole: "scout" }, toolsWait: true, allToolsWait: true, task: false },
			{ label: "sync devops", input: { stewardMode: "sync", workerRole: "devops" }, toolsWait: true, allToolsWait: true, task: false },
			// Strict read-only roster omits wait from callable tools, but the
			// all-tools audit list still carries every host name except task.
			{ label: "readOnly", input: { stewardMode: "worker", workerRole: "qa", readOnly: true }, toolsWait: false, allToolsWait: true, task: false },
		];
		for (const row of rows) {
			const proj = projectCapabilities({ ...row.input, hostToolNames });
			if (row.toolsWait) {
				expect(proj.tools, row.label).toContain("wait");
			} else {
				expect(proj.tools, row.label).not.toContain("wait");
			}
			if (row.allToolsWait) {
				expect(proj.allTools, row.label).toContain("wait");
			} else {
				expect(proj.allTools, row.label).not.toContain("wait");
			}
			if (row.task) {
				expect(proj.tools, row.label).toContain("task");
			} else {
				expect(proj.tools, row.label).not.toContain("task");
			}
		}

		const readOnlyBlog = projectCapabilities({
			stewardMode: "worker",
			workerRole: "qa",
			readOnly: true,
			hostToolNames: ["read", "BlogGet"],
		});
		expect(readOnlyBlog.tools).toContain("BlogGet");

		// A prior wait capKey is retained (not deleted) when the new projection
		// still carries wait.
		const state = createProjectionState(["read", "wait"]);
		const proj = projectCapabilities({ stewardMode: "dispatch", hostToolNames });
		const removed = advanceCapKeys(state, proj.tools);
		expect(removed).not.toContain("wait");
		const receipt = renderConsoleReceipt(proj, { removedKeys: removed, chinese: "off" });
		expect(receipt).not.toContain("> delete tool.wait");
		expect(receipt).toContain("- wait");

		// Worker task policy warns at the policy layer; the hard refusal is
		// enforced by the gateway and station (see task-wrapper root-only test).
		for (const mode of ["INVESTIGATE", "QA", "DEVOPS", "SIDE"]) {
			const policy = stewardToolPolicy("task", {}, "worker", mode);
			expect(policy?.denied, mode).toBe(true);
			expect(policy?.warning, mode).toMatch(/Only MAIN may dispatch task/);
			expect(policy?.warning, mode).toMatch(/yield to MAIN first/);
		}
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
		expect(once).toContain(constitution.steward);
		expect(once.indexOf(SYSTEM_PROMPT_START)).toBe(once.lastIndexOf(SYSTEM_PROMPT_START));
		expect(injectSystemPrompt(once)).toBe(once);

		const arrOnce = injectSystemPrompt(["Static head", "Dynamic tail"]);
		expect(Array.isArray(arrOnce)).toBe(true);
		expect(injectSystemPrompt(arrOnce)).toEqual(arrOnce);
	});
});
