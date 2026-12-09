import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	RELAX_ACTION_TEXT,
	alignRelaxEntries,
	applyRelax,
	extractVisibleToolCalls,
	mergeRelaxRules,
	parseRelaxList,
	tightestRelaxLevel,
} from "../../src/core/domain/relax.mjs";
import { projectCapabilities } from "../../src/core/domain/capabilities.mjs";
import { stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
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

describe("relax domain: forgiving parsing, edit-distance alignment, monotonic lattice, and non-destructive projection", () => {
	test("parseRelaxList handles canonical lowercase format and diverse LLM formatting quirks", () => {
		const ol = [
			"```",
			"// retention plan",
			"1. bash, none",
			"2) `read`: Action (long file no longer needed)",
			"[3] ast-grep -> FULL",
			"- server:tool: action",
			"#4. mcp_ide-tools_read，none",
			"5. edit() full",
			"some unrelated commentary line without level",
			"```",
		].join("\n");

		const parsed = parseRelaxList(ol);
		expect(parsed.ok).toBe(true);
		expect(parsed.entries.map((e) => ({ ordinal: e.ordinal, tool: e.tool, level: e.level }))).toEqual([
			{ ordinal: 1, tool: "bash", level: "none" },
			{ ordinal: 2, tool: "read", level: "action" },
			{ ordinal: 3, tool: "ast-grep", level: "full" },
			{ ordinal: null, tool: "server:tool", level: "action" },
			{ ordinal: 4, tool: "mcp_ide-tools_read", level: "none" },
			{ ordinal: 5, tool: "edit", level: "full" },
		]);
		expect(parsed.ignoredLines).toEqual(["some unrelated commentary line without level"]);

		expect(parseRelaxList("").ok).toBe(false);
		expect(parseRelaxList("   \n```\n```\n").ok).toBe(false);
		expect(parseRelaxList("1. bash, bogus").ok).toBe(false);
	});

	test("alignRelaxEntries aligns by minimum edit distance with ordinal tie-breaking and zero wrong-tool corruption", () => {
		const real = [
			{ id: "c1", name: "bash" },
			{ id: "c2", name: "read" },
			{ id: "c3", name: "read" },
			{ id: "c4", name: "edit" },
		];

		// Case 1: exact match
		const exact = alignRelaxEntries(real, parseRelaxList("1. bash, none\n2. read, action\n3. read, full\n4. edit, action").entries);
		expect(exact.editDistance).toBe(0);
		expect(exact.matched).toBe(4);
		expect(exact.incomingRules).toEqual({ c1: "none", c2: "action", c4: "action" });

		// Case 2: LLM omits middle call (c2) and keeps ordinal 3 on second read -> aligns to c3, c2 safely stays full
		const omitted = alignRelaxEntries(real, parseRelaxList("1. bash, none\n3. read, action\n4. edit, full").entries);
		expect(omitted.editDistance).toBe(1);
		expect(omitted.matched).toBe(3);
		expect(omitted.unmatchedReal).toBe(1);
		expect(omitted.incomingRules).toEqual({ c1: "none", c3: "action" });

		// Case 3: LLM hallucinates an extra call (`2. grep`) & misnames `edit` as `write` ->
		// ordinal 3 (`3. read, action`) aligns precisely to index 2 (c3) and never corrupts c4 (edit).
		const noisy = alignRelaxEntries(real, parseRelaxList("1. bash, none\n2. grep, none\n3. read, action\n4. write, none").entries);
		expect(noisy.incomingRules).toEqual({ c1: "none", c3: "action" });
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
		expect(secondOnly.incomingRules).toEqual({ r2: "none" });
	});

	test("tightestRelaxLevel and mergeRelaxRules obey monotonic lattice none < action < full", () => {
		const matrix = [
			["none", "none", "none"],
			["none", "action", "none"],
			["none", "full", "none"],
			["action", "none", "none"],
			["action", "action", "action"],
			["action", "full", "action"],
			["full", "none", "none"],
			["full", "action", "action"],
			["full", "full", "full"],
		];
		for (const [a, b, expected] of matrix) {
			expect(tightestRelaxLevel(a, b)).toBe(expected);
		}

		// Multi-relax history: cannot loosen c1 from none -> action/full, or c2 from action -> full,
		// while c2 can still tighten from action -> none.
		const r1 = mergeRelaxRules({}, { c1: "none", c2: "action", c3: "full" });
		expect(r1).toEqual({ c1: "none", c2: "action" });
		const r2 = mergeRelaxRules(r1, { c1: "action", c2: "full", c3: "action" });
		expect(r2).toEqual({ c1: "none", c2: "action", c3: "action" });
		const r3 = mergeRelaxRules(r2, { c2: "none" });
		expect(r3).toEqual({ c1: "none", c2: "none", c3: "action" });
	});

	test("applyRelax is strictly non-destructive, idempotent, drops empty assistants, and replaces action results with Received.", () => {
		const original = deepFreeze(makeConversation());
		const rules = { c1: "none", c2: "action", c3: "none", c4: "none" };

		const view = applyRelax(original, rules);

		// 1. Original array and frozen messages remain untouched; unchanged user message preserves reference identity.
		expect(view[0]).toBe(original[0]);
		// 2. c1 (sole toolCall + thinking only, no visible text) -> both assistant turn and toolResult removed completely.
		expect(view.some((m) => m.role === "toolResult" && m.toolCallId === "c1")).toBe(false);
		expect(view.some((m) => m.timestamp === 2)).toBe(false);
		// 3. c2 kept as action (toolCall + thoughtSignature preserved; toolResult replaced with "Received." and details stripped);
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
			content: [{ type: "text", text: RELAX_ACTION_TEXT }],
		});
		expect(view.some((m) => m.role === "toolResult" && m.toolCallId === "c3")).toBe(false);
		// 4. c4 had non-empty assistant text + sole toolCall -> text preserved, toolCall removed, stopReason normalized to "stop".
		const textAssistant = view.find((m) => m.timestamp === 7);
		expect(textAssistant.content).toEqual([{ type: "text", text: "Applying fix." }]);
		expect(textAssistant.stopReason).toBe("stop");
		expect(view.some((m) => m.role === "toolResult" && m.toolCallId === "c4")).toBe(false);
		// 5. Idempotence
		expect(applyRelax(view, rules)).toEqual(view);
	});

	test("extractVisibleToolCalls hides already-none calls so subsequent relax aligns cleanly against current visible view", () => {
		const msgs = [
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "g1", name: "grep", arguments: { pattern: "old" } },
					{ type: "toolCall", id: "g2", name: "grep", arguments: { pattern: "new" } },
					{ type: "toolCall", id: "rx1", name: "relax", arguments: { ol: "..." } },
				],
			},
		];
		// g1 was hidden by an earlier relax; rx1 is the current in-flight relax call.
		const visible = extractVisibleToolCalls(msgs, { g1: "none" }, new Set(["rx1"]));
		expect(visible).toEqual([{ id: "g2", name: "grep" }]);

		// Model writes `1. grep, action` referring to the only visible grep -> hits g2, not hidden g1.
		const aligned = alignRelaxEntries(visible, parseRelaxList("1. grep, action").entries);
		expect(aligned.incomingRules).toEqual({ g2: "action" });
	});
});

