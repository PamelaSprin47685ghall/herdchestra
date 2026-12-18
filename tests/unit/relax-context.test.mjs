import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	RELAX_NONE,
	RELAX_ANNOTATION_SEPARATOR,
	RELAX_REPLACE_PREFIX,
	alignRelaxEntries,
	applyRelax,
	compactRule,
	extractVisibleToolCalls,
	formatRelaxAnnotation,
	formatRelaxReplacement,
	formatRelaxSummary,
	formatVisibleCountNote,
	mergeRelaxRules,
	noneRule,
	normalizeRelaxRule,
	parseRelaxList,
	planPreCompaction,
	planRelax,
	tightestRelaxRule,
} from "../../src/core/domain/relax.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { mergePersistedStateRecords } from "../../src/core/domain/state-delta.mjs";
import { capturePrefixPointer, createPrefixMaterializer } from "../../src/host/prefix-store.mjs";
import { wireExtension } from "../../src/host/wiring.mjs";
import { describeWorkflowCall } from "../../src/shared/tool-view.mjs";

function deepFreeze(value) {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const item of Object.values(value)) deepFreeze(item);
	}
	return value;
}

function makeConversation() {
	return [
		{ role: "user", content: [{ type: "text", text: "Fix parser bug" }], timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "let me inspect" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
			],
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "bash",
			isError: false,
			content: [{ type: "text", text: "HUGE_BASH_LISTING_1".repeat(100) }],
			details: { raw: "big-meta" },
			timestamp: 3,
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: "Checking two files now." },
				{ type: "toolCall", id: "c2", name: "read", arguments: { path: "a.mjs" }, thoughtSignature: "sig-2" },
				{ type: "toolCall", id: "c3", name: "read", arguments: { path: "b.mjs" } },
			],
			stopReason: "toolUse",
			timestamp: 4,
		},
		{
			role: "toolResult",
			toolCallId: "c2",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "LONG_FILE_A".repeat(100) }],
			timestamp: 5,
		},
		{
			role: "toolResult",
			toolCallId: "c3",
			toolName: "read",
			isError: false,
			content: [{ type: "text", text: "LONG_FILE_B".repeat(100) }],
			timestamp: 6,
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: "Applying fix." },
				{ type: "toolCall", id: "c4", name: "edit", arguments: { path: "a.mjs" } },
			],
			stopReason: "toolUse",
			timestamp: 7,
		},
		{
			role: "toolResult",
			toolCallId: "c4",
			toolName: "edit",
			isError: false,
			content: [{ type: "text", text: "Edited a.mjs successfully." }],
			timestamp: 8,
		},
	];
}

