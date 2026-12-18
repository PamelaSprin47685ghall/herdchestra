// task must not drain ready reports, and Goal park must pin the host
// unexpected-stop detector off while a background wake is armed.
// Adversarial CCT: requirement subsets crossed with ready-report shapes,
// task shapes, invalid batches, and pin toggle sequences.

import { describe, expect, test } from "bun:test";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import { peekReadyReports } from "../../src/core/domain/scope-ledger.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import * as cachePolicy from "../../src/host/cache-policy.mjs";

function makeFakeHost() {
	return {
		tools: {
			listSpecs: () => [
				{ name: "read", description: "read tool", parameters: { type: "object" } },
				{ name: "bash", description: "bash tool", parameters: { type: "object" } },
			],
			execute: async () => ({}),
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
		},
		prefix: {
			capture: (_ctx, live, parkedIds) =>
				createMemoryPointer({ messages: live ?? [], excludeToolCallIds: [...(parkedIds ?? [])] }),
			materialize: (pointer) => (pointer?.kind === "memory" ? pointer.messages : []),
		},
		report: { record: () => {} },
	};
}

function makeStation(launched) {
	return new StewardStation({
		host: makeFakeHost(),
		onLaunchQa: (spec) => launched.push(spec),
	});
}

function plainOutcome(marker) {
	return { report: marker, failed: false };
}

function transplantOutcome(marker, workText) {
	return {
		report: marker,
		failed: false,
		transplantMessages: [
			{ role: "assistant", content: [{ type: "text", text: workText }], stopReason: "stop", timestamp: 42 },
		],
	};
}

const REQUIRED_SYNC = Object.freeze({ agent: "devops", name: "foreground", task: "foreground work", solutionSpace: "" });

// The task contract requires sync; tests that need MAIN/dispatch mode dispatch
// a mixed batch and immediately yield the foreground sync role while workers run.
function beginMixed(station, args, ctx = {}, options = {}) {
	const verdict = station.beginTask({ ...args, sync: { ...REQUIRED_SYNC } }, ctx, options);
	if (verdict.kind === "mixed") station.commitYield({ data: {} }, ctx);
	return verdict;
}

// Seed a station whose ledger holds exactly the given settled ready reports.
function seedReady(station, outcomes) {
	const ids = [];
	outcomes.forEach((outcome, index) => {
		const verdict = beginMixed(
			station,
			{ context: "", async: [{ agent: "qa", name: `seed${index}`, task: `seed task ${index}`, solutionSpace: "" }] },
			{},
			{ callId: `seed-${index}` },
		);
		expect(verdict.kind).toBe("mixed");
		ids.push(verdict.scopeId);
	});
	ids.forEach((scopeId, index) => {
		const settled = station.settleQaResult(scopeId, outcomes[index]);
		expect(settled.ok).toBe(true);
	});
	return ids;
}

const READY_VARIANTS = [
	{
		name: "single plain report",
		outcomes: [plainOutcome("REPORT_ALPHA")],
		markers: ["REPORT_ALPHA"],
		hasTransplant: false,
	},
	{
		name: "single transplant report",
		outcomes: [transplantOutcome("REPORT_BETA", "beta work text")],
		markers: ["REPORT_BETA"],
		hasTransplant: true,
	},
	{
		name: "two plain reports",
		outcomes: [plainOutcome("REPORT_ONE"), plainOutcome("REPORT_TWO")],
		markers: ["REPORT_ONE", "REPORT_TWO"],
		hasTransplant: false,
	},
	{
		name: "plain plus transplant report",
		outcomes: [plainOutcome("REPORT_M1"), transplantOutcome("REPORT_M2", "m2 work text")],
		markers: ["REPORT_M1", "REPORT_M2"],
		hasTransplant: true,
	},
];

