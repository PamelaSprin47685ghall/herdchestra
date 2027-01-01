import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	HERD_WIRE_WHITELIST,
	HERD_PRIVILEGED_TOOLS,
	HERD_REVIEW_PROMPT,
	HERD_REVIEW_PLUS_PROMPT,
	HERD_REVIEW_PLUS_PLUS_PROMPT,
	HERD_REVIEW_COMPRESS_PROMPT,
	isEditSemanticCall,
	defaultHerdMode,
	toggleHerdMode,
	parseHerdCommandArgs,
	formatHerdModeStatus,
	filterWireToolsForHerd,
	formatHerdSubscopeInitPrompt,
	formatPrivilegedCallPug,
	renderPrivilegedBroadcastBlock,
	applyPermanentReviewMasks,
	maskMessagesForReview,
} from "../../src/core/herd-mode.mjs";
import { wireRouteKey } from "../../src/host/wire-prefix.mjs";
import { createTreeRegistry } from "../../src/host/shared-ledger.mjs";
import { createScopeStation } from "../../src/host/scope-station.mjs";
import { createHindsightStation } from "../../src/host/hindsight-station.mjs";
import { activateHerd } from "../../src/host/activate.mjs";
import { augmentBashForEditParameter, stripBashForEdit } from "../../src/host/tool-augmentation.mjs";
import { hindsightSchema } from "../../src/core/ledger.mjs";

function makeManager(id, entries = [], sessionFile = null) {
	const branch = [...entries];
	return {
		getSessionId: () => id,
		getSessionFile: () => sessionFile,
		getHeader: () => ({}),
		getBranch: () => branch,
		appendCustomEntry(customType, data) {
			branch.push({ type: "custom", customType, data });
		},
	};
}

function makeMockPi() {
	const handlers = new Map();
	const tools = new Map();
	const commands = new Map();
	const mockZod = {
		...z,
		object: (...args) => {
			const attach = (s) => {
				if (typeof s.toJsonSchema !== "function") {
					s.toJsonSchema = () => ({ type: "object", properties: { op: { type: "string" }, axes: { type: "object" } }, required: ["op", "axes"] });
				}
				if (typeof s.strict === "function") {
					const origStrict = s.strict.bind(s);
					s.strict = () => attach(origStrict());
				}
				return s;
			};
			return attach(z.object(...args));
		},
	};
	return {
		zod: mockZod,
		handlers,
		tools,
		commands,
		on(name, fn) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		async emit(name, event, ctx) {
			let out;
			for (const fn of handlers.get(name) ?? []) {
				out = await fn(event, ctx);
			}
			return out;
		},
	};
}

