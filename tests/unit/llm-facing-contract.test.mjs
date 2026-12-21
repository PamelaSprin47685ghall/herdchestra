import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { taskParameters } from "../../src/core/domain/task-dispatch.mjs";
import {
	sanitizeNativeYieldArgs,
	executeControlTicket,
	stewardControlSpecs,
} from "../../src/core/tickets/control-ticket.mjs";
import {
	formatSubscopeWakePrompt,
	stewardCompactGuide,
	stewardReceiptGuide,
	syncEntryText,
	workerBirthReceipt,
} from "../../src/core/domain/guidance.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import {
	injectSystemPrompt,
	loadConstitution,
	stewardConstitutionBlock,
} from "../../src/core/prompts.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { markScopeReady, registerScope } from "../../src/core/domain/scope-ledger.mjs";

const CONSTITUTION_MODES = ["MAIN", "INVESTIGATE", "QA", "DEVOPS", "SIDE"];
const SYNC_MODES = ["INVESTIGATE", "QA", "DEVOPS", "SIDE"];
const BANNED_METAPHOR_RE =
	/\b(?:chess|knight|heart\s+sutra|wittgenstein)\b|象棋|马走日|心经|维特根斯坦/i;

function extractStewardIntro() {
	const { preamble, core, steward } = loadConstitution();
	const full = injectSystemPrompt("");
	const afterPreamble = full.split(preamble)[1] ?? "";
	const beforeCore = afterPreamble.split(core)[0] ?? "";
	const intro = beforeCore.trim();
	// Sanity guard so test fails loudly if managed-block assembly changes.
	expect(intro.length).toBeGreaterThan(0);
	expect(steward.length).toBeGreaterThan(0);
	return intro;
}

function readRepoText(relativePath) {
	return readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8");
}

function makeFakeHost() {
	return {
		tools: {
			listSpecs: () => [],
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
		session: {
			isReadOnlySubagent: () => false,
			hasWakeSource: () => false,
		},
		prefix: { capture: () => null, materialize: () => [] },
		report: { record: () => {} },
	};
}

describe("Runtime dispatch and scheduling contracts", () => {
	test("capabilities scopes_summary does not mislead running:0 as zero active delegated jobs", () => {
		const unknownProjection = projectCapabilities({
			stewardMode: "dispatch",
			runningCount: 0,
			readyCount: 0,
			hostWakeCountUnknown: true,
			hostToolNames: ["read", "write"],
		});
		const summary = unknownProjection.state.scopes_summary;
		expect(typeof summary).toBe("string");
		expect(summary).toMatch(/host async count unavailable|running:\s*0/i);

		const countedProjection = projectCapabilities({
			stewardMode: "dispatch",
			runningCount: 2,
			readyCount: 0,
			hostWakeCountUnknown: false,
			hostToolNames: ["read", "write"],
		});
		expect(countedProjection.state.scopes_summary).toContain("8 of 10 suggested slots idle");
	});

	test("batch TaskTool delegation sends context once (not duplicated inside task body), non-batch prepends it", async () => {
		const runWithBatch = async (batchEnabled) => {
			const calls = [];
			const host = {
				...makeFakeHost(),
				session: {
					...makeFakeHost().session,
					isTaskBatchEnabled: () => batchEnabled,
				},
			};
			const station = new StewardStation({ host });
			await executeControlTicket(
				station,
				"task",
				{
					context: "SHARED_CONTRACT_ONCE",
					sync: { agent: "devops", name: "Lead", task: "SYNC_ONLY_TASK", solutionSpace: "narrow" },
					async: [{ agent: "scout", name: "Map", task: "ASYNC_ONLY_TASK", solutionSpace: "narrow" }],
				},
				{
					invokeNative: async (params) => {
						calls.push(params);
						return { content: [{ type: "text", text: "spawned" }], details: {} };
					},
				},
			);
			return calls;
		};

		const batchCalls = await runWithBatch(true);
		expect(batchCalls).toHaveLength(1);
		expect(batchCalls[0].context).toBe("SHARED_CONTRACT_ONCE");
		expect(batchCalls[0].tasks[0].task).toContain("ASYNC_ONLY_TASK");
		expect(batchCalls[0].tasks[0].task).not.toContain("SHARED_CONTRACT_ONCE");

		const flatCalls = await runWithBatch(false);
		expect(flatCalls).toHaveLength(1);
		expect(flatCalls[0].task).toContain("SHARED_CONTRACT_ONCE");
		expect(flatCalls[0].task).toContain("ASYNC_ONLY_TASK");
	});

	test("StewardStation.projectionFor includes live host async running count without breaking ledger await-host semantics", () => {
		const hostWithCount = {
			...makeFakeHost(),
			session: {
				...makeFakeHost().session,
				hasWakeSource: () => true,
				activeAsyncCount: () => 2,
			},
		};
		const station = new StewardStation({ host: hostWithCount });
		station.onTaskDispatched();
		const projection = station.projectionFor({});
		expect(projection.state.running).toBe(2);
		expect(projection.state.scopes_summary).toContain("8 of 10 suggested slots idle");
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(station.stopDecision(station.workSummary(), true).action).toBe("await-host");

		const hostWithoutCount = {
			...makeFakeHost(),
			session: {
				...makeFakeHost().session,
				hasWakeSource: () => true,
			},
		};
		const unknownStation = new StewardStation({ host: hostWithoutCount });
		unknownStation.onTaskDispatched();
		const unknownProjection = unknownStation.projectionFor({});
		expect(unknownProjection.state.running).toBe(0);
		expect(unknownProjection.state.scopes_summary).toContain("host async count unavailable");
	});
});