const TASK_SHAPES = [
	{
		name: "sync only",
		expectedKind: "sync",
		asyncCount: 0,
		args: () => ({
			context: "",
			sync: { agent: "devops", name: "fg", task: "fg work", solutionSpace: "" },
		}),
	},
	{
		name: "sync plus empty async",
		expectedKind: "sync",
		asyncCount: 0,
		args: () => ({
			context: "",
			sync: { agent: "devops", name: "fg", task: "fg work", solutionSpace: "" },
			async: [],
		}),
	},
	{
		name: "sync plus async mixed",
		expectedKind: "mixed",
		asyncCount: 1,
		args: () => ({
			context: "",
			sync: { agent: "qa", name: "fgq", task: "fg work", solutionSpace: "" },
			async: [{ agent: "scout", name: "bg", task: "bg work", solutionSpace: "" }],
		}),
	},
];

describe("task dispatch never drains ready reports (CCT: ready shape x task shape)", () => {
	for (const variant of READY_VARIANTS) {
		for (const shape of TASK_SHAPES) {
			test(`${variant.name} + ${shape.name}: dispatches normally and leaves ready reports untouched`, () => {
				const launched = [];
				const station = makeStation(launched);
				seedReady(station, variant.outcomes);

				const before = station.workSummary();
				expect(before).toEqual({ runningCount: 0, readyCount: variant.outcomes.length });
				const launchedBefore = launched.length;
				const orderBefore = station.ledger.order.length;

				const verdict = station.beginTask(shape.args(), {}, { callId: "probe-task" });

				// The dispatch itself must happen; drain interception is stripped.
				expect(verdict.kind).not.toBe("drain");
				expect(verdict.kind).toBe(shape.expectedKind);
				expect(launched.length).toBe(launchedBefore + shape.asyncCount);
				expect(station.ledger.order.length).toBe(orderBefore + shape.asyncCount);
				for (const marker of variant.markers) {
					expect(verdict.result.content[0].text).not.toContain(marker);
				}

				// Ready reports survive the dispatch byte-for-byte.
				const after = station.workSummary();
				expect(after.readyCount).toBe(before.readyCount);
				expect(after.runningCount).toBe(before.runningCount + shape.asyncCount);
				const readyEntries = peekReadyReports(station.ledger);
				expect(readyEntries).toHaveLength(variant.outcomes.length);
				readyEntries.forEach((entry, index) => {
					const expected = variant.outcomes[index];
					expect(entry.report).toBe(expected.report);
					if (expected.transplantMessages) {
						expect(entry.transplantMessages).toHaveLength(expected.transplantMessages.length);
						expect(JSON.stringify(entry.transplantMessages)).toContain(
							expected.transplantMessages[0].content[0].text,
						);
					} else {
						expect(entry.transplantMessages).toHaveLength(0);
					}
				});
				if (!variant.hasTransplant) {
					for (const marker of variant.markers) {
						expect(station.peekReadyReportText()).toContain(marker);
					}
				} else {
					expect(station.peekReadyReportText()).toContain("working record");
				}

				// The standard wake/drain path still delivers exactly once.
				const drainedText = station.drainReadyReports({ anchorKind: "user" });
				if (variant.hasTransplant) {
					expect(drainedText).toContain("working record");
					expect(station.transplantsSnapshot().length).toBeGreaterThan(0);
				} else {
					for (const marker of variant.markers) {
						expect(drainedText).toContain(marker);
					}
				}
				expect(peekReadyReports(station.ledger)).toEqual([]);
				expect(station.workSummary().readyCount).toBe(0);
				expect(station.peekReadyReportText()).toBe("");
				expect(station.drainReadyReports()).toBe("");
			});
		}
	}
});

const VALID_ITEM = { agent: "devops", name: "next", task: "next work", solutionSpace: "" };

