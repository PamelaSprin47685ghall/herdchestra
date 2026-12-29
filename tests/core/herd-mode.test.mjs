import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
	HERD_WIRE_WHITELIST,
	HERD_PRIVILEGED_TOOLS,
	HERD_REVIEW_PROMPT,
	HERD_REVIEW_PLUS_PROMPT,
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
	test("vibe x 3-state review toggles and command parsing", () => {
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
		expect(mode).toEqual({ vibe: true, review: "off" });
		mode = toggleHerdMode(mode, "vibe", false);
		mode = toggleHerdMode(mode, "review", true);
		expect(mode).toEqual({ vibe: false, review: "on" });
		expect(formatHerdModeStatus(mode)).toBe("Herd mode: vibe=off, review=on");
		mode = toggleHerdMode(mode, "review", "review+");
		expect(mode).toEqual({ vibe: false, review: "plus" });

		expect(parseHerdCommandArgs("")).toEqual({ ok: true, action: "status", flag: null, value: undefined });
		expect(parseHerdCommandArgs("vibe")).toEqual({ ok: true, action: "toggle", flag: "vibe", value: undefined });
		expect(parseHerdCommandArgs("review on")).toEqual({ ok: true, action: "set", flag: "review", value: "on" });
		expect(parseHerdCommandArgs("review plus")).toEqual({ ok: true, action: "set", flag: "review", value: "plus" });
		expect(parseHerdCommandArgs("review+")).toEqual({ ok: true, action: "set", flag: "review", value: "plus" });
		expect(parseHerdCommandArgs("review off")).toEqual({ ok: true, action: "set", flag: "review", value: "off" });
		expect(parseHerdCommandArgs("vibe off")).toEqual({ ok: true, action: "set", flag: "vibe", value: false });
		expect(parseHerdCommandArgs("bogus").ok).toBe(false);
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

		// /herd review cycles off -> on -> review+ -> off
		expect(await cmd.handler("review", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=on");
		expect(await cmd.handler("review", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=review+");
		expect(await cmd.handler("review", { session: mainSession, sessionManager: mainMgr })).toBe("Herd mode: vibe=on, review=off");
		expect(cmd.getArgumentCompletions("review").map((o) => o.value)).toContain("review+");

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
});