describe("herd-mode pure domain", () => {
	test("vibe x 4-state review toggles and command parsing (including review++ and research aliases)", () => {
		let mode = defaultHerdMode();
		expect(mode).toEqual({ vibe: false, review: "off" });
		mode = toggleHerdMode(mode, "vibe");
		expect(mode).toEqual({ vibe: true, review: "off" });
		mode = toggleHerdMode(mode, "review");
		expect(mode).toEqual({ vibe: true, review: "on" });
		mode = toggleHerdMode(mode, "review");
		expect(mode).toEqual({ vibe: true, review: "plus" });
		expect(formatHerdModeStatus(mode)).toBe("Herd mode: vibe=on, review=review+");
		mode = toggleHerdMode(mode, "review");
		expect(mode).toEqual({ vibe: true, review: "plusplus" });
		expect(formatHerdModeStatus(mode)).toBe("Herd mode: vibe=on, review=review++");
		mode = toggleHerdMode(mode, "review");
		expect(mode).toEqual({ vibe: true, review: "off" });
		mode = toggleHerdMode(mode, "vibe", false);
		mode = toggleHerdMode(mode, "review", true);
		expect(mode).toEqual({ vibe: false, review: "on" });
		expect(formatHerdModeStatus(mode)).toBe("Herd mode: vibe=off, review=on");
		mode = toggleHerdMode(mode, "review", "review+");
		expect(mode).toEqual({ vibe: false, review: "plus" });
		for (const alias of [
			"plusplus",
			"plus-plus",
			"review++",
			"review-plus-plus",
			"research",
			"review-research",
			"REVIEW++",
			"Research",
		]) {
			expect(toggleHerdMode(defaultHerdMode(), "review", alias)).toEqual({ vibe: false, review: "plusplus" });
		}

		expect(parseHerdCommandArgs("")).toEqual({ ok: true, action: "status", flag: null, value: undefined });
		expect(parseHerdCommandArgs("vibe")).toEqual({ ok: true, action: "toggle", flag: "vibe", value: undefined });
		expect(parseHerdCommandArgs("review on")).toEqual({ ok: true, action: "set", flag: "review", value: "on" });
		expect(parseHerdCommandArgs("review plus")).toEqual({ ok: true, action: "set", flag: "review", value: "plus" });
		expect(parseHerdCommandArgs("review+")).toEqual({ ok: true, action: "set", flag: "review", value: "plus" });
		for (const cmdStr of [
			"review++",
			"review-plus-plus",
			"REVIEW++",
			"review plusplus",
			"review plus-plus",
			"review review++",
			"review review-plus-plus",
			"review research",
			"review review-research",
			"review RESEARCH",
		]) {
			expect(parseHerdCommandArgs(cmdStr)).toEqual({ ok: true, action: "set", flag: "review", value: "plusplus" });
		}
		expect(parseHerdCommandArgs("review off")).toEqual({ ok: true, action: "set", flag: "review", value: "off" });
		expect(parseHerdCommandArgs("vibe off")).toEqual({ ok: true, action: "set", flag: "vibe", value: false });
		expect(parseHerdCommandArgs("bogus").ok).toBe(false);
		expect(parseHerdCommandArgs("review bogus").ok).toBe(false);
		expect(parseHerdCommandArgs("review++ extra").ok).toBe(false);
		expect(parseHerdCommandArgs("review research extra").ok).toBe(false);
	});

	test("isEditSemanticCall and bash forEdit schema helpers", () => {
		expect(isEditSemanticCall("write", { path: "a.js" })).toBe(true);
		expect(isEditSemanticCall("edit", { path: "a.js" })).toBe(true);
		expect(isEditSemanticCall("ast_edit", { path: "a.js" })).toBe(true);
		expect(isEditSemanticCall("bash", { command: "sed -i", forEdit: true })).toBe(true);
		expect(isEditSemanticCall("bash", { command: "ls" })).toBe(false);
		expect(isEditSemanticCall("bash", { command: "ls", forEdit: false })).toBe(false);
		expect(isEditSemanticCall("read", { path: "a.js" })).toBe(false);

		const base = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };
		const augmented = augmentBashForEditParameter(base);
		expect(augmented.properties.forEdit).toEqual({
			type: "boolean",
			const: true,
			description: expect.any(String),
		});
		expect(augmented.required).toEqual(["command"]);
		expect(stripBashForEdit({ command: "echo hi", forEdit: true })).toEqual({ command: "echo hi" });
	});

	test("filterWireToolsForHerd keeps identical read-only + eval whitelist", () => {
		const wireTools = [
			{ type: "function", function: { name: "read", parameters: {} } },
			{ type: "function", function: { name: "bash", parameters: {} } },
			{ type: "function", function: { name: "edit", parameters: {} } },
			{ type: "function", function: { name: "write", parameters: {} } },
			{ type: "function", function: { name: "eval", parameters: {} } },
			{ type: "function", function: { name: "task", parameters: {} } },
			{ type: "function", function: { name: "yield", parameters: {} } },
		];
		const filtered = filterWireToolsForHerd(wireTools);
		const names = filtered.map((t) => t.function.name);
		expect(names).toEqual(["read", "eval", "task", "yield"]);
		for (const n of names) expect(HERD_WIRE_WHITELIST.has(n)).toBe(true);
		for (const n of HERD_PRIVILEGED_TOOLS) expect(names.includes(n)).toBe(false);
	});

	test("subscope init prompt frames privilege and eval schemas without blocking scout", () => {
		const prompt = formatHerdSubscopeInitPrompt({
			slug: "recon",
			role: "scout",
			origin: "sync-promoted",
			task: "Inspect repo",
		});
		expect(prompt).toContain('slug="recon"');
		expect(prompt).toContain('role="scout"');
		expect(prompt).toContain('origin="sync-promoted"');
		expect(prompt).toContain("tool.edit");
		expect(prompt).toContain("tool.write");
		expect(prompt).toContain("tool.bash");
		expect(prompt).toContain("sh(");
		expect(prompt).toContain("特权而非普惠");
		expect(prompt).toContain("call `yield` immediately to exit the scope");
		expect(prompt).toContain("abusing privileged access");
	});

	test("pug-like NUL BOM broadcast has no triple backticks", () => {
		const line = formatPrivilegedCallPug({
			toolName: "bash",
			args: { command: "ls" },
			output: "./ ../ src",
		});
		expect(line).toBe('\u0000\uFEFF > bash(command="ls")\n./ ../ src');
		const block = renderPrivilegedBroadcastBlock([
			{ toolName: "bash", args: { command: "ls" }, output: "./ ../ src" },
		]);
		expect(block).toContain("See the following for privileged operations executed across active sub-scopes:");
		expect(block).toContain("\u0000\uFEFF > bash(");
		expect(block).not.toContain("```");
	});

	test("permanent review mask hides intermediate work and keeps prefix stable after review ends", () => {
		const baseMessages = [
			{ role: "user", content: "Implement feature" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "task", arguments: {} }] },
			{ role: "toolResult", toolCallId: "t1", toolName: "task", content: "Sync scope active: impl (qa)." },
			{ role: "assistant", content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "ls" } }] },
			{ role: "toolResult", toolCallId: "b1", toolName: "bash", content: "work-in-progress" },
			{ role: "assistant", content: [{ type: "toolCall", id: "y1", name: "yield", arguments: { data: "draft" } }] },
			{ role: "toolResult", toolCallId: "y1", toolName: "yield", content: "Review gate engaged." },
		];
		const mask = { yieldCallId: "y1", taskCallId: "t1", anchorMode: "sync", reviewPrompt: HERD_REVIEW_PROMPT };
		const duringReview = applyPermanentReviewMasks(baseMessages, [mask]);
		expect(duringReview.some((m) => m.toolCallId === "b1")).toBe(false);
		expect(duringReview.some((m) => m.toolCallId === "y1")).toBe(true);
		expect(duringReview.at(-1)?.customType).toBe("herd-review-gate");

		const afterReview = applyPermanentReviewMasks([
			...baseMessages,
			{ role: "assistant", content: [{ type: "toolCall", id: "f1", name: "edit", arguments: {} }] },
			{ role: "toolResult", toolCallId: "f1", toolName: "edit", content: "fixed" },
			{ role: "assistant", content: [{ type: "toolCall", id: "y2", name: "yield", arguments: { data: "final" } }] },
			{ role: "toolResult", toolCallId: "y2", toolName: "yield", content: "Yielded: final" },
			{ role: "assistant", content: "Continuing MAIN" },
		], [mask]);
		// Prefix before review tail stays byte-for-byte identical.
		expect(afterReview.slice(0, duringReview.length)).toEqual(duringReview);
		expect(afterReview.some((m) => m.toolCallId === "b1")).toBe(false);
		expect(afterReview.some((m) => m.toolCallId === "y2")).toBe(true);
	});
});