const INVALID_BATCHES = [
	["unknown top-level field", { context: "", sync: VALID_ITEM, bogus: true }],
	["unknown item field", { context: "", sync: VALID_ITEM, async: [{ ...VALID_ITEM, bogus: 1 }] }],
	["model override on async item", { context: "", sync: VALID_ITEM, async: [{ ...VALID_ITEM, model: "other-model" }] }],
	[
		"thinking override on sync item",
		{ context: "", sync: { agent: "qa", task: "fg work", solutionSpace: "", thinking: "high" } },
	],
	[
		"effort override on sync item",
		{ context: "", sync: { agent: "qa", task: "fg work", solutionSpace: "", effort: "low" } },
	],
	["no sync or async work", { context: "" }],
	["missing sync with async only", { context: "", async: [VALID_ITEM] }],
	["missing sync with empty async array", { context: "", async: [] }],
	["sync is null", { context: "", sync: null }],
	["sync is an array", { context: "", sync: [VALID_ITEM] }],
	["unknown role", { context: "", sync: VALID_ITEM, async: [{ agent: "custom-x", task: "x work", solutionSpace: "" }] }],
];

describe("invalid task batches mutate nothing and consume no ready report", () => {
	for (const [name, args] of INVALID_BATCHES) {
		test(`${name}: error, zero mutation, ready report intact`, () => {
			const launched = [];
			const station = makeStation(launched);
			seedReady(station, [plainOutcome("REPORT_KEEP")]);

			const before = station.workSummary();
			const launchedBefore = launched.length;
			const orderBefore = station.ledger.order.length;
			const modeBefore = station.stewardMode();

			const verdict = station.beginTask(args, {}, { callId: "bad-task" });

			expect(verdict.kind).toBe("error");
			expect(verdict.result.isError).toBe(true);
			expect(launched.length).toBe(launchedBefore);
			expect(station.ledger.order.length).toBe(orderBefore);
			expect(station.workSummary()).toEqual(before);
			expect(station.stewardMode()).toBe(modeBefore);
			expect(station.syncScopeRole()).toBeNull();
			expect(station.peekReadyReportText()).toContain("REPORT_KEEP");
		});
	}
});

describe("Goal completion stays blocked while ready reports are pending", () => {
	test("checkGoalToolCall(complete) rejects with readyCount > 0, allows after delivery", () => {
		const launched = [];
		const station = makeStation(launched);
		station.onOfficialGoalUpdated({ id: "g1", status: "active" }, { enabled: true });
		seedReady(station, [plainOutcome("REPORT_GATE")]);
		expect(station.workSummary().readyCount).toBe(1);

		const blocked = station.checkGoalToolCall("complete", {});
		expect(blocked.allowed).toBe(false);

		// The ready report is still pending after the refused completion.
		expect(station.workSummary().readyCount).toBe(1);
		expect(station.peekReadyReportText()).toContain("REPORT_GATE");

		expect(station.drainReadyReports({ anchorKind: "user" })).toContain("REPORT_GATE");
		const allowed = station.checkGoalToolCall("complete", {});
		expect(allowed.allowed).toBe(true);
	});
});

// -- pinUnexpectedStopDetection ---------------------------------------------

const pinUnexpectedStopDetection = cachePolicy.pinUnexpectedStopDetection;

function makeSettings(rawValue, { failWrites = false } = {}) {
	const settings = {
		writes: [],
		stored: rawValue,
		rawValue(setting) {
			return setting?.id === "features.unexpectedStopDetection" ? settings.stored : undefined;
		},
		writeValue(setting, value, _source) {
			if (failWrites) throw new Error("writeValue unavailable");
			settings.writes.push({ id: setting?.id, value });
			if (setting?.id === "features.unexpectedStopDetection") settings.stored = value;
		},
	};
	return settings;
}

function pinWrites(settings) {
	return settings.writes.filter((w) => String(w.id).includes("unexpectedStopDetection"));
}

function expectPinFn() {
	expect(
		typeof pinUnexpectedStopDetection,
		"src/host/cache-policy.mjs must export pinUnexpectedStopDetection(settings, suppressed)",
	).toBe("function");
}