describe("relax integration: out-of-scope gating, persistence, native mode, and async sub-session prefix inheritance", () => {
	test("relax tool schema, capability visibility (NATIVE & STEWARD only), and Web workflow card", () => {
		expect(stewardControlSpecs.relax.parameters.required).toEqual(["ol"]);
		expect(stewardControlSpecs.relax.parameters.additionalProperties).toBe(false);

		const hostTools = ["read", "write", "bash", "goal"];
		expect(projectCapabilities({ stewardMode: "native", hostToolNames: hostTools }).tools).toContain("relax");
		expect(projectCapabilities({ stewardMode: "dispatch", hostToolNames: hostTools }).tools).toContain("relax");
		for (const inScopeMode of ["investigate", "develop", "verify", "worker"]) {
			expect(projectCapabilities({ stewardMode: inScopeMode, hostToolNames: hostTools }).tools).not.toContain("relax");
		}

		const card = describeWorkflowCall("relax", { ol: "1. bash, none\n2. read, action" }, "Relaxed 2/2");
		expect(card).toEqual({
			kind: "workflow",
			action: "relax",
			ol: "1. bash, none\n2. read, action",
			title: "relax · 2 项",
			summary: "Relaxed 2/2",
			result: "Relaxed 2/2",
		});
	});

	test("multiple relax calls persist across reload, keep native mode unengaged, block in-scope calls, and propagate to disk-inherited async sub-sessions", async () => {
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

			let persistedSnapshot = null;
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
				onPersist: (snap) => {
					persistedSnapshot = snap;
				},
				onPrefixCaptured: (caps) => capturedPointers.push(...caps),
			});

			// 1. Call relax in NATIVE mode: stays native (does not force opt-in) and applies rules to onContext.
			const first = station.commitRelax(
				{ ol: "1. bash, action\n2. read, none\n3. read, action\n4. edit, full" },
				ctx,
				{ callId: "rx-1" },
			);
			expect(first.ok).toBe(true);
			expect(station.stewardMode()).toBe("native");
			expect(station.relaxRulesSnapshot()).toEqual({ c1: "action", c2: "none", c3: "action" });

			// Second relax tries to loosen c2 to full and tightens c1 from action -> none;
			// visible calls now exclude c2 (already none), so 1=bash(c1), 2=read(c3), 3=edit(c4).
			const second = station.commitRelax(
				{ ol: "1. bash, none\n2. read, full\n3. edit, action" },
				ctx,
				{ callId: "rx-2" },
			);
			expect(second.ok).toBe(true);
			// Tightest lattice preserved: c1 tightened action->none, c2 stayed none, c3 stayed action, c4 tightened full->action!
			expect(station.relaxRulesSnapshot()).toEqual({
				c1: "none",
				c2: "none",
				c3: "action",
				c4: "action",
			});

			// Main session onContext reflects tightest rules without touching disk JSONL.
			const mainView = station.onContext(messages, ctx).messages;
			expect(readFileSync(sessionFile, "utf8")).toBe(rawDiskBefore);
			expect(mainView.some((m) => m.role === "toolResult" && (m.toolCallId === "c1" || m.toolCallId === "c2"))).toBe(false);
			expect(mainView.find((m) => m.role === "toolResult" && m.toolCallId === "c3")?.content[0]?.text).toBe(RELAX_ACTION_TEXT);
			expect(mainView.find((m) => m.role === "toolResult" && m.toolCallId === "c4")?.content[0]?.text).toBe(RELAX_ACTION_TEXT);

			// 2. Dispatch an independent async worker after relax -> disk prefix pointer inherits relaxRules!
			const asyncStart = station.beginTodo({ mode: "async", role: "qa", name: "check", task: "verify" }, ctx);
			expect(asyncStart.kind).toBe("async");
			station.onContext(messages, ctx);
			expect(capturedPointers).toHaveLength(1);
			const pointer = capturedPointers[0].pointer;
			expect(pointer.kind).toBe("disk");
			expect(pointer.relaxRules).toEqual({
				c1: "none",
				c2: "none",
				c3: "action",
				c4: "action",
			});

			const worker = new WorkerStation({
				scopeId: asyncStart.scopeId,
				workerRole: "qa",
				prefixPointer: pointer,
				host,
				materializePrefix: materializer.materialize,
			});
			const childOwn = [{ role: "user", content: [{ type: "text", text: "QA task" }], timestamp: 99 }];
			const childView = worker.composeContext(childOwn);
			expect(childView.at(-1)).toBe(childOwn[0]);
			// Inherited prefix strictly honors parent's relax rules!
			expect(childView.some((m) => m.role === "toolResult" && (m.toolCallId === "c1" || m.toolCallId === "c2"))).toBe(false);
			expect(childView.find((m) => m.role === "toolResult" && m.toolCallId === "c3")?.content[0]?.text).toBe(RELAX_ACTION_TEXT);
			expect(childView.find((m) => m.role === "toolResult" && m.toolCallId === "c4")?.content[0]?.text).toBe(RELAX_ACTION_TEXT);
			// Worker cannot call relax
			expect(worker.commitRelax().ok).toBe(false);

			// 3. Reloading from persisted snapshot restores relax rules faithfully
			const restored = new StewardStation({ host, restoredState: persistedSnapshot });
			expect(restored.relaxRulesSnapshot()).toEqual({
				c1: "none",
				c2: "none",
				c3: "action",
				c4: "action",
			});

			// 4. In-scope sync devops rejects relax; after break (out of scope) relax succeeds again
			const entered = station.beginTodo({ mode: "sync", role: "devops", task: "edit" }, ctx);
			expect(entered.kind).toBe("sync");
			expect(station.commitRelax({ ol: "1. read, none" }, ctx).ok).toBe(false);
			expect(station.commitBreak({ report: "done" }).ok).toBe(true);
			expect(station.commitRelax({ ol: "1. read, none\n2. edit, none" }, ctx).ok).toBe(true);
			expect(station.relaxRulesSnapshot()).toEqual({
				c1: "none",
				c2: "none",
				c3: "none",
				c4: "none",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("wireExtension registers relax tool, executes via tool call, and blocks relax inside sync scopes", async () => {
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
		expect(registeredTools.has("relax")).toBe(true);
		const relaxTool = registeredTools.get("relax");
		const todoTool = registeredTools.get("todo");
		const breakTool = registeredTools.get("break");
		fakeSession.agent.state.tools = [relaxTool, todoTool, breakTool, registeredTools.get("js")];

		const ctx = {
			session: fakeSession,
			sessionManager: fakeSession.sessionManager,
			agent: { id: "Main" },
		};

		const res = await relaxTool.execute(
			"call-rx",
			{ ol: "1. bash, none\n2. read, action\n3. read, full\n4. edit, full" },
			undefined,
			undefined,
			ctx,
		);
		expect(res.isError).toBeUndefined();
		expect(res.details.result.matched).toBe(4);
		expect(res.details.result.active).toEqual({ none: 1, action: 1 });

		const projected = engine.station(ctx).onContext(messages, ctx).messages;
		expect(projected.some((m) => m.role === "toolResult" && m.toolCallId === "c1")).toBe(false);
		expect(projected.find((m) => m.role === "toolResult" && m.toolCallId === "c2")?.content[0]?.text).toBe(RELAX_ACTION_TEXT);

		// Enter sync scope -> relax rejected; break -> relax allowed again
		await todoTool.execute("t1", { mode: "sync", role: "steward", task: "recon" }, undefined, undefined, ctx);
		const blocked = await relaxTool.execute("call-rx-2", { ol: "1. read, none" }, undefined, undefined, ctx);
		expect(blocked.isError).toBe(true);
		await breakTool.execute("b1", { report: "done" }, undefined, undefined, ctx);
		const allowed = await relaxTool.execute("call-rx-3", { ol: "1. read, none" }, undefined, undefined, ctx);
		expect(allowed.isError).toBeUndefined();

		// Handoff starts a fresh session without inheriting stale call-id rules.
		engine.station(ctx).onSessionSwitch({ reason: "handoff" }, ctx);
		expect(engine.station(ctx).relaxRulesSnapshot()).toEqual({});
	});
});