describe("herd-mode host integration", () => {
	test("wireRouteKey ignores payload.session_id for parent/child parity", () => {
		const model = { api: "openai-completions", provider: "p", id: "m", baseUrl: "https://x" };
		const k1 = wireRouteKey({ model: "m", messages: [], tools: [], session_id: "parent" }, model);
		const k2 = wireRouteKey({ model: "m", messages: [], tools: [], session_id: "child" }, model);
		expect(k1).toBe(k2);
	});

	test("vibe promotes sync to async, allows MAIN eval while blocking privileged tools, and allows scout inside eval", () => {
		const trees = createTreeRegistry();
		const station = createScopeStation({ trees });
		const mainMgr = makeManager("main");
		const childMgr = makeManager("scout-child");
		station.registerSession(mainMgr);
		station.setHerdModeFlag(mainMgr, "vibe", true);
		expect(station.isHerdVibe(mainMgr)).toBe(true);
		expect(station.isOutsideScope(mainMgr)).toBe(false);

		const dispatch = station.prepareTaskDispatch({
			context: "ctx",
			sync: { agent: "scout", slug: "s1", task: "read code" },
			async: [],
		}, mainMgr);
		expect(dispatch.kind).toBe("dispatch");
		expect(dispatch.translated.wake).toBe("all");
		expect(dispatch.translated.tasks).toHaveLength(1);
		expect(dispatch.translated.tasks[0].task).toContain('origin="sync-promoted"');
		expect(station.isSyncActive(mainMgr)).toBe(false);

		expect(station.gateToolExecution(mainMgr, "eval").block).toBe(false);
		expect(station.gateToolExecution(mainMgr, "bash", { programmatic: false }).block).toBe(true);
		expect(station.gateToolExecution(mainMgr, "bash", { programmatic: true }).block).toBe(true);
		expect(station.gateToolExecution(mainMgr, "read").block).toBe(false);

		station.bindChildSession(mainMgr, childMgr, []);
		station.setChildMeta(childMgr, { slug: "s1", role: "scout", origin: "sync-promoted" });
		expect(station.gateToolExecution(childMgr, "bash", { programmatic: false }).block).toBe(true);
		expect(station.gateToolExecution(childMgr, "bash", { programmatic: true }).block).toBe(false);
	});

	test("review intercepts only devops sync & async twice while scout, qa, and side exit on first yield", () => {
		const trees = createTreeRegistry();
		const station = createScopeStation({ trees });
		const mainMgr = makeManager("main");
		const devopsChild = makeManager("devops-child");
		const scoutChild = makeManager("scout-child");
		const qaChild = makeManager("qa-child");
		const sideChild = makeManager("side-child");
		station.registerSession(mainMgr);
		station.setHerdModeFlag(mainMgr, "review", true);

		// Sync devops
		station.planTaskCall("tc1", { context: "c", sync: { agent: "devops", slug: "d-sync", task: "fix" }, async: [] }, mainMgr);
		const syncFirst = station.interceptYieldForReview(mainMgr, "y1", { isWorker: false });
		expect(syncFirst.intercept).toBe(true);
		expect(station.getPermanentReviewMasks(mainMgr)).toHaveLength(1);
		const syncSecond = station.interceptYieldForReview(mainMgr, "y2", { isWorker: false });
		expect(syncSecond.intercept).toBe(false);
		// Mask remains permanent after 2nd yield!
		expect(station.getPermanentReviewMasks(mainMgr)).toHaveLength(1);

		// Async devops
		station.bindChildSession(mainMgr, devopsChild, []);
		station.setChildMeta(devopsChild, { slug: "d-async", role: "devops", origin: "async" });
		expect(station.interceptYieldForReview(devopsChild, "yd1", { isWorker: true }).intercept).toBe(true);
		expect(station.interceptYieldForReview(devopsChild, "yd2", { isWorker: true }).intercept).toBe(false);
		expect(station.getPermanentReviewMasks(devopsChild)).toHaveLength(1);

		// Scout, qa, and side skip review gate
		for (const [mgr, role, slug] of [
			[scoutChild, "scout", "sc1"],
			[qaChild, "qa", "q1"],
			[sideChild, "side", "sid1"],
		]) {
			station.bindChildSession(mainMgr, mgr, []);
			station.setChildMeta(mgr, { slug, role, origin: "async" });
			expect(station.interceptYieldForReview(mgr, "ys1", { isWorker: true }).intercept).toBe(false);
		}
	});

	test("review+ requires a clean-eye round without write/edit/ast_edit/bash forEdit", () => {
		const trees = createTreeRegistry();
		const station = createScopeStation({ trees });
		const mainMgr = makeManager("main");
		const devopsChild = makeManager("devops-child");
		const scoutChild = makeManager("scout-child");
		const qaChild = makeManager("qa-child");
		const sideChild = makeManager("side-child");
		station.registerSession(mainMgr);
		station.setHerdModeFlag(mainMgr, "review", "plus");
		expect(station.getHerdReviewMode(mainMgr)).toBe("plus");

		station.bindChildSession(mainMgr, devopsChild, []);
		station.setChildMeta(devopsChild, { slug: "d-plus", role: "devops", origin: "async" });

		// First yield always enters masking relay with HERD_REVIEW_PLUS_PROMPT
		const y1 = station.interceptYieldForReview(devopsChild, "y1", { isWorker: true });
		expect(y1.intercept).toBe(true);
		expect(y1.reason).toBe("first-yield");
		expect(y1.mask.reviewPrompt).toBe(HERD_REVIEW_PLUS_PROMPT);
		expect(station.getPermanentReviewMasks(devopsChild)).toHaveLength(1);

		// Dirty edit via bash({ forEdit: true }) forces re-mask on next yield
		expect(station.recordEditActivity(devopsChild, "bash", { command: "sed -i", forEdit: true })).toBe(true);
		const y2 = station.interceptYieldForReview(devopsChild, "y2", { isWorker: true });
		expect(y2.intercept).toBe(true);
		expect(y2.reason).toBe("dirty-review");
		expect(station.getPermanentReviewMasks(devopsChild)).toHaveLength(2);

		// Normal bash (no forEdit) does NOT dirty the round
		expect(station.recordEditActivity(devopsChild, "bash", { command: "bun test" })).toBe(false);
		const y3 = station.interceptYieldForReview(devopsChild, "y3", { isWorker: true });
		expect(y3.intercept).toBe(false);
		expect(station.getPermanentReviewMasks(devopsChild)).toHaveLength(2);

		// Scout, qa, and side bypass review+
		for (const [mgr, role, slug] of [
			[scoutChild, "scout", "sc-plus"],
			[qaChild, "qa", "q-plus"],
			[sideChild, "side", "sid-plus"],
		]) {
			station.bindChildSession(mainMgr, mgr, []);
			station.setChildMeta(mgr, { slug, role, origin: "async" });
			expect(station.interceptYieldForReview(mgr, "ys", { isWorker: true }).intercept).toBe(false);
		}
	});

	test("review++ combinatorial state machine: clean 3-yield, dirty-review, dirty-compress loop-back, and non-devops bypass", () => {
		expect(typeof HERD_REVIEW_PLUS_PLUS_PROMPT).toBe("string");
		expect(HERD_REVIEW_PLUS_PLUS_PROMPT.length).toBeGreaterThan(40);
		expect(typeof HERD_REVIEW_COMPRESS_PROMPT).toBe("string");
		expect(HERD_REVIEW_COMPRESS_PROMPT.length).toBeGreaterThan(40);
		expect(HERD_REVIEW_COMPRESS_PROMPT).not.toBe(HERD_REVIEW_PLUS_PLUS_PROMPT);

		// Table-driven trajectories over (origin, actions[]) -> expected observable gate sequence
		const scenarios = [
			{
				name: "clean 3-yield trajectory (async devops) with read-only bash in both gates",
				origin: "async",
				steps: [
					{ kind: "yield", id: "y1", expected: { intercept: true, reason: "first-yield", prompt: HERD_REVIEW_PLUS_PLUS_PROMPT, maskCount: 1 } },
					{ kind: "tool", tool: "bash", args: { command: "bun test" }, dirty: false },
					{ kind: "yield", id: "y2", expected: { intercept: true, reason: "compress-gate", prompt: HERD_REVIEW_COMPRESS_PROMPT, maskCount: 2 } },
					{ kind: "tool", tool: "bash", args: { command: "bun test" }, dirty: false },
					{ kind: "yield", id: "y3", expected: { intercept: false, maskCount: 2 } },
				],
			},
			{
				name: "dirty edit in reviewing stays in reviewing before advancing to compress-gate (sync devops)",
				origin: "sync",
				steps: [
					{ kind: "yield", id: "y1", expected: { intercept: true, reason: "first-yield", prompt: HERD_REVIEW_PLUS_PLUS_PROMPT, maskCount: 1 } },
					{ kind: "tool", tool: "edit", args: { path: "src/a.js" }, dirty: true },
					{ kind: "yield", id: "y2", expected: { intercept: true, reason: "dirty-review", prompt: HERD_REVIEW_PLUS_PLUS_PROMPT, maskCount: 2 } },
					{ kind: "yield", id: "y3", expected: { intercept: true, reason: "compress-gate", prompt: HERD_REVIEW_COMPRESS_PROMPT, maskCount: 3 } },
					{ kind: "yield", id: "y4", expected: { intercept: false, maskCount: 3 } },
				],
			},
			{
				name: "dirty edit during compressing cycles back to reviewing, requiring compress-gate again before exit",
				origin: "async",
				steps: [
					{ kind: "yield", id: "y1", expected: { intercept: true, reason: "first-yield", prompt: HERD_REVIEW_PLUS_PLUS_PROMPT, maskCount: 1 } },
					{ kind: "yield", id: "y2", expected: { intercept: true, reason: "compress-gate", prompt: HERD_REVIEW_COMPRESS_PROMPT, maskCount: 2 } },
					{ kind: "tool", tool: "bash", args: { command: "sed -i", forEdit: true }, dirty: true },
					{ kind: "yield", id: "y3", expected: { intercept: true, reason: "dirty-review", prompt: HERD_REVIEW_PLUS_PLUS_PROMPT, maskCount: 3 } },
					{ kind: "yield", id: "y4", expected: { intercept: true, reason: "compress-gate", prompt: HERD_REVIEW_COMPRESS_PROMPT, maskCount: 4 } },
					{ kind: "tool", tool: "write", args: { path: "src/b.js", content: "x" }, dirty: true },
					{ kind: "yield", id: "y5", expected: { intercept: true, reason: "dirty-review", prompt: HERD_REVIEW_PLUS_PLUS_PROMPT, maskCount: 5 } },
					{ kind: "yield", id: "y6", expected: { intercept: true, reason: "compress-gate", prompt: HERD_REVIEW_COMPRESS_PROMPT, maskCount: 6 } },
					{ kind: "yield", id: "y7", expected: { intercept: false, maskCount: 6 } },
				],
			},
		];

		for (const sc of scenarios) {
			const trees = createTreeRegistry();
			const station = createScopeStation({ trees });
			const mainMgr = makeManager(`main-${sc.name}`);
			station.registerSession(mainMgr);
			station.setHerdModeFlag(mainMgr, "review", "plusplus");
			expect(station.getHerdReviewMode(mainMgr)).toBe("plusplus");

			let targetMgr = mainMgr;
			const isWorker = sc.origin === "async";
			if (isWorker) {
				targetMgr = makeManager(`child-${sc.name}`);
				station.bindChildSession(mainMgr, targetMgr, []);
				station.setChildMeta(targetMgr, { slug: "d-pp", role: "devops", origin: "async" });
			} else {
				station.planTaskCall("tc-pp", { context: "c", sync: { agent: "devops", slug: "d-sync-pp", task: "impl" }, async: [] }, mainMgr);
			}

			for (const step of sc.steps) {
				if (step.kind === "tool") {
					expect(station.recordEditActivity(targetMgr, step.tool, step.args)).toBe(step.dirty);
				} else {
					const res = station.interceptYieldForReview(targetMgr, step.id, { isWorker });
					expect(res.intercept).toBe(step.expected.intercept);
					if (step.expected.intercept) {
						expect(res.reason).toBe(step.expected.reason);
						expect(res.mask.reviewPrompt).toBe(step.expected.prompt);
						expect(res.mask.anchorMode).toBe(isWorker ? "async" : "sync");
					}
					expect(station.getPermanentReviewMasks(targetMgr)).toHaveLength(step.expected.maskCount);
				}
			}
		}

		// Non-devops roles (scout, qa, side) bypass review++ in both async and sync scopes
		const trees = createTreeRegistry();
		const station = createScopeStation({ trees });
		const mainMgr = makeManager("main-bypass");
		station.registerSession(mainMgr);
		station.setHerdModeFlag(mainMgr, "review", "plusplus");
		for (const role of ["scout", "qa", "side"]) {
			const child = makeManager(`child-${role}`);
			station.bindChildSession(mainMgr, child, []);
			station.setChildMeta(child, { slug: `${role}-async`, role, origin: "async" });
			expect(station.interceptYieldForReview(child, "y-async", { isWorker: true }).intercept).toBe(false);

			const syncMain = makeManager(`main-sync-${role}`);
			station.registerSession(syncMain);
			station.setHerdModeFlag(syncMain, "review", "plusplus");
			station.planTaskCall(`tc-${role}`, { context: "c", sync: { agent: role, slug: `${role}-sync`, task: "check" }, async: [] }, syncMain);
			expect(station.interceptYieldForReview(syncMain, "y-sync", { isWorker: false }).intercept).toBe(false);
		}

		// Chained permanent masks across first-yield + compress-gate preserve prefix stability
		const msgs = [
			{ role: "user", content: "Implement feature" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "task", arguments: {} }] },
			{ role: "toolResult", toolCallId: "t1", toolName: "task", content: "Sync scope active: impl (devops)." },
			{ role: "assistant", content: [{ type: "toolCall", id: "w1", name: "edit", arguments: {} }] },
			{ role: "toolResult", toolCallId: "w1", toolName: "edit", content: "draft edit" },
			{ role: "assistant", content: [{ type: "toolCall", id: "y1", name: "yield", arguments: { data: "v1" } }] },
			{ role: "toolResult", toolCallId: "y1", toolName: "yield", content: "Review gate engaged." },
			{ role: "assistant", content: [{ type: "toolCall", id: "r1", name: "read", arguments: {} }] },
			{ role: "toolResult", toolCallId: "r1", toolName: "read", content: "verified clean" },
			{ role: "assistant", content: [{ type: "toolCall", id: "y2", name: "yield", arguments: { data: "v2" } }] },
			{ role: "toolResult", toolCallId: "y2", toolName: "yield", content: "Compression gate engaged." },
		];
		const masks = [
			{ yieldCallId: "y1", taskCallId: "t1", anchorMode: "sync", reviewPrompt: HERD_REVIEW_PLUS_PLUS_PROMPT },
			{ yieldCallId: "y2", taskCallId: "t1", anchorMode: "sync", reviewPrompt: HERD_REVIEW_COMPRESS_PROMPT },
		];
		const duringCompress = applyPermanentReviewMasks(msgs, masks);
		expect(duringCompress.some((m) => m.toolCallId === "w1")).toBe(false);
		expect(duringCompress.some((m) => m.toolCallId === "r1")).toBe(false);
		expect(duringCompress.at(-1)?.content).toBe(HERD_REVIEW_COMPRESS_PROMPT);

		// Sequential sync devops dispatch resets review++ phase to working while retaining prior permanent masks
		const seqMain = makeManager("main-seq-sync");
		station.registerSession(seqMain);
		station.setHerdModeFlag(seqMain, "review", "plusplus");
		station.planTaskCall("tc-seq-1", { context: "c", sync: { agent: "devops", slug: "d1", task: "first" }, async: [] }, seqMain);
		expect(station.interceptYieldForReview(seqMain, "s1-y1", { isWorker: false }).reason).toBe("first-yield");
		expect(station.interceptYieldForReview(seqMain, "s1-y2", { isWorker: false }).reason).toBe("compress-gate");
		expect(station.interceptYieldForReview(seqMain, "s1-y3", { isWorker: false }).intercept).toBe(false);
		expect(station.getPermanentReviewMasks(seqMain)).toHaveLength(2);
		station.planTaskCall("tc-seq-2", { context: "c", sync: { agent: "devops", slug: "d2", task: "second" }, async: [] }, seqMain);
		expect(station.interceptYieldForReview(seqMain, "s2-y1", { isWorker: false }).reason).toBe("first-yield");
		expect(station.interceptYieldForReview(seqMain, "s2-y2", { isWorker: false }).reason).toBe("compress-gate");
		expect(station.interceptYieldForReview(seqMain, "s2-y3", { isWorker: false }).intercept).toBe(false);
		expect(station.getPermanentReviewMasks(seqMain)).toHaveLength(4);

		// Live mode downgrade (plusplus -> plus) during dirty compressing still enforces dirty-review
		const downChild = makeManager("child-downgrade");
		station.bindChildSession(mainMgr, downChild, []);
		station.setChildMeta(downChild, { slug: "d-down", role: "devops", origin: "async" });
		expect(station.interceptYieldForReview(downChild, "dy1", { isWorker: true }).reason).toBe("first-yield");
		expect(station.interceptYieldForReview(downChild, "dy2", { isWorker: true }).reason).toBe("compress-gate");
		station.recordEditActivity(downChild, "ast_edit", { path: "src/c.js" });
		station.setHerdModeFlag(mainMgr, "review", "plus");
		const downgraded = station.interceptYieldForReview(downChild, "dy3", { isWorker: true });
		expect(downgraded.intercept).toBe(true);
		expect(downgraded.reason).toBe("dirty-review");
		expect(downgraded.mask.reviewPrompt).toBe(HERD_REVIEW_PLUS_PROMPT);
		expect(station.interceptYieldForReview(downChild, "dy4", { isWorker: true }).intercept).toBe(false);
	});

	test("hindsight-station records eval prelude bypass and drains pug broadcast into MAIN", () => {
		const trees = createTreeRegistry();
		const hs = createHindsightStation({ trees, hindsight: hindsightSchema(z) });
		const mainMgr = makeManager("main");
		const childMgr = makeManager("child");
		trees.bindChild(mainMgr, childMgr);

		hs.recordPrivilegedCall(childMgr, { scopeSlug: "w1", role: "qa", toolName: "bash", args: { command: "pwd" }, output: "/repo" });
		hs.recordEvalPreludeBypass(childMgr, "ev1", {
			cells: [{ statusEvents: [{ tool: "__shell__", command: "ls", output: "a.js b.js" }] }],
		}, { scopeSlug: "w1", role: "qa" });

		const drained = hs.drainPrivilegedBroadcasts(mainMgr, 2);
		expect(drained.trailingBroadcasts).toHaveLength(1);
		const text = drained.trailingBroadcasts[0];
		expect(text).toContain("See the following for privileged operations");
		expect(text).toContain('\u0000\uFEFF > bash(command="pwd")');
		expect(text).toContain('\u0000\uFEFF > sh(command="ls")');
		expect(text).not.toContain("```");

		// Subsequent drain at larger messageCount keeps anchored at 2 (append-only).
		const second = hs.drainPrivilegedBroadcasts(mainMgr, 5);
		expect(second.broadcastsByIndex.get(2)).toEqual([text]);
		expect(second.trailingBroadcasts).toHaveLength(0);
	});

	test("activateHerd registers /herd command and propagates parent renderedSystemPrompt", async () => {
		const pi = makeMockPi();
		const herd = activateHerd(pi, { status: false });
		expect(pi.commands.has("herd")).toBe(true);
		const mainMgr = makeManager("main", [], "/tmp/main-herd-test.jsonl");
		const childMgr = makeManager("child");
		const mainSession = { agent: { state: { tools: [] } } };
		const childSession = { agent: { state: { tools: [] } } };
		const cmd = pi.commands.get("herd");
		const out = await cmd.handler("vibe on", { session: mainSession, sessionManager: mainMgr });
		expect(out).toBe("Herd mode: vibe=on, review=off");
		expect(herd.getHerdMode(mainMgr)).toEqual({ vibe: true, review: "off" });

		// /herd review cycles off -> on -> review+ -> review++ -> off
		expect(await cmd.handler("review", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=on");
		expect(await cmd.handler("review", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=review+");
		expect(await cmd.handler("review", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=review++");
		expect(await cmd.handler("review", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=off");
		expect(await cmd.handler("review research", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=review++");
		expect(await cmd.handler("review off", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=off");
		expect(cmd.getArgumentCompletions("review").map((o) => o.value)).toContain("review+");
		expect(cmd.getArgumentCompletions("review").map((o) => o.value)).toContain("review++");

		// bash tool gets optional forEdit: true schema param and strips it before native execution
		let receivedBashArgs = null;
		const bashTool = {
			name: "bash",
			parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
			execute: async (_id, args) => {
				receivedBashArgs = args;
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		mainSession.agent.state.tools = [bashTool];
		await pi.emit("session_start", {}, { session: mainSession, sessionManager: mainMgr });
		expect(bashTool.parameters.properties.forEdit).toMatchObject({ type: "boolean", const: true });
		expect(bashTool.parameters.required).toEqual(["command"]);

		const childBashTool = {
			name: "bash",
			parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
			execute: async (_id, args) => {
				receivedBashArgs = args;
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		childSession.agent.state.tools = [childBashTool];
		herd.bindChildSession(mainMgr, childMgr, []);
		await pi.emit("session_start", {}, { session: childSession, sessionManager: childMgr, parentSessionManager: mainMgr });
		expect(childBashTool.parameters.properties.forEdit).toMatchObject({ type: "boolean", const: true });
		await childBashTool.execute("c1", { command: "echo edit", forEdit: true }, null, null, { session: childSession, sessionManager: childMgr, programmatic: true });
		expect(receivedBashArgs).toEqual({ command: "echo edit" });

		const parentPrompt = await pi.emit("before_agent_start", { systemPrompt: "BASE PARENT" }, { session: mainSession, sessionManager: mainMgr });
		expect(parentPrompt?.systemPrompt).toContain("BASE PARENT");

		herd.bindChildSession(mainMgr, childMgr, []);
		const childPrompt = await pi.emit("before_agent_start", { systemPrompt: "BASE CHILD DIFFERENT" }, { session: childSession, sessionManager: childMgr, parentSessionManager: mainMgr });
		expect(childPrompt?.systemPrompt).toBe(parentPrompt.systemPrompt);

		expect(maskMessagesForReview([{ role: "user", content: "task" }]).at(-1)?.customType).toBe("herd-review-gate");
	});

	test("activateHerd yield tool emits compress-gate message and cycles back to dirty-review on edit during compressing", async () => {
		const pi = makeMockPi();
		const herd = activateHerd(pi, { status: false });
		const mainMgr = makeManager("main-pp-e2e", [], "/tmp/main-pp-e2e.jsonl");
		const workerMgr = makeManager("worker-pp-e2e");
		const mainSession = { agent: { state: { tools: [] } } };
		const workerSession = { agent: { state: { tools: [] } } };
		await pi.emit("session_start", {}, { session: mainSession, sessionManager: mainMgr });
		await pi.commands.get("herd").handler("review++", { session: mainSession, sessionManager: mainMgr });
		herd.bindChildSession(mainMgr, workerMgr, []);
		herd.setChildMeta(workerMgr, { slug: "w-pp", role: "devops", origin: "async" });
		await pi.emit("session_start", {}, { session: workerSession, sessionManager: workerMgr, parentSessionManager: mainMgr });

		const yieldTool = pi.tools.get("yield");
		const callYield = (id, stepVal) =>
			yieldTool.execute(
				id,
				{
					data: { step: stepVal },
					hindsight: { op: "INTO", axes: { step: ["s1", "s2", "s3", "s4", "s5"] } },
					canonicalLinchpinCombination: [`/step/${stepVal}`],
					linchpinElaboration: `step ${stepVal}`,
				},
				null,
				null,
				{ session: workerSession, sessionManager: workerMgr },
			);

		const r1 = await callYield("y1", "s1");
		expect(r1.details).toEqual({ status: "success", type: ["review-gate"] });
		expect(r1.content[0].text).toContain("STOP! Review gate engaged.");

		const r2 = await callYield("y2", "s2");
		expect(r2.details).toEqual({ status: "success", type: ["review-gate"] });
		expect(r2.content[0].text).toBe(
			"STOP! Compression gate engaged. Your working process is permanently masked; run a coupling-complexity and deadweight audit. Simplify redundant branches, fragile assumptions, or bloat if any (and re-verify); record ruled-out directions concisely, then call yield again.",
		);

		// Edit during compressing dirties the round and cycles back to reviewing
		await pi.emit("tool_call", { toolName: "edit", toolCallId: "e1", args: { path: "a.js", edits: [] } }, { session: workerSession, sessionManager: workerMgr });
		const r3 = await callYield("y3", "s3");
		expect(r3.details).toEqual({ status: "success", type: ["review-gate"] });
		expect(r3.content[0].text).toContain("STOP! Review gate engaged.");

		// Must pass compress-gate again after a clean reviewing round
		const r4 = await callYield("y4", "s4");
		expect(r4.details).toEqual({ status: "success", type: ["review-gate"] });
		expect(r4.content[0].text).toContain("STOP! Compression gate engaged.");

		// Final clean yield exits without review-gate interception
		const r5 = await callYield("y5", "s5");
		expect(r5.details?.type).not.toEqual(["review-gate"]);
		expect(r5.content[0].text).toContain("Yielded:");
	});
});
