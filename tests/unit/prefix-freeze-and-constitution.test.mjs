import { describe, expect, test } from "bun:test";
import { DIRECT_PRODUCT_HINT } from "../../src/core/domain/guidance.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import {
	injectSystemPrompt,
	loadConstitution,
	stewardConstitutionBlock,
} from "../../src/core/prompts.mjs";
import {
	consumeToolWindowNotice,
	createToolWindowState,
	inspectWireTool,
	planFrozenToolWindow,
	resetToolWindowState,
} from "../../src/core/domain/tool-window.mjs";
import {
	applyQaToolPrefix,
	observeStewardToolPrefix,
	pinQaToolPrefix,
	stewardToolPrefix,
	wireRouteKey,
} from "../../src/host/qa-cache-prefix.mjs";

function makeFakeHost(toolNames = ["read", "write", "bash", "goal"]) {
	return {
		tools: {
			listSpecs: () =>
				toolNames.map((name) => ({
					name,
					description: `${name} tool`,
					parameters: { type: "object" },
				})),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
		},
		prefix: { capture: () => null, materialize: () => [] },
		report: { record: () => {} },
	};
}

function makeWirePayload(api, toolSpecs) {
	if (api === "openai-completions") {
		return {
			model: "gpt-5.4",
			messages: [{ role: "user", content: "hi" }],
			tools: toolSpecs.map(([name, desc, props = {}]) => ({
				type: "function",
				function: {
					name,
					description: desc,
					parameters: { type: "object", properties: props },
				},
			})),
		};
	}
	if (api === "anthropic-messages") {
		return {
			model: "claude-opus-4-6",
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			tools: toolSpecs.map(([name, desc, props = {}]) => ({
				name,
				description: desc,
				input_schema: { type: "object", properties: props },
			})),
		};
	}
	return {
		model: "gpt-5.4-codex",
		input: [{ role: "user", content: "hi" }],
		tools: toolSpecs.map(([name, desc, props = {}]) => ({
			type: "function",
			name,
			description: desc,
			parameters: { type: "object", properties: props },
		})),
	};
}

describe("Slice 2.1 — Deferred ## steward constitution", () => {
	test("injectSystemPrompt carries only core constitution; stewardConstitutionBlock carries steward section", () => {
		const { core, steward } = loadConstitution();
		const sys = injectSystemPrompt("Host base");
		expect(sys).toContain(core);
		expect(core).toContain("# Direct-Product Problem Spaces");
		expect(injectSystemPrompt(sys)).toBe(sys);
		expect(sys).not.toContain("## steward");
		expect(sys).not.toContain(steward);

		const block = stewardConstitutionBlock();
		expect(block).toBe(steward);
		expect(block).toContain("### The critical path");
	});

	test("only Steward todo starts add the Direct-Product reminder without replacing the workflow", () => {
		for (const mode of ["sync", "async"]) {
			for (const role of ["steward", "qa", "devops"]) {
				const station = new StewardStation({ host: makeFakeHost() });
				const start = station.beginTodo({ mode, role, task: "Collect evidence" }, {});
				expect(start.kind).toBe(mode);
				const receipts = [start.result.content[0].text];
				if (mode === "async") receipts.push(start.launchSpec.birthReceipt);
				for (const receipt of receipts) {
					if (role === "steward") {
						expect(receipt.split(DIRECT_PRODUCT_HINT)).toHaveLength(2);
						expect(receipt).toContain("does not replace the required workflow");
					} else {
						expect(receipt).not.toContain(DIRECT_PRODUCT_HINT);
					}
				}
			}
		}

		const station = new StewardStation({ host: makeFakeHost() });
		const invalid = station.beginTodo({ mode: "async", role: "steward", task: "" }, {});
		expect(invalid.result.content[0].text).not.toContain(DIRECT_PRODUCT_HINT);
	});

	test("StewardStation emits steward constitution once on first engagement, retries on error, settles on stop, resets on compaction", () => {
		const { steward } = loadConstitution();
		const station = new StewardStation({ host: makeFakeHost() });

		// Native mode: zero steward constitution emitted.
		const nativeReceipt = station.prepareReceipt({});
		expect(nativeReceipt).toBeNull();

		// Enter dispatch via async QA todo -> first engaged receipt carries steward constitution.
		station.beginTodo({ mode: "async", role: "qa", name: "a", task: "test" }, {});
		const first = station.prepareReceipt({});
		expect(first.content[0].text).toContain(steward);

		// Assistant errored -> NOT settled, so next turn still gets steward constitution.
		station.onMessageEnd({ message: { role: "assistant", stopReason: "error" } }, {});
		const retry = station.prepareReceipt({});
		expect(retry.content[0].text).toContain(steward);

		// Assistant completed normally -> settled, subsequent engaged turns omit steward constitution.
		station.onMessageEnd({ message: { role: "assistant", stopReason: "stop" } }, {});
		const second = station.prepareReceipt({});
		expect(second.content[0].text).not.toContain(steward);

		// Compaction resets constitution settlement so post-compaction engaged turn re-emits it.
		station.onSessionCompact({});
		const afterCompact = station.prepareReceipt({});
		expect(afterCompact.content[0].text).toContain(steward);

		// Settling again + session switch resets it too.
		station.onMessageEnd({ message: { role: "assistant", stopReason: "stop" } }, {});
		station.onSessionSwitch({}, {});
		station.beginTodo({ mode: "sync", role: "steward", task: "recon" }, {});
		const afterSwitch = station.prepareReceipt({});
		expect(afterSwitch.content[0].text).toContain(steward);
	});
});

