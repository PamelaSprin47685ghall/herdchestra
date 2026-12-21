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

describe("LLM-facing contract: prefix & delta schemas", () => {
	const taskProps = taskParameters.properties;
	const itemProps = taskParameters.properties.sync.properties;

	test("task item & context descriptions teach delta-only prompting and verbatim prepend", () => {
		const cases = [
			{
				name: "item.task forbids 'Self-contained' and teaches delta against prefix/live session",
				text: itemProps.task.description,
				mustNotMatch: [/self-contained/i],
				mustMatch: [/delta|increment/i, /prefix|live\s+session/i],
			},
			{
				name: "context explains single-copy delivery to sync (prepend) and async (native TaskTool context when batch on, else prepend)",
				text: taskProps.context.description,
				mustNotMatch: [],
				mustMatch: [/prepend/i, /native\s+TaskTool\s+`context`/i, /sync/i, /async/i, /increment|not\s+re-paste/i],
			},
			{
				name: "solutionSpace explains practical role and empty default 'standard'",
				text: itemProps.solutionSpace.description,
				mustNotMatch: [],
				mustMatch: [/standard/i, /default|empty|blank/i, /open-ended|ambigu|scope|breadth|complexity/i],
			},
			{
				name: "sync explains live session, retained execution process, and edit/critical-path fit",
				text: taskProps.sync.description,
				mustNotMatch: [],
				mustMatch: [/live|same\s+session/i, /execution\s+process|process|transcript|reads/i, /edit|critical\s+path/i],
			},
			{
				name: "async explains isolated session, report-only return, and Q&A/recon/disjoint fit",
				text: taskProps.async.description,
				mustNotMatch: [],
				mustMatch: [/isolat|own\s+session/i, /conclusion|report|payload/i, /stay|out\s+of\s+MAIN|not\s+copied|never\s+copied|no\s+tool\s+trace/i, /Q&A|question|recon|disjoint|parallel/i],
			},
		];

		for (const row of cases) {
			for (const re of row.mustNotMatch) {
				expect(row.text, `${row.name}: unexpected ${re}`).not.toMatch(re);
			}
			for (const re of row.mustMatch) {
				expect(row.text, `${row.name}: missing ${re}`).toMatch(re);
			}
		}
	});

	test("control tool specs align with sanitizeNativeYieldArgs, sync discard, and official <task-result> delivery", () => {
		const taskDesc = stewardControlSpecs.task.description;
		const yieldDesc = stewardControlSpecs.yield.description;

		expect(taskDesc).toContain("sync");
		expect(yieldDesc).toContain("sync");
		expect(yieldDesc).not.toContain("Prose:");

		// Runtime witness: non-null `data` drops `error` in sanitizeNativeYieldArgs.
		expect(sanitizeNativeYieldArgs({ data: { ok: true }, error: "boom" })).toEqual({
			data: { ok: true },
		});

		const yieldCases = [
			{
				name: "sync yield drops overlay only and discards args as a stored report",
				pattern: /sync[\s\S]*?(?:discard|ignore|does\s+not\s+store|not\s+(?:stored|forwarded)|no\s+(?:stored\s+)?report)/i,
			},
			{
				name: "async yield forwards data and drops error when both are non-null",
				pattern: /data[\s\S]*?(?:drop|omit|ignore)[\s\S]*?error|both[\s\S]*?data[\s\S]*?error/i,
			},
			{
				name: "async yield delivers <task-result> with serialized data/error only (no auto-returned intermediate prose)",
				pattern: /<task-result>[\s\S]*?intermediate assistant text do not auto-return/i,
			},
			{
				name: "mentions agent://<id> and history://<id> for truncated output / transcript",
				pattern: /agent:\/\/<id>[\s\S]*?history:\/\/<id>/,
			},
		];

		for (const row of yieldCases) {
			expect(yieldDesc, row.name).toMatch(row.pattern);
		}
	});
});

