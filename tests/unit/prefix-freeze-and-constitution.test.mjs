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
	withoutRemovedWireTools,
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

describe("Slice 2.1 — DRY systemPrompt constitution & pointer-only per-turn receipts", () => {
	test("injectSystemPrompt carries both core and pure-async steward constitution once idempotently", () => {
		const { core, steward } = loadConstitution();
		const sys = injectSystemPrompt("Host base");
		expect(sys).toContain(core);
		expect(sys).toContain(steward);
		expect(core).toContain("# Direct-Product Problem Spaces");
		expect(steward).toContain("### Herdchestra Workflow");
		expect(steward).toContain("#### Mode: MAIN");
		expect(steward).toContain("#### Mode: SCOUT");
		expect(steward).toContain("#### Mode: QA");
		expect(steward).toContain("#### Mode: DEVOPS");
		expect(steward).toContain("#### Mode: SIDE");
		expect(steward).not.toContain("sync Steward");
		expect(steward).not.toContain("sync DevOps");
		expect(injectSystemPrompt(sys)).toBe(sys);

		const block = stewardConstitutionBlock();
		expect(block).toBe(steward);
	});

	test("only Scout task starts add the Direct-Product Algorithm G pointer without duplicating prose", () => {
		for (const role of ["scout", "qa", "devops"]) {
			const station = new StewardStation({ host: makeFakeHost() });
			const start = station.beginTask({ agent: role, task: "Collect evidence" }, {});
			expect(start.kind).toBe("async");
			const receipts = [start.result.content[0].text, start.launchSpec.birthReceipt];
			for (const receipt of receipts) {
				if (role === "scout") {
					expect(receipt.split(DIRECT_PRODUCT_HINT)).toHaveLength(2);
					expect(receipt).toContain("§Algorithm G");
				} else {
					expect(receipt).not.toContain(DIRECT_PRODUCT_HINT);
				}
			}
		}

		const station = new StewardStation({ host: makeFakeHost() });
		const invalid = station.beginTask({ agent: "scout", task: "" }, {});
		expect(invalid.result.content[0].text).not.toContain(DIRECT_PRODUCT_HINT);
	});

	test("StewardStation per-turn receipts never duplicate constitution; emit only state, Chinese requirement, and one-line system-prompt pointer", () => {
		const { steward } = loadConstitution();
		const station = new StewardStation({ host: makeFakeHost() });

		// Native mode: zero engaged receipt emitted.
		expect(station.prepareReceipt({})).toBeNull();

		// Enter dispatch via QA todo -> receipt stays compact, keeps Chinese requirement, points to §Mode: STEWARD, never copies constitution.
		station.beginTodo({ role: "qa", name: "a", task: "test" }, {});
		const first = station.prepareReceipt({});
		const text = first.content[0].text;
		expect(text).toContain("mode: MAIN");
		expect(text).toContain("强制以简体中文思考");
		expect(text).toContain("§Herdchestra Workflow & §Mode: MAIN");
		expect(text).not.toContain(steward);
		expect(text).not.toContain("### Verification economy");

		// Turning chinese off removes only the Chinese requirement line while keeping the pointer.
		station.onHerdCommand("chinese off");
		const noCn = station.prepareReceipt({});
		expect(noCn.content[0].text).not.toContain("强制以简体中文思考");
		expect(noCn.content[0].text).toContain("§Herdchestra Workflow & §Mode: MAIN");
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
				["task", "Parent task description"],
				["yield", "Parent yield description"],
			]);
			expect(wireRouteKey(parentPayload, model)).not.toBeNull();

			observeStewardToolPrefix(owner, parentPayload, model);
			const pinned = stewardToolPrefix(owner);
			expect(pinned).not.toBeNull();
			pinQaToolPrefix(qa, pinned);

			// Worker has different descriptions and reordered tools -> rewritten to exact parent tools.
			const qaPayload = makeWirePayload(api, [
				["yield", "Worker yield description"],
				["read", "Worker read description"],
				["task", "Worker task description"],
			]);
			const patched = applyQaToolPrefix(qa, qaPayload, model);
			expect(patched).toBeDefined();
			expect(patched.tools).toEqual(parentPayload.tools);

			// Schema change on a shared tool refuses pinning (fail-closed).
			const driftedPayload = makeWirePayload(api, [
				["read", "Worker read", { extraField: { type: "string" } }],
				["task", "Worker task"],
				["yield", "Worker yield"],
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
		station.beginTodo({ role: "devops", task: "freeze test" }, {});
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

describe("wait removal — wire strip, frozen-window reset, QA-cache prefix", () => {
	const wireNames = (tools) => tools.map((t) => inspectWireTool(t)?.name);
	const APIS = ["openai-completions", "anthropic-messages", "openai-responses"];

	test("withoutRemovedWireTools strips wait in every wire shape and preserves other/malformed entries", () => {
		for (const api of APIS) {
			const tools = makeWirePayload(api, [
				["read", "Read"],
				["wait", "Wait"],
				["task", "Task"],
			]).tools;
			const stripped = withoutRemovedWireTools(tools);
			expect(wireNames(stripped), api).toEqual(["read", "task"]);
			const withJunk = withoutRemovedWireTools([tools[1], { bogus: true }, tools[0]]);
			expect(withJunk).toHaveLength(2);
			expect(withJunk[0]).toEqual({ bogus: true });
			expect(wireNames(withJunk)).toEqual([undefined, "read"]);
		}
	});

	test("frozen window strips wait on start, never resurrects a pre-seeded wait, and stays wait-free next turn", () => {
		for (const api of APIS) {
			const withWait = makeWirePayload(api, [
				["read", "Read"],
				["wait", "Wait"],
			]).tools;
			const win = createToolWindowState();
			const t1 = planFrozenToolWindow(win, { routeKey: "route-a", tools: withWait });
			expect(wireNames(t1.tools), `${api}:turn1`).not.toContain("wait");
			expect(win.order, `${api}:turn1`).not.toContain("wait");
			const t2 = planFrozenToolWindow(win, { routeKey: "route-a", tools: withWait });
			expect(wireNames(t2.tools), `${api}:turn2`).not.toContain("wait");
			expect(win.order, `${api}:turn2`).not.toContain("wait");

			// Pre-seeded frozen window that still carries wait must rebuild wait-free.
			const seeded = createToolWindowState();
			seeded.routeKey = "route-a";
			seeded.order = ["read", "wait"];
			seeded.byName = new Map([
				["read", { tool: structuredClone(withWait[0]), contractSig: "stale-read-sig" }],
				["wait", { tool: structuredClone(withWait[1]), contractSig: "stale-wait-sig" }],
			]);
			const liveNoWait = makeWirePayload(api, [["read", "Read"]]).tools;
			const t3 = planFrozenToolWindow(seeded, { routeKey: "route-a", tools: liveNoWait });
			expect(wireNames(t3.tools), `${api}:seeded`).not.toContain("wait");
			expect(seeded.order, `${api}:seeded`).not.toContain("wait");
			const t4 = planFrozenToolWindow(seeded, { routeKey: "route-a", tools: withWait });
			expect(wireNames(t4.tools), `${api}:seeded-next`).not.toContain("wait");
		}
	});

	test("qa-cache prefix stores and applies wait-free frames; wait presence/absence alone never breaks matching", () => {
		const api = "openai-completions";
		const model = { api, provider: "openai", id: "gpt-5.4", baseUrl: "https://api.example.test" };
		const specs = (withWait, readDesc = "Parent read") => [
			["read", readDesc],
			...[withWait ? ["wait", "Wait"] : null].filter(Boolean),
			["task", "Parent task"],
			["yield", "Parent yield"],
		];

		// Owner frame WITH wait is stored wait-free.
		const ownerA = {};
		const qaA = {};
		observeStewardToolPrefix(ownerA, makeWirePayload(api, specs(true)), model);
		const pinnedA = stewardToolPrefix(ownerA);
		expect(pinnedA).not.toBeNull();
		expect(wireNames(pinnedA.tools)).not.toContain("wait");
		pinQaToolPrefix(qaA, pinnedA);

		// Worker payload WITH wait (reordered, own descriptions) applies wait-free parent frame.
		const workerWithWait = makeWirePayload(api, [
			["yield", "Worker yield"],
			["wait", "Worker wait"],
			["read", "Worker read"],
			["task", "Worker task"],
		]);
		const patchedA = applyQaToolPrefix(qaA, workerWithWait, model);
		expect(patchedA).toBeDefined();
		expect(wireNames(patchedA.tools)).toEqual(["read", "task", "yield"]);

		// Owner frame WITHOUT wait still matches a worker payload WITH wait.
		const ownerB = {};
		const qaB = {};
		observeStewardToolPrefix(ownerB, makeWirePayload(api, specs(false)), model);
		pinQaToolPrefix(qaB, stewardToolPrefix(ownerB));
		const patchedB = applyQaToolPrefix(qaB, workerWithWait, model);
		expect(patchedB).toBeDefined();
		expect(wireNames(patchedB.tools)).not.toContain("wait");
	});

	test("system prompt teaches natural stop only with wakeable background and Goal-no-background work", () => {
		const sys = injectSystemPrompt("Host base");
		expect(sys).toContain("There is no `wait` tool");
		expect(sys).toContain("If an active Goal has no background work, keep working or complete the Goal");
		expect(sys).toContain("do not poll");
		expect(sys).not.toContain("`wait` is a no-op");
		expect(sys).not.toContain("immediate no-op");
	});
});