describe("pinUnexpectedStopDetection toggle contract (CCT subset table)", () => {
	const cases = [
		{
			name: "suppressed writes none and restores captured smart",
			run() {
				expectPinFn();
				const settings = makeSettings("smart");
				expect(pinUnexpectedStopDetection(settings, true)).toBe(true);
				expect(pinWrites(settings).map((w) => w.value)).toEqual(["none"]);
				expect(pinUnexpectedStopDetection(settings, false)).toBe(true);
				expect(pinWrites(settings).map((w) => w.value)).toEqual(["none", "smart"]);
			},
		},
		{
			name: "unset raw value restores as mechanical",
			run() {
				expectPinFn();
				const settings = makeSettings(undefined);
				expect(pinUnexpectedStopDetection(settings, true)).toBe(true);
				expect(pinWrites(settings).map((w) => w.value)).toEqual(["none"]);
				expect(pinUnexpectedStopDetection(settings, false)).toBe(true);
				expect(pinWrites(settings).map((w) => w.value)).toEqual(["none", "mechanical"]);
			},
		},
		{
			name: "never-pinned settings stay untouched on suppressed=false (native transparent)",
			run() {
				expectPinFn();
				const settings = makeSettings("smart");
				pinUnexpectedStopDetection(settings, false);
				expect(pinWrites(settings)).toEqual([]);
				expect(settings.stored).toBe("smart");
			},
		},
		{
			name: "repeated toggles are idempotent (true,true / false,false write once each)",
			run() {
				expectPinFn();
				const settings = makeSettings("smart");
				expect(pinUnexpectedStopDetection(settings, true)).toBe(true);
				expect(pinUnexpectedStopDetection(settings, true)).toBe(true);
				expect(pinWrites(settings).map((w) => w.value)).toEqual(["none"]);
				expect(pinUnexpectedStopDetection(settings, false)).toBe(true);
				expect(pinUnexpectedStopDetection(settings, false)).toBe(true);
				expect(pinWrites(settings).map((w) => w.value)).toEqual(["none", "smart"]);
			},
		},
		{
			name: "two settings instances are isolated through the WeakMap",
			run() {
				expectPinFn();
				const a = makeSettings("smart");
				const b = makeSettings(undefined);
				expect(pinUnexpectedStopDetection(a, true)).toBe(true);
				expect(pinUnexpectedStopDetection(b, true)).toBe(true);
				expect(pinUnexpectedStopDetection(a, false)).toBe(true);
				expect(pinWrites(a).map((w) => w.value)).toEqual(["none", "smart"]);
				expect(pinWrites(b).map((w) => w.value)).toEqual(["none"]);
				expect(pinUnexpectedStopDetection(b, false)).toBe(true);
				expect(pinWrites(b).map((w) => w.value)).toEqual(["none", "mechanical"]);
			},
		},
		{
			name: "missing writeValue returns false and never throws",
			run() {
				expectPinFn();
				const settings = { rawValue: () => "smart" };
				let result;
				expect(() => {
					result = pinUnexpectedStopDetection(settings, true);
				}).not.toThrow();
				expect(result).toBe(false);
				expect(() => pinUnexpectedStopDetection(null, true)).not.toThrow();
				expect(pinUnexpectedStopDetection(null, true)).toBe(false);
			},
		},
		{
			name: "throwing writeValue returns false and never throws",
			run() {
				expectPinFn();
				const settings = makeSettings("smart", { failWrites: true });
				let result;
				expect(() => {
					result = pinUnexpectedStopDetection(settings, true);
				}).not.toThrow();
				expect(result).toBe(false);
			},
		},
		{
			name: "raw mechanical is captured and restored verbatim",
			run() {
				expectPinFn();
				const settings = makeSettings("mechanical");
				expect(pinUnexpectedStopDetection(settings, true)).toBe(true);
				expect(pinUnexpectedStopDetection(settings, false)).toBe(true);
				expect(pinWrites(settings).map((w) => w.value)).toEqual(["none", "mechanical"]);
			},
		},
	];

	for (const entry of cases) {
		test(entry.name, entry.run);
	}
});