describe("relax domain: first-delimiter single-line parsing, none/compact ADT, alignment, monotonic merge, and projection", () => {
	test("parseRelaxList splits at the first delimiter, accepts only none/compact rules, and ignores bare notes", () => {
		const ol = [
			"```",
			"// retention plan",
			"1. bash, none",
			"2) `read`: compact 0.2 a.mjs:10-20, exports parse() -> throws ParseError | ok",
			"[3] ast-grep -> compact 0.9 kept tooling note",
			"- server:tool: compact 0.4 3 hits in src/a.ts:10, all safe",
			"#4. mcp_ide-tools_read，compact 0.1 核心逻辑在 40-80 行，无副作用",
			"5. edit() compact 0.8 edited a.mjs",
			"6. grep, NONE",
			"7. read, bare note without importance",
			"8. bash, compact 2 out of range note",
			"9. bash, compact 0.3",
			"10. read — compact 0.6 exports Foo, Bar",
			"11. bash, action",
			"12. bash, ",
			"some unrelated commentary line without delimiter",
			"Read the remaining files, carefully.",
			"```",
		].join("\n");

		const parsed = parseRelaxList(ol);
		expect(parsed.ok).toBe(true);
		expect(parsed.entries.map((e) => ({ ordinal: e.ordinal, tool: e.tool, rule: e.rule }))).toEqual([
			{ ordinal: 1, tool: "bash", rule: RELAX_NONE },
			{ ordinal: 2, tool: "read", rule: compactRule(0.2, "a.mjs:10-20, exports parse() -> throws ParseError | ok") },
			{ ordinal: 3, tool: "ast-grep", rule: compactRule(0.9, "kept tooling note") },
			{ ordinal: null, tool: "server:tool", rule: compactRule(0.4, "3 hits in src/a.ts:10, all safe") },
			{ ordinal: 4, tool: "mcp_ide-tools_read", rule: compactRule(0.1, "核心逻辑在 40-80 行，无副作用") },
			{ ordinal: 5, tool: "edit", rule: compactRule(0.8, "edited a.mjs") },
			{ ordinal: 6, tool: "grep", rule: RELAX_NONE },
			{ ordinal: 8, tool: "bash", rule: { kind: "compact", rank: 2, note: "out of range note" } },
			{ ordinal: 10, tool: "read", rule: compactRule(0.6, "exports Foo, Bar") },
		]);
		expect(parsed.ignoredLines).toEqual([
			"7. read, bare note without importance",
			"9. bash, compact 0.3",
			"11. bash, action",
			"12. bash,",
			"some unrelated commentary line without delimiter",
			"Read the remaining files, carefully.",
		]);

		// Empty, fence-only, delimiter-with-empty-value, and multiline direct rules fail cleanly.
		expect(parseRelaxList("").ok).toBe(false);
		expect(parseRelaxList("   \n```\n```\n").ok).toBe(false);
		expect(parseRelaxList("1. bash,   ").ok).toBe(false);
		expect(parseRelaxList("1. bash").ok).toBe(false);
		expect(normalizeRelaxRule("line 1\nline 2")).toBeNull();
		expect(normalizeRelaxRule("line 1\rline 2")).toBeNull();
		expect(normalizeRelaxRule("FULL")).toBeNull();
		expect(normalizeRelaxRule("bare note")).toBeNull();
		expect(normalizeRelaxRule("none")).toEqual(RELAX_NONE);
		expect(normalizeRelaxRule("NONE")).toEqual(RELAX_NONE);
		expect(normalizeRelaxRule("compact 0.25 note")).toEqual(compactRule(0.25, "note"));
		expect(normalizeRelaxRule({ kind: "compact", importance: 2, note: "clamped" })).toEqual(compactRule(1, "clamped"));

		// Multiline continuation text in `ol` never leaks into the previous entry's single-line replacement.
		const multi = parseRelaxList("1. read, compact 0.3 first line only\ncontinuation text\n2. bash, none");
		expect(multi.ok).toBe(true);
		expect(multi.entries.map((e) => ({ tool: e.tool, rule: e.rule }))).toEqual([
			{ tool: "read", rule: compactRule(0.3, "first line only") },
			{ tool: "bash", rule: RELAX_NONE },
		]);
		expect(multi.ignoredLines).toEqual(["continuation text"]);
	});

	test("alignRelaxEntries aligns by minimum edit distance with ordinal tie-breaking and zero wrong-tool corruption", () => {
		const real = [
			{ id: "c1", name: "bash" },
			{ id: "c2", name: "read" },
			{ id: "c3", name: "read" },
			{ id: "c4", name: "edit" },
		];

		// Case 1: exact match
		const exact = alignRelaxEntries(
			real,
			parseRelaxList("1. bash, none\n2. read, compact 0.3 exports Foo\n3. read, compact 0.9 second read note\n4. edit, compact 0.5 updated a.mjs").entries,
		);
		expect(exact.editDistance).toBe(0);
		expect(exact.matched).toBe(4);
		expect(exact.counts).toEqual({ none: 1, compact: 3, keep: 0 });
		expect(exact.incomingRules).toEqual({
			c1: noneRule(),
			c2: compactRule(0.3, "exports Foo"),
			c3: compactRule(0.9, "second read note"),
			c4: compactRule(0.5, "updated a.mjs"),
		});

		// Case 2: LLM omits middle call (c2) and keeps ordinal 3 on second read -> aligns to c3, c2 unlisted (kept)
		const omitted = alignRelaxEntries(
			real,
			parseRelaxList("1. bash, none\n3. read, compact 0.4 exports Bar").entries,
		);
		expect(omitted.editDistance).toBe(2);
		expect(omitted.matched).toBe(2);
		expect(omitted.unmatchedReal).toBe(2);
		expect(omitted.incomingRules).toEqual({ c1: noneRule(), c3: compactRule(0.4, "exports Bar") });

		// Case 3: LLM hallucinates an extra call (`2. grep`) & misnames `edit` as `write` ->
		// ordinal 3 (`3. read, compact ...`) aligns precisely to index 2 (c3) and never corrupts c4 (edit).
		const noisy = alignRelaxEntries(
			real,
			parseRelaxList("1. bash, none\n2. grep, none\n3. read, compact 0.5 summary for b.mjs\n4. write, none").entries,
		);
		expect(noisy.incomingRules).toEqual({ c1: noneRule(), c3: compactRule(0.5, "summary for b.mjs") });
		expect(noisy.incomingRules.c4).toBeUndefined();
		expect(noisy.droppedEntries).toBe(2);

		// Case 4: repeated identical tool calls disambiguated by explicit ordinal (`2. read, none` hits second read)
		const repeated = [
			{ id: "r1", name: "read" },
			{ id: "r2", name: "read" },
			{ id: "r3", name: "read" },
		];
		const secondOnly = alignRelaxEntries(repeated, parseRelaxList("2. read, none").entries);
		expect(secondOnly.editDistance).toBe(2);
		expect(secondOnly.incomingRules).toEqual({ r2: noneRule() });
	});

	test("tightestRelaxRule and mergeRelaxRules merge monotonically: none absorbs, compact takes min importance + newer note", () => {
		const N = noneRule();
		const C = (importance, note, applied = false) => compactRule(importance, note, applied);
		const matrix = [
			[N, N, N],
			[N, C(0.2, "summary B"), N],
			[N, undefined, N],
			[C(0.2, "summary A"), N, N],
			[C(0.8, "summary A"), C(0.3, "summary B"), C(0.3, "summary B")],
			[C(0.3, "summary A"), C(0.8, "summary B"), C(0.3, "summary B")],
			[undefined, N, N],
			[undefined, C(0.5, "summary B"), C(0.5, "summary B")],
			[undefined, undefined, null],
			[C(0.5, "a", true), C(0.9, "b"), C(0.5, "b", true)],
			[C(0.9, "a"), C(0.5, "b", true), C(0.5, "b", true)],
		];
		for (const [a, b, expected] of matrix) {
			expect(tightestRelaxRule(a, b)).toEqual(expected);
		}

		// Multi-relax history: none absorbs later rules; compact keeps the
		// lower importance while the newer note refines the summary.
		const r1 = mergeRelaxRules({}, { c1: noneRule(), c2: compactRule(0.8, "v1 summary") });
		expect(r1).toEqual({ c1: noneRule(), c2: compactRule(0.8, "v1 summary") });
		const r2 = mergeRelaxRules(r1, { c1: compactRule(0.1, "try unhide"), c2: compactRule(0.3, "v2 summary"), c3: compactRule(0.5, "c3 note") });
		expect(r2).toEqual({ c1: noneRule(), c2: compactRule(0.3, "v2 summary"), c3: compactRule(0.5, "c3 note") });
		const r3 = mergeRelaxRules(r2, { c2: compactRule(0.9, "v3 looser importance") });
		expect(r3).toEqual({ c1: noneRule(), c2: compactRule(0.3, "v3 looser importance"), c3: compactRule(0.5, "c3 note") });
		const r4 = mergeRelaxRules(r3, { c2: noneRule() });
		expect(r4).toEqual({ c1: noneRule(), c2: noneRule(), c3: compactRule(0.5, "c3 note") });
	});

	test("applyRelax is strictly non-destructive, idempotent, drops empty assistants, and formats replacements with REPLACED BY RELAX -- prefix", () => {
		const original = deepFreeze(makeConversation());
		const rules = {
			c1: noneRule(),
			c2: compactRule(0.3, "a.mjs defines parse() and validate()", true),
			c3: noneRule(),
			c4: noneRule(),
		};

		const view = applyRelax(original, rules);

		// 1. Original array and frozen messages remain untouched; unchanged user message preserves reference identity.
		expect(view[0]).toBe(original[0]);
		// 2. c1 (sole toolCall + thinking only, no visible text) -> both assistant turn and toolResult removed completely.
		expect(view.some((m) => m.role === "toolResult" && m.toolCallId === "c1")).toBe(false);
		expect(view.some((m) => m.timestamp === 2)).toBe(false);
		// 3. c2 kept with custom replacement prefixed by `REPLACED BY RELAX -- `;
		//    c3 removed from same parallel assistant turn without disturbing c2.
		const multiAssistant = view.find((m) => m.timestamp === 4);
		expect(multiAssistant.content.filter((p) => p.type === "toolCall").map((p) => p.id)).toEqual(["c2"]);
		expect(multiAssistant.content.find((p) => p.id === "c2").thoughtSignature).toBe("sig-2");
		expect(multiAssistant.stopReason).toBe("toolUse");
		const c2Result = view.find((m) => m.role === "toolResult" && m.toolCallId === "c2");
		expect(c2Result).toEqual({
			role: "toolResult",
			toolCallId: "c2",
			toolName: "read",
			isError: false,
			timestamp: 5,
			content: [{ type: "text", text: `${RELAX_REPLACE_PREFIX}a.mjs defines parse() and validate()` }],
		});
		expect(c2Result.content[0].text).toBe(formatRelaxReplacement("a.mjs defines parse() and validate()"));
		expect(view.some((m) => m.role === "toolResult" && m.toolCallId === "c3")).toBe(false);
		// 4. c4 had non-empty assistant text + sole toolCall -> text preserved, toolCall removed, stopReason normalized to "stop".
		const textAssistant = view.find((m) => m.timestamp === 7);
		expect(textAssistant.content).toEqual([{ type: "text", text: "Applying fix." }]);
		expect(textAssistant.stopReason).toBe("stop");
		expect(view.some((m) => m.role === "toolResult" && m.toolCallId === "c4")).toBe(false);
		// 5. Idempotence & reference identity on re-application
		const again = applyRelax(view, rules);
		expect(again).toBe(view);
	});

	test("extractVisibleToolCalls hides already-none calls so subsequent relax aligns cleanly against current visible view", () => {
		const msgs = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "g1", name: "grep", arguments: { pattern: "old" } },
					{ type: "toolCall", id: "g2", name: "grep", arguments: { pattern: "new" } },
				],
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "rx1", name: "break", arguments: { relax: "..." } }],
			},
		];
		// g1 was hidden by an earlier relax; rx1 is the current in-flight relax call in its own turn.
		// Only tool calls from turns before the current one are numbered.
		const visible = extractVisibleToolCalls(msgs, { g1: noneRule() }, [], { currentCallId: "rx1" });
		expect(visible).toEqual([{ id: "g2", name: "grep" }]);

		// excludeCallIds-only callers keep working: rx1 dropped by id, g1 stays hidden by none.
		expect(extractVisibleToolCalls(msgs, { g1: noneRule() }, new Set(["rx1"]))).toEqual([{ id: "g2", name: "grep" }]);

		// Model writes `1. grep, compact 0.4 ...` referring to the only visible grep -> hits g2, not hidden g1.
		const aligned = alignRelaxEntries(visible, parseRelaxList("1. grep, compact 0.4 2 matches in engine.mjs").entries);
		expect(aligned.incomingRules).toEqual({ g2: compactRule(0.4, "2 matches in engine.mjs") });
	});

	test("extractVisibleToolCalls truncates the entire current assistant turn (siblings + itself) and matches outer#inner", () => {
		const prior = {
			role: "assistant",
			content: [{ type: "toolCall", id: "p1", name: "bash", arguments: {} }],
		};
		const cases = [
			{
				name: "same-turn [read, yield]: sibling read is model-invisible",
				currentCallId: "wholeYield",
				turn: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "sameRead", name: "read", arguments: {} },
						{ type: "toolCall", id: "wholeYield", name: "yield", arguments: { relax: "1. bash, none" } },
					],
				},
			},
			{
				name: "eval-wrapped outer#inner truncates the outer call's turn",
				currentCallId: "outerEval#innerYield",
				turn: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "sameRead2", name: "read", arguments: {} },
						{ type: "toolCall", id: "outerEval", name: "eval", arguments: {} },
					],
				},
			},
		];
		for (const { name, currentCallId, turn } of cases) {
			const msgs = [prior, turn];
			expect(extractVisibleToolCalls(msgs, {}, [], { currentCallId }), name).toEqual([
				{ id: "p1", name: "bash" },
			]);
			// Whole-turn truncation is all-or-nothing: with no currentCallId the same turn would count.
			expect(extractVisibleToolCalls(msgs, {}, []), `${name} (no currentCallId)`).toHaveLength(3);
		}
		expect(
			extractVisibleToolCalls([prior], {}, [], { currentCallId: "not-in-history" }),
			"currentCallId not in messages must not truncate history",
		).toEqual([{ id: "p1", name: "bash" }]);
	});

	test("extractVisibleToolCalls treats history-invisible messages as naturally invisible (no number, no match)", () => {
		const call = (id, name) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] });
		const summary = (role) => ({ role, summary: "earlier work", timestamp: 99 });
		const cases = [
			{
				name: "excludeFromContext=true takes no number",
				messages: [call("before", "bash"), { ...call("hidden", "read"), excludeFromContext: true }, call("after", "edit")],
				expected: ["before", "after"],
			},
			{
				name: "compactionSummary hides everything before it",
				messages: [call("before", "bash"), summary("compactionSummary"), call("kept", "read")],
				expected: ["kept"],
			},
			{
				name: "latest compactionSummary wins",
				messages: [
					call("old", "bash"),
					summary("compactionSummary"),
					call("mid", "read"),
					summary("compactionSummary"),
					call("kept", "edit"),
				],
				expected: ["kept"],
			},
			{
				name: "branchSummary does not truncate its parent branch",
				messages: [call("parent", "bash"), summary("branchSummary"), call("child", "read")],
				expected: ["parent", "child"],
			},
			{
				name: "parked goal (stewardPark result) is invisible",
				messages: [
					{
						role: "assistant",
						content: [{ type: "toolCall", id: "goal1", name: "goal", arguments: {} }],
					},
					{
						role: "toolResult",
						toolCallId: "goal1",
						toolName: "goal",
						content: [{ type: "text", text: "parked" }],
						details: { stewardPark: true },
					},
					call("afterPark", "read"),
				],
				expected: ["afterPark"],
			},
		];
		for (const { name, messages, expected } of cases) {
			expect(extractVisibleToolCalls(messages, {}, []).map((c) => c.id), name).toEqual(expected);
		}
		// Already-none calls take no number either (renumbering proof via planRelax ordinal below).
		expect(
			extractVisibleToolCalls([call("none1", "grep"), call("live", "grep")], { none1: noneRule() }, []).map((c) => c.id),
		).toEqual(["live"]);
	});

	test("already-replaced calls stay visible and keep their number; unlisted keeps the current replacement", () => {
		const msgs = [
			{ role: "assistant", content: [{ type: "toolCall", id: "q1", name: "read", arguments: { path: "a.mjs" } }] },
			{
				role: "toolResult",
				toolCallId: "q1",
				toolName: "read",
				content: [{ type: "text", text: formatRelaxReplacement("old summary") }],
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "yieldNow", name: "yield", arguments: { relax: "..." } }],
			},
		];
		const appliedOld = compactRule(0.4, "old summary", true);
		expect(extractVisibleToolCalls(msgs, { q1: appliedOld }, [], { currentCallId: "yieldNow" })).toEqual([
			{ id: "q1", name: "read" },
		]);

		// Leaving the call unlisted keeps the existing applied replacement, never raw output.
		const keepPlan = planRelax("2. grep, compact 0.9 unrelated tail", {
			messages: msgs,
			existingRules: { q1: appliedOld },
			currentCallId: "yieldNow",
		});
		expect(keepPlan.ok).toBe(true);
		expect(keepPlan.visibleCalls).toEqual([{ id: "q1", name: "read" }]);
		expect(keepPlan.relaxRules).toEqual({ q1: appliedOld });
		const projected = applyRelax(msgs, keepPlan.relaxRules).find((m) => m.role === "toolResult" && m.toolCallId === "q1");
		expect(projected.content[0].text).toBe("REPLACED BY RELAX -- old summary");

		// A newer compact refines the note (applied stays applied); none hides the call entirely.
		const refined = planRelax("1. read, compact 0.3 tighter summary", {
			messages: msgs,
			existingRules: { q1: appliedOld },
			currentCallId: "yieldNow",
		});
		expect(refined.relaxRules).toEqual({ q1: compactRule(0.3, "tighter summary", true) });
		const hidden = planRelax("1. read, none", {
			messages: msgs,
			existingRules: { q1: appliedOld },
			currentCallId: "yieldNow",
		});
		expect(hidden.relaxRules).toEqual({ q1: noneRule() });
	});
});