describe("Slice 2.2 — Full-API qa-cache-prefix parity", () => {
	const apis = [
		["openai-completions", "openai", "gpt-5.4"],
		["anthropic-messages", "anthropic", "claude-opus-4-6"],
		["openai-responses", "openai", "gpt-5.4-codex"],
		["openai-codex-responses", "openai-codex", "gpt-5.4-codex"],
	];

	for (const [api, provider, id] of apis) {
		test(`preserves byte-identical owner wire tools on ${api} while ignoring description-only edits`, () => {
			const owner = {};
			const qa = {};
			const model = { api, provider, id, baseUrl: "https://api.example.test" };

			const parentPayload = makeWirePayload(api, [
				["read", "Parent read description"],
				["todo", "Parent todo description"],
				["break", "Parent break description"],
			]);
			expect(wireRouteKey(parentPayload, model)).not.toBeNull();

			observeStewardToolPrefix(owner, parentPayload, model);
			const pinned = stewardToolPrefix(owner);
			expect(pinned).not.toBeNull();
			pinQaToolPrefix(qa, pinned);

			// Worker has different descriptions and reordered tools -> rewritten to exact parent tools.
			const qaPayload = makeWirePayload(api, [
				["break", "Worker break description"],
				["read", "Worker read description"],
				["todo", "Worker todo description"],
			]);
			const patched = applyQaToolPrefix(qa, qaPayload, model);
			expect(patched).toBeDefined();
			expect(patched.tools).toEqual(parentPayload.tools);

			// Schema change on a shared tool refuses pinning (fail-closed).
			const driftedPayload = makeWirePayload(api, [
				["read", "Worker read", { extraField: { type: "string" } }],
				["todo", "Worker todo"],
				["break", "Worker break"],
			]);
			expect(applyQaToolPrefix(qa, driftedPayload, model)).toBeUndefined();

			// Heterogeneous model refuses pinning (route mismatch).
			const smolModel = { api, provider, id: "smol-fast", baseUrl: "https://api.example.test" };
			expect(applyQaToolPrefix(qa, qaPayload, smolModel)).toBeUndefined();
		});
	}
});