describe("LLM-facing contract: system prompt, constitution, and criticizer", () => {
	const intro = extractStewardIntro();
	const steward = stewardConstitutionBlock();
	const criticizer = readRepoText("resources/prompts/criticizer.md");

	test("STEWARD_INTRO stays concise and retains pinned wait/park contract", () => {
		expect(intro).toContain("`wait` is a no-op while Herdchestra is engaged");
		expect(intro).toContain("only tool call");
		expect(intro).toContain("an active Goal with no background work");
		expect(intro).toContain("keep working or complete the Goal");
		expect(intro).toContain("do not poll");
		expect(intro).not.toContain("There is no `wait` tool");

		// Avoid duplicating full mode sections or Golden Workflow inside intro.
		expect(intro).not.toContain("#### Mode: MAIN");
		expect(intro).not.toContain("#### Mode: SCOUT");
		expect(intro).not.toContain("1. **Reconnoiter");
		expect(intro.length).toBeLessThan(2600);
	});

	test("constitution preserves required headings and locked policy phrases", () => {
		const required = [
			"### Herdchestra Workflow",
			"#### Mechanism at a Glance",
			"#### Decision Rules & Elevated Golden Workflow",
			"#### Mode: MAIN",
			"#### Mode: SCOUT",
			"#### Mode: QA",
			"#### Mode: DEVOPS",
			"#### Mode: SIDE",
			"sync scout",
			"Only MAIN may dispatch `task`; workers and sync roles never dispatch",
		];
		for (const marker of required) {
			expect(steward, `missing constitution marker: ${marker}`).toContain(marker);
		}
	});

	test("constitution table-driven truthfulness matrix covers verified runtime mechanics", () => {
		expect(steward).not.toContain("`running` counts unfinished subagents");

		const matrix = [
			{
				subset: "R1: delegated host async counts and scheduling wake signal",
				patterns: [/delegated/i, /getAsyncJobSnapshot/i, /`running`\s+can\s+still\s+show\s+`?0`?/i, /scheduling/i],
			},
			{
				subset: "R2: async sibling prefix isolation",
				patterns: [/pre-dispatch/i, /(?:blind|never\s+see|cannot\s+see|isolated\s+from)[\s\S]*?(?:each\s+other|sibling)/i, /sync/i],
			},
			{
				subset: "R3: compaction retires worker prefix & reminds open sync",
				patterns: [/compaction[\s\S]*?(?:retire|stop|no\s+longer\s+prepend)[\s\S]*?(?:prefix|parent)/i, /compaction[\s\S]*?remind[\s\S]*?sync/i],
			},
			{
				subset: "R4: hard runtime boundaries",
				patterns: [
					/DISPATCH_OUTSIDE_ONLY|worker\/sync\s+`?task`?/i,
					/goal[\s\S]*?complete[\s\S]*?sync|sync[\s\S]*?goal[\s\S]*?complete/i,
					/\.agents\/blog\/\*\.jsonl/,
					/model[\s\S]*?thinking[\s\S]*?effort/i,
					/atomic|rollback/i,
					/TURN_TERMINATED/i,
				],
			},
			{
				subset: "R5: soft one-shot reminders vs pure convention (no file lock)",
				patterns: [
					/soft|one-shot|run\s+once|advisory/i,
					/no\s+(?:runtime\s+)?file\s+lock|convention[\s\S]*?disjoint/i,
				],
			},
			{
				subset: "R6: wait no-op + goal(complete) silent park + prefix strip",
				patterns: [
					/wait[\s\S]*?no-op/i,
					/goal\s*\(\s*`?complete`?\s*\)|goal\s+complete/i,
					/park/i,
					/strip|withoutParkedGoal|omitted\s+from\s+the\s+prefix/i,
				],
			},
			{
				subset: "R7: frozen tool window",
				patterns: [/<tool-availability-update>/, /compaction\s+window|frozen/i],
			},
			{
				subset: "R8: SSOT blog 3 channels",
				patterns: [
					/snapshot[\s\S]*?lag/i,
					/Herd\+ shared criticizer blog update|blog-broadcast/i,
					/not\s+user\s+instructions|agent\s+notes/i,
					/BlogGet/,
				],
			},
			{
				subset: "R9: elevated Golden Workflow decision rules",
				patterns: [
					/sync[\s\S]*?vs\.?[\s\S]*?async|when\s+to\s+use\s+`?sync`?/i,
					/delta/i,
					/slot|anti-Goodhart|do\s+not\s+split[\s\S]*?slot/i,
					/<task-result>[\s\S]*?intermediate assistant text does not auto-return/i,
				],
			},
		];

		for (const row of matrix) {
			for (const re of row.patterns) {
				expect(steward, `${row.subset} missing ${re}`).toMatch(re);
			}
		}
	});

	test("criticizer constitution aligns with delegated running:0 and sync vs async return semantics", () => {
		expect(criticizer).toMatch(/delegated|running\s*[:=]\s*0/i);
		expect(criticizer).toMatch(/sync[\s\S]*?(?:overlay|live|same\s+session)/i);
		expect(criticizer).toMatch(/async[\s\S]*?(?:report-only|conclusion|only\s+.*return|progress)/i);
	});

	test("no metaphor baggage appears across LLM-facing surfaces", () => {
		const surfaces = [
			["STEWARD_INTRO", intro],
			["constitution.md ## steward", steward],
			["src/core/domain/task-dispatch.mjs", readRepoText("src/core/domain/task-dispatch.mjs")],
			["src/core/tickets/control-ticket.mjs", readRepoText("src/core/tickets/control-ticket.mjs")],
			["src/core/domain/guidance.mjs", readRepoText("src/core/domain/guidance.mjs")],
		];
		for (const [label, text] of surfaces) {
			expect(text, `metaphor leaked in ${label}`).not.toMatch(BANNED_METAPHOR_RE);
		}
	});
});