describe("relax integration: unified break({ relax }) across all contexts, persistence, and async sub-session prefix inheritance", () => {
	test("yield tool schema exposes relax + native structured fields in every context and Web workflow card reflects it", () => {
		expect(stewardControlSpecs.relax).toBeUndefined();
		expect(stewardControlSpecs.break).toBeUndefined();
		expect(stewardControlSpecs.yield.parameters.additionalProperties).toBe(false);
		expect(stewardControlSpecs.yield.parameters.required).toEqual(["data", "error", "key", "relax"]);
		expect(Object.keys(stewardControlSpecs.yield.parameters.properties).sort()).toEqual([
			"data",
			"error",
			"key",
			"relax",
		]);
		const relaxParam = stewardControlSpecs.yield.parameters.properties.relax;
		expect(relaxParam.type).toBe("string");
		expect(relaxParam.description).toContain("none");
		expect(relaxParam.description).toContain("compact");
		expect(relaxParam.description).toContain(RELAX_REPLACE_PREFIX);
		expect(relaxParam.description).toContain("Single-line-per-entry numbered list");
		// 说的==做的：schema 必须明说编号范围与已替换语义，缺一即 RED。
		expect(relaxParam.description).toMatch(/before (?:this|the) (?:call|yield)/i);
		expect(relaxParam.description).toMatch(/invisible[^.]*?(?:no number|take no number|not numbered)/i);
		expect(relaxParam.description).toMatch(/already replaced[^.]*?(?:still visible|keeps? (?:its|that) number)/i);
		expect(relaxParam.description).toMatch(/without restoring dropped raw output/i);
		expect(relaxParam.description).toMatch(/same[- ]turn/i);
		expect(stewardControlSpecs.yield.description).not.toContain("report");
		expect(stewardControlSpecs.yield.description).not.toContain("next");

		const hostTools = ["read", "write", "bash", "goal"];
		for (const [mode, role] of [
			["native", "qa"],
			["dispatch", "steward"],
			["worker", "steward"],
			["worker", "qa"],
			["worker", "devops"],
		]) {
			const projected = projectCapabilities({ stewardMode: mode, workerRole: role, hostToolNames: hostTools }).tools;
			expect(projected).toContain("yield");
			expect(projected).not.toContain("break");
			expect(projected).not.toContain("relax");
		}

		const card = describeWorkflowCall(
			"yield",
			{ relax: "1. bash, none\n2. read, compact 0.3 exports Foo" },
			"Relaxed 2/2",
		);
		expect(card).toEqual({
			kind: "workflow",
			action: "yield",
			relax: "1. bash, none\n2. read, compact 0.3 exports Foo",
			title: "yield · 2 项",
			summary: "Relaxed 2/2",
			result: "Relaxed 2/2",
		});
	});

	test("break applies relax in native, dispatch, sync scope, and worker contexts while persisting and propagating to disk-inherited sub-sessions", async () => {
		const dir = mkdtempSync(join(tmpdir(), "herd-relax-prefix-"));
		try {
			const messages = makeConversation();
			const sessionFile = join(dir, "main.jsonl");
			const jsonlLines = [
				JSON.stringify({ type: "session", version: 3, id: "sess-main", timestamp: "2026-12-09T00:00:00Z", cwd: dir }),
				...messages.map((msg, idx) =>
					JSON.stringify({
						type: "message",
						id: `m${idx + 1}`,
						parentId: idx === 0 ? null : `m${idx}`,
						timestamp: `2026-12-09T00:00:0${idx}Z`,
						message: msg,
					}),
				),
			].join("\n") + "\n";
			writeFileSync(sessionFile, jsonlLines, "utf8");
			const rawDiskBefore = readFileSync(sessionFile, "utf8");

			const persistedRecords = [];
			const fakeManager = {
				getSessionFile: () => sessionFile,
				getLeafId: () => `m${messages.length}`,
				getCwd: () => dir,
				buildSessionContext: () => ({ messages }),
				flushSync: () => {},
			};
			const materializer = createPrefixMaterializer();

			const capturedPointers = [];
			const host = {
				tools: { listSpecs: () => [{ name: "read" }, { name: "write" }, { name: "bash" }] },
				session: {
					isReadOnlySubagent: () => false,
					agentIdOf: (ctx) => ctx?.agent?.id ?? null,
					sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
					messagesOf: () => messages,
				},
				prefix: {
					capture: (ctx, live, parkedIds, relaxRules) =>
						capturePrefixPointer(ctx.sessionManager, live, parkedIds, relaxRules),
					materialize: materializer.materialize,
				},
				report: { record: () => {} },
			};

			const ctx = { sessionManager: fakeManager, agent: { id: "Main" } };
			const station = new StewardStation({
				host,
				onPersist: (record) => {
					persistedRecords.push(record);
				},
				onPrefixCaptured: (caps) => capturedPointers.push(...caps),
			});

			// 1. break in NATIVE mode applies relax, stays native, and projects rules through onContext.
			// Visible calls are c1..c4, so the list must carry exactly 4 entries.
			const first = station.commitBreak(
				{ relax: "1. bash, compact 0.2 listed 12 files\n2. read, none\n3. read, compact 0.4 b.mjs exports helper()\n4. edit, compact 0.9 most important here" },
				ctx,
				{ callId: "rx-1" },
			);
			expect(first.ok).toBe(true);
			expect(first.exitedScope).toBe(false);
			expect(station.stewardMode()).toBe("native");
			expect(station.relaxRulesSnapshot()).toEqual({
				c1: compactRule(0.2, "listed 12 files"),
				c2: noneRule(),
				c3: compactRule(0.4, "b.mjs exports helper()"),
				c4: compactRule(0.9, "most important here"),
			});

			// Second break in native tightens c1 -> none, redeclares c3 at higher relative importance, redeclares c4;
			// visible calls exclude c2 (already none), so 1=bash(c1), 2=read(c3), 3=edit(c4).
			const second = station.commitBreak(
				{ relax: "1. bash, none\n2. read, compact 0.9 c3 ranked highest here\n3. edit, compact 0.5 patched a.mjs line 42" },
				ctx,
				{ callId: "rx-2" },
			);
			expect(second.ok).toBe(true);
			expect(second.exitedScope).toBe(false);
			expect(station.stewardMode()).toBe("native");
			expect(station.relaxRulesSnapshot()).toEqual({
				c1: noneRule(),
				c2: noneRule(),
				c3: compactRule(0.4, "c3 ranked highest here"),
				c4: compactRule(0.5, "patched a.mjs line 42"),
			});

			const mainView = station.onContext(messages, ctx).messages;
			expect(readFileSync(sessionFile, "utf8")).toBe(rawDiskBefore);
			expect(mainView.some((m) => m.role === "toolResult" && (m.toolCallId === "c1" || m.toolCallId === "c2"))).toBe(false);
			// Pending compact rules do not touch the view yet; raw results stay verbatim.
			expect(mainView.find((m) => m.role === "toolResult" && m.toolCallId === "c3")?.content[0]?.text).toContain("LONG_FILE_B");
			expect(mainView.find((m) => m.role === "toolResult" && m.toolCallId === "c4")?.content[0]?.text).toBe(
				"Edited a.mjs successfully.",
			);

			// 2. Dispatch an independent async worker after break -> disk prefix pointer inherits relaxRules.
			const asyncStart = station.beginTask({ context: "", async: [{ agent: "qa", name: "check", task: "verify", solutionSpace: "" }] }, ctx);
			expect(asyncStart.kind).toBe("async");
			station.onContext(messages, ctx);
			expect(capturedPointers).toHaveLength(1);
			const pointer = capturedPointers[0].pointer;
			expect(pointer.kind).toBe("disk");
			expect(pointer.relaxRules).toEqual({
				c1: noneRule(),
				c2: noneRule(),
				c3: compactRule(0.4, "c3 ranked highest here"),
				c4: compactRule(0.5, "patched a.mjs line 42"),
			});

			const workerHost = {
				...host,
				session: { ...host.session, messagesOf: () => childOwn },
			};
			const childOwn = [{ role: "user", content: [{ type: "text", text: "QA task" }], timestamp: 99 }];
			const worker = new WorkerStation({
				scopeId: asyncStart.scopeId,
				workerRole: "qa",
				prefixPointer: pointer,
				host: workerHost,
				materializePrefix: materializer.materialize,
			});
			const childView = worker.composeContext(childOwn);
			expect(childView.at(-1)).toBe(childOwn[0]);
			expect(childView.some((m) => m.role === "toolResult" && (m.toolCallId === "c1" || m.toolCallId === "c2"))).toBe(false);
			expect(childView.find((m) => m.role === "toolResult" && m.toolCallId === "c3")?.content[0]?.text).toContain("LONG_FILE_B");
			expect(childView.find((m) => m.role === "toolResult" && m.toolCallId === "c4")?.content[0]?.text).toBe(
				"Edited a.mjs successfully.",
			);

			// Worker break aligns against full composed context (parent prefix c3/c4 + own calls) and tightens c3 -> none!
			// Composed visible calls are c3,c4 (c1/c2 already none), so exactly 2 entries.
			expect(worker.commitBreak({}, ctx).ok).toBe(false);
			expect(worker.hasDelivered()).toBe(false);
			const workerBreak = worker.commitBreak({ relax: "1. read, none\n2. edit, compact 0.5 patched a.mjs line 42" }, ctx);
			expect(workerBreak.ok).toBe(true);
			expect(workerBreak.result.details.stopLoop).toBe(true);
			expect(worker.hasDelivered()).toBe(true);
			expect(worker.relaxRulesSnapshot()).toEqual({
				c1: noneRule(),
				c2: noneRule(),
				c3: noneRule(),
				c4: compactRule(0.5, "patched a.mjs line 42"),
			});

			// 3. Reloading from persisted snapshot restores relax rules faithfully.
			//    onPersist now receives checkpoint/delta records (state-delta.mjs);
			//    the journal fold (mergePersistedStateRecords) is the restore input.
			const restored = new StewardStation({
				host,
				restoredState: mergePersistedStateRecords(persistedRecords),
			});
			expect(restored.relaxRulesSnapshot()).toEqual({
				c1: noneRule(),
				c2: noneRule(),
				c3: compactRule(0.4, "c3 ranked highest here"),
				c4: compactRule(0.5, "patched a.mjs line 42"),
			});

			// 4. Settling worker intersects its tighter rules into main on drain!
			station.settleQaResult(asyncStart.scopeId, {
				report: "checked",
				relaxRules: worker.relaxRulesSnapshot(),
				transplantMessages: [],
				failed: false,
			});
			station.drainReadyReports();
			expect(station.relaxRulesSnapshot()).toEqual({
				c1: noneRule(),
				c2: noneRule(),
				c3: noneRule(),
				c4: compactRule(0.5, "patched a.mjs line 42"),
			});

			// 5. Outer dispatch break applies relax without changing the outer phase.
			const dispatchRelax = station.commitBreak({ relax: "1. edit, none" }, ctx);
			expect(dispatchRelax.ok).toBe(true);
			expect(dispatchRelax.exitedScope).toBe(false);
			expect(station.stewardMode()).toBe("dispatch");
			expect(station.relaxRulesSnapshot().c4).toEqual(noneRule());
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("wireExtension registers only break (with required relax), executes it in every context, and never registers relax", async () => {
		const messages = makeConversation();
		const registeredTools = new Map();
		const fakeSession = {
			agent: {
				id: "Main",
				state: { messages, tools: [] },
			},
			sessionManager: {
				getSessionId: () => "sess-wire-relax",
				getCwd: () => "/repo",
				getBranch: () => [],
				appendCustomEntry: () => {},
			},
		};
		const fakePi = {
			on: () => {},
			registerTool: (tool) => registeredTools.set(tool.name, tool),
			registerCommand: () => {},
		};

		const engine = wireExtension(fakePi, {});
		expect(registeredTools.has("relax")).toBe(false);
		expect(registeredTools.has("todo")).toBe(false);
		expect(registeredTools.has("break")).toBe(false);
		expect(registeredTools.has("task")).toBe(true);
		expect(registeredTools.has("yield")).toBe(true);
		const taskTool = registeredTools.get("task");
		const breakTool = registeredTools.get("yield");
		expect(Object.keys(breakTool.parameters.properties).sort()).toEqual(["data", "error", "key", "relax"]);
		fakeSession.agent.state.tools = [taskTool, breakTool];

		const ctx = {
			session: fakeSession,
			sessionManager: fakeSession.sessionManager,
			agent: { id: "Main" },
		};

		const res = await breakTool.execute(
			"call-rx",
			{ data: null, error: null, key: null, relax: "1. bash, none\n2. read, compact 0.3 a.mjs defines Foo, Bar\n3. read, compact 0.9 second read ranked highest\n4. edit, compact 0.9 edit ranked highest" },
			undefined,
			undefined,
			ctx,
		);
		expect(res.isError).toBeUndefined();
		expect(res.details.result.matched).toBe(4);
		expect(res.details.result.counts).toEqual({ none: 1, compact: 3, keep: 0 });
		expect(res.details.result.active).toEqual({ none: 1, compact: 3, compactApplied: 0 });

		const projected = engine.station(ctx).onContext(messages, ctx).messages;
		expect(projected.some((m) => m.role === "toolResult" && m.toolCallId === "c1")).toBe(false);
		// Pending compact keeps the raw result until pre-compaction activation.
		expect(projected.find((m) => m.role === "toolResult" && m.toolCallId === "c2")?.content[0]?.text).toContain("LONG_FILE_A");

		// Missing required fields are rejected without side effects.
		const missing = await breakTool.execute("call-bad", {}, undefined, undefined, ctx);
		expect(missing.isError).toBe(true);
		expect(missing.details.code).toBe("INVALID_YIELD");

		// Dispatch async subscope -> main stays in dispatch; yield applies relax without changing mode.
		// Visible after first yield: c2,c3,c4 (c1 already none) — exactly 3 entries.
		await taskTool.execute("t1", { context: "", async: [{ agent: "scout", task: "recon", solutionSpace: "" }] }, undefined, undefined, ctx);
		expect(engine.station(ctx).stewardMode()).toBe("dispatch");
		const inDispatch = await breakTool.execute(
			"b1",
			{ data: null, error: null, key: null, relax: "1. read, none\n2. read, compact 0.9 ranked highest\n3. edit, compact 0.9 ranked highest" },
			undefined,
			undefined,
			ctx,
		);
		expect(inDispatch.isError).toBeUndefined();
		expect(engine.station(ctx).stewardMode()).toBe("dispatch");

		// Visible after b1: c3,c4 (c2 now none) — exactly 2 entries.
		const outside = await breakTool.execute(
			"b2",
			{ data: null, error: null, key: null, relax: "1. read, none\n2. edit, compact 0.9 ranked highest" },
			undefined,
			undefined,
			ctx,
		);
		expect(outside.isError).toBeUndefined();
		expect(engine.station(ctx).stewardMode()).toBe("dispatch");

		// Handoff starts a fresh session without inheriting stale call-id rules.
		engine.station(ctx).onSessionSwitch({ reason: "handoff" }, ctx);
		expect(engine.station(ctx).relaxRulesSnapshot()).toEqual({});
	});
});

describe("relax visibility contract: saying == doing across domain and both stations", () => {
	const makeHost = (messages) => ({
		tools: { listSpecs: () => [{ name: "read" }, { name: "bash" }, { name: "yield" }] },
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
			messagesOf: () => messages,
		},
		report: { record: () => {} },
	});
	const ctx = { agent: { id: "Main" } };

	test("StewardStation.commitBreak excludes same-turn [read, yield] siblings and eval outer#inner from visibleCalls", () => {
		const prior = { role: "assistant", content: [{ type: "toolCall", id: "p1", name: "bash", arguments: {} }] };
		const sameTurn = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "sibRead", name: "read", arguments: {} },
				{ type: "toolCall", id: "yieldNow", name: "yield", arguments: { relax: "1. bash, none" } },
			],
		};
		const station = new StewardStation({ host: makeHost([prior, sameTurn]) });
		const verdict = station.commitBreak({ relax: "1. bash, none" }, ctx, { callId: "yieldNow" });
		expect(verdict.ok).toBe(true);
		// 仅编号本轮之前可见调用: visible=1(p1)，同轮 read/yield 不占号、不被匹配。
		expect(verdict.result?.details?.result?.visibleCalls).toBe(1);
		expect(verdict.aligned?.incomingRules).toEqual({ p1: noneRule() });
		expect(station.relaxRulesSnapshot()).toEqual({ p1: noneRule() });
		expect(verdict.result?.content?.[0]?.text).toMatch(/1\/1 .*visible before (?:this|the) (?:call|yield)/i);

		// eval 包装 outer#inner: 截断 outer 所在整轮。
		const evalTurn = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "sibRead2", name: "read", arguments: {} },
				{ type: "toolCall", id: "outerEval", name: "eval", arguments: {} },
			],
		};
		const station2 = new StewardStation({ host: makeHost([prior, evalTurn]) });
		const verdict2 = station2.commitBreak({ relax: "1. bash, none" }, ctx, { callId: "outerEval#innerYield" });
		expect(verdict2.ok).toBe(true);
		expect(verdict2.result?.details?.result?.visibleCalls).toBe(1);
		expect(station2.relaxRulesSnapshot()).toEqual({ p1: noneRule() });
	});

	test("WorkerStation.commitBreak excludes same-turn siblings and reports visible-before-this-call summary", () => {
		const prior = { role: "assistant", content: [{ type: "toolCall", id: "wp1", name: "bash", arguments: {} }] };
		const sameTurn = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "wsib", name: "read", arguments: {} },
				{ type: "toolCall", id: "wyield", name: "yield", arguments: { relax: "1. bash, none" } },
			],
		};
		const worker = new WorkerStation({
			scopeId: "qa-vis",
			workerRole: "qa",
			host: makeHost([prior, sameTurn]),
		});
		const verdict = worker.commitBreak({ relax: "1. bash, none" }, ctx, { callId: "wyield" });
		expect(verdict.ok).toBe(true);
		expect(verdict.result?.details?.result?.visibleCalls).toBe(1);
		expect(worker.relaxRulesSnapshot()).toEqual({ wp1: noneRule() });
		expect(verdict.result?.content?.map((c) => c.text ?? "").join("\n")).toMatch(/visible before (?:this|the) (?:call|yield)/i);
	});

	test("formatRelaxSummary统一表述为本轮之前可见调用", () => {
		const plan = planRelax("1. read, compact 0.9 kept note", {
			messages: [
				{ role: "assistant", content: [{ type: "toolCall", id: "m1", name: "read", arguments: {} }] },
				{ role: "assistant", content: [{ type: "toolCall", id: "mYield", name: "yield", arguments: {} }] },
			],
			currentCallId: "mYield",
		});
		expect(plan.ok).toBe(true);
		expect(formatRelaxSummary(plan)).toMatch(/1\/1 .*visible before (?:this|the) (?:call|yield)/i);
	});

	test("planPreCompaction activates lowest importance first until below 1/3, else rolls back all", () => {
		const rules = {
			c1: compactRule(0.1, "bash note"),
			c2: compactRule(0.9, "high note"),
			c3: compactRule(0.5, "mid note"),
		};
		const msgs = makeConversation();
		// Window sized so the raw view sits above the 1/3 target and
		// replacing the huge c1 result alone drops it below.
		const ok = planPreCompaction(msgs, rules, { contextWindow: 3000 });
		expect(ok.activated).toBe(true);
		expect(ok.rolledBack).toBe(false);
		expect(ok.afterTokens).toBeLessThan(ok.targetTokens);
		expect(ok.relaxRules.c1.applied).toBe(true);
		expect(ok.relaxRules.c2.applied).toBe(false);
		expect(ok.relaxRules.c3.applied).toBe(false);
		// Tiny window: even replacing everything stays above 1/3 -> full rollback.
		const stuck = planPreCompaction(msgs, rules, { contextWindow: 60 });
		expect(stuck.activated).toBe(false);
		expect(stuck.rolledBack).toBe(true);
		expect(stuck.relaxRules).toEqual(rules);
	});

	test("planRelax rejects wrong counts with RELAX_COUNT_MISMATCH and accepts empty only at zero visible", () => {
		const msgs = makeConversation();
		const tooFew = planRelax("1. bash, none\n2. read, compact 0.3 note", { messages: msgs });
		expect(tooFew.ok).toBe(false);
		expect(tooFew.code).toBe("RELAX_COUNT_MISMATCH");
		expect(tooFew.expected).toBe(4);
		expect(tooFew.actual).toBe(2);
		expect(tooFew.message).toContain("exactly 4");
		const tooMany = planRelax(
			"1. bash, none\n2. read, compact 0.3 a\n3. read, compact 0.3 b\n4. edit, compact 0.3 c\n5. bash, none",
			{ messages: msgs },
		);
		expect(tooMany.ok).toBe(false);
		expect(tooMany.code).toBe("RELAX_COUNT_MISMATCH");
		expect(tooMany.actual).toBe(5);
		const emptyWithVisible = planRelax("", { messages: msgs });
		expect(emptyWithVisible.ok).toBe(false);
		expect(emptyWithVisible.code).toBe("RELAX_COUNT_MISMATCH");
		const emptyZero = planRelax("", { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
		expect(emptyZero.ok).toBe(true);
		expect(emptyZero.relaxRules).toEqual({});
		// Exact count passes and station stays untouched on rejection.
		const exact = planRelax("1. bash, none\n2. read, compact 0.3 a\n3. read, compact 0.3 b\n4. edit, compact 0.9 ranked highest", { messages: msgs });
		expect(exact.ok).toBe(true);
	});

	test("formatRelaxAnnotation separates payload from warning+count with NUL+BOM and states relative importance", () => {
		const note = formatVisibleCountNote(3);
		expect(note).toContain("Visible tool calls before a yield: 3");
		expect(note).toContain("exactly 3 entries");
		expect(note).toContain("relative only");
		expect(note).toContain("nothing is absolutely undeletable");
		expect(note).not.toContain("compact 1");
		const ann = formatRelaxAnnotation({ warning: "Role reminder: careful.", visibleCount: 3 });
		expect(ann.startsWith("\0\uFEFF")).toBe(true);
		expect(ann).toContain("Role reminder: careful.");
		expect(ann).toContain("Visible tool calls before a yield: 3");
		expect(RELAX_ANNOTATION_SEPARATOR).toBe("\0\uFEFF");
	});

	test("countVisibleToolCalls matches planRelax's visible set on the same station state", () => {
		const messages = makeConversation();
		const station = new StewardStation({ host: makeHost(messages) });
		expect(station.countVisibleToolCalls(ctx)).toBe(4);
		const verdict = station.commitBreak(
			{ relax: "1. bash, none\n2. read, compact 0.3 a\n3. read, compact 0.3 b\n4. edit, compact 0.9 ranked" },
			ctx,
			{ callId: "yield-now" },
		);
		expect(verdict.ok).toBe(true);
		expect(verdict.result.details.result.visibleCalls).toBe(4);
		// c1 is now none: it disappears from both the annotated count and yield visibility.
		expect(station.countVisibleToolCalls(ctx)).toBe(3);
	});
});