describe("Slice 2.2 — Compaction-window wire tool freeze", () => {
	test("inspectWireTool extracts canonical names across all wire tool formats", () => {
		expect(inspectWireTool({ type: "function", function: { name: "read", description: "d" } }).name).toBe("read");
		expect(inspectWireTool({ name: "bash", description: "d", input_schema: {} }).name).toBe("bash");
		expect(inspectWireTool({ type: "function", name: "edit", description: "d", parameters: {} }).name).toBe("edit");
		expect(inspectWireTool(null)).toBeNull();
	});

	test("freezes tool declarations within a window, emits trailing delta notices, and resets on compaction or route change", () => {
		const win = createToolWindowState();
		const baseTools = makeWirePayload("anthropic-messages", [
			["read", "Read file"],
			["bash", "Run shell"],
			["mcp_git", "Git MCP"],
		]).tools;

		// Turn 1: establishes frozen window.
		const t1 = planFrozenToolWindow(win, { routeKey: "route-a", tools: baseTools });
		expect(t1.event).toBe("started");
		expect(t1.tools).toEqual(baseTools);
		expect(consumeToolWindowNotice(win)).toBeNull();

		// Turn 2: mcp_git disconnects and mcp_db appears mid-window.
		const liveTurn2 = makeWirePayload("anthropic-messages", [
			["read", "Read file"],
			["bash", "Run shell"],
			["mcp_db", "DB MCP"],
		]).tools;
		const t2 = planFrozenToolWindow(win, { routeKey: "route-a", tools: liveTurn2 });
		expect(t2.event).toBe("continued");
		expect(t2.changed).toBe(true);
		expect(t2.tools).toEqual(baseTools);
		const notice2 = consumeToolWindowNotice(win);
		expect(notice2).toContain("<tool-availability-update>");
		expect(notice2).toContain("mcp_git");
		expect(notice2).toContain("mcp_db");
		// Notice is emitted once per deviation.
		expect(consumeToolWindowNotice(win)).toBeNull();

		// Turn 3: same deviation -> zero duplicate notice.
		const t3 = planFrozenToolWindow(win, { routeKey: "route-a", tools: liveTurn2 });
		expect(t3.event).toBe("continued");
		expect(consumeToolWindowNotice(win)).toBeNull();

		// Turn 4: mcp_git comes back -> emits "Available again: mcp_git".
		const liveTurn4 = makeWirePayload("anthropic-messages", [
			["read", "Read file"],
			["bash", "Run shell"],
			["mcp_git", "Git MCP"],
			["mcp_db", "DB MCP"],
		]).tools;
		planFrozenToolWindow(win, { routeKey: "route-a", tools: liveTurn4 });
		const notice4 = consumeToolWindowNotice(win);
		expect(notice4).toContain("Available again: mcp_git");

		// Turn 5: compaction resets window -> new live tools become the fresh frozen baseline.
		resetToolWindowState(win);
		const t5 = planFrozenToolWindow(win, { routeKey: "route-a", tools: liveTurn4 });
		expect(t5.event).toBe("started");
		expect(t5.tools).toEqual(liveTurn4);
		expect(consumeToolWindowNotice(win)).toBeNull();

		// Turn 6: StewardStation integrates tool-window notice into prepareReceipt.
		const station = new StewardStation({ host: makeFakeHost() });
		station.beginTodo({ mode: "sync", role: "devops", task: "freeze test" }, {});
		const payload1 = makeWirePayload("openai-completions", [
			["read", "Read"],
			["mcp_a", "A"],
		]);
		const model = { api: "openai-completions", provider: "openai", id: "gpt-5.4" };
		const route = wireRouteKey(payload1, model);
		station.freezeProviderTools(route, payload1.tools);
		const payload2 = makeWirePayload("openai-completions", [["read", "Read"]]);
		const frozen = station.freezeProviderTools(route, payload2.tools);
		expect(frozen.tools.map((t) => t.function.name)).toEqual(["read", "mcp_a"]);
		const receipt = station.prepareReceipt({});
		expect(receipt.content[0].text).toContain("<tool-availability-update>");
		expect(receipt.content[0].text).toContain("mcp_a");
	});
});