describe("LLM-facing contract: guidance, wake prompts, station & capabilities", () => {
	test("stewardReceiptGuide matches stewardCompactGuide and stays under 220 chars for all modes", () => {
		for (const mode of CONSTITUTION_MODES) {
			const receipt = stewardReceiptGuide(mode);
			const compact = stewardCompactGuide(mode);
			expect(receipt).toBe(compact);
			expect(receipt.length).toBeLessThan(220);
		}
	});

	test("sync receipt guide avoids 'reuse inherited prefix' and teaches live-session yield/steering rules", () => {
		for (const mode of SYNC_MODES) {
			const guide = stewardReceiptGuide(mode, "sync");
			expect(guide, `${mode} sync should not claim inherited prefix`).not.toMatch(/reuse inherited prefix/i);
			expect(guide, `${mode} sync should mention live session`).toMatch(/same\s+session|live\s+session|in-session|MAIN's\s+session/i);
			expect(guide, `${mode} sync should note yield stores no report`).toMatch(/without\s+forwarding\s+args\s+as\s+a\s+report|no\s+(?:stored\s+)?report|discard|overlay/i);
			expect(guide, `${mode} sync should note inline steering/reports`).toMatch(/(?:steering|reports?)[\s\S]*?(?:inline|without\s+exiting)/i);
		}
	});

	test("workerBirthReceipt preserves parser marker and explains <task-result> vs sub-session trace", () => {
		const scoutReceipt = workerBirthReceipt("scout-alpha", "inspect", "scout");
		expect(scoutReceipt.split("\n")[0]).toBe("You are now in the scope scout-alpha,");
		expect(scoutReceipt).not.toContain("Prose:");
		expect(scoutReceipt).toMatch(/<task-result>/);
		expect(scoutReceipt).toMatch(/tool|thinking/i);
		expect(scoutReceipt).toMatch(/do\s+not\s+auto-return/i);
		expect(scoutReceipt).toContain("§Algorithm G");

		const syncEntry = syncEntryText({ role: "devops", name: "Fix", task: "apply edit" });
		expect(syncEntry).toContain("Entered sync devops");
	});

	test("formatSubscopeWakePrompt uses MAIN (never 'outer Steward') and states report-only return", () => {
		const cases = [
			{ syncRole: null, expectedTarget: "MAIN" },
			{ syncRole: "devops", expectedTarget: "devops" },
		];
		for (const row of cases) {
			const text = formatSubscopeWakePrompt(
				[
					{
						scope: "scout-auth",
						role: "scout",
						report: "Prose:\nchecked auth",
						yieldPayload: { data: { anchor: "src/a.mjs:1-5" } },
					},
				],
				row.syncRole,
			);
			expect(text).not.toMatch(/outer Steward/i);
			expect(text).toContain(row.expectedTarget);
			expect(text).toMatch(/report-only|no\s+(?:child\s+)?tool\s+trace|working\s+transcript/i);
		}
	});

	test("steward-station goal drain reason says reports (not records)", () => {
		const station = new StewardStation({ host: makeFakeHost() });
		station.onTaskDispatched();
		const registered = registerScope(station.ledger, {
			task: "check",
			name: "Check",
			role: "scout",
		});
		station.ledger = registered.ledger;
		const ready = markScopeReady(station.ledger, registered.scopeId, {
			report: "done",
		});
		station.ledger = ready.ledger;
		const gate = station.checkGoalToolCall("complete");
		expect(gate.allowed).toBe(false);
		expect(gate.reason).toContain("reports");
		expect(gate.reason).not.toContain("records");
	});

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
