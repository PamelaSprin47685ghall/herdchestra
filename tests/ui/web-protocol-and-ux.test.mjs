import { describe, expect, test } from "bun:test";
import { createInitialWebState, reduceWebState, selectModeStatus } from "../../web/src/protocol/store";
import { ansiSegments, describeTool, lineDiff, mergeToolBlock } from "../../web/src/protocol/tool-view";
import { summarizeSteps } from "../../web/src/lib/step-summary";
import { externalLinkAttributes, sanitizeExternalUrl } from "../../web/src/lib/safe-links";
import {
	capabilitiesForSession,
	normalizeManagerInstance,
} from "../../web/src/lib/instance-capabilities";

describe("web/src/protocol store & reducers", () => {
	test("hidden empty queue rows preserve the identity of subsequent duplicate messages", () => {
		const state = reduceWebState(createInitialWebState(), {
			type: "snapshot",
			session: { id: "queue-test" },
			queue: { followUp: ["", "same", "same"], itemIds: { followUp: [null, "first", "second"] } },
		});
		expect(state.queue.followUp).toEqual(["same", "same"]);
		expect(state.queue.itemIds.followUp).toEqual(["first", "second"]);
	});
	test("strict session isolation ignores frames from non-active sessions and clears session-scoped state on switch", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "snapshot",
			seq: 10,
			session: { id: "sess-A", title: "Session A" },
			models: [{ provider: "anthropic", id: "claude-sonnet-4.5" }],
			sessions: [{ id: "sess-A" }, { id: "sess-B" }],
			subagents: [
				{ id: "qa-A", agent: "qa", status: "running", currentTool: "bash", toolCount: 2, tokens: 500, durationMs: 900 },
			],
			messages: [{ id: "m1", role: "user", blocks: [{ type: "text", text: "from A" }] }],
		});

		// Foreign session frames must be dropped completely.
		const beforeForeign = state;
		state = reduceWebState(state, {
			type: "subagent.update",
			sessionId: "sess-B",
			subagent: { id: "qa-foreign", status: "running" },
		});
		expect(state).toBe(beforeForeign);

		state = reduceWebState(state, {
			type: "meta.update",
			sessionId: "sess-B",
			title: "Poisoned",
		});
		expect(state).toBe(beforeForeign);

		// Subagent incremental update merges and strips currentTool when terminal.
		state = reduceWebState(state, {
			type: "subagent.update",
			subagent: { id: "qa-A", status: "completed", currentTool: "bash", toolCount: 4 },
		});
		expect(state.subagents[0].status).toBe("completed");
		expect(state.subagents[0].currentTool).toBeUndefined();
		expect(state.subagents[0].toolCount).toBe(4);

		// Switching sessions clears subagents/interactions while preserving models & sessions catalog.
		state = reduceWebState(state, { type: "session.select", sessionId: "sess-B", title: "Session B" });
		expect(state.session?.id).toBe("sess-B");
		expect(state.subagents).toEqual([]);
		expect(state.models).toHaveLength(1);
		expect(state.sessions).toHaveLength(2);
	});

	test("completion.state keeps every item the TUI sends, including a selection past the old 50-item cut", () => {
		const items = Array.from({ length: 60 }, (_, index) => ({
			value: `/cmd-${index}`,
			label: `/cmd-${index}`,
		}));
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "completion.state",
			payload: { open: true, prefix: "/", items, selectedIndex: 57, enterAccepts: true },
		});
		// The web mirrors the TUI list; a second cap here silently hid commands
		// and clamped the highlight back to -1 so the arrow keys looked dead.
		expect(state.completion.items).toHaveLength(60);
		expect(state.completion.items[57].value).toBe("/cmd-57");
		expect(state.completion.selectedIndex).toBe(57);
	});

	test("meta.update maintains stable reference for identical nested SessionModeState and updates when changed", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "meta.update",
			modes: { plan: { status: "active" }, goal: { status: "active", objective: "重塑前端" } },
		});
		const firstModesRef = state.modes;
		expect(selectModeStatus(state.modes, "goal")).toBe("active");
		expect(selectModeStatus(state.modes, "plan")).toBe("active");

		// Identical deep nested modes keeps exact same object identity.
		state = reduceWebState(state, {
			type: "meta.update",
			modes: { plan: { status: "active" }, goal: { status: "active", objective: "重塑前端" } },
		});
		expect(state.modes).toBe(firstModesRef);

		// Changed nested field produces a new modes object.
		state = reduceWebState(state, {
			type: "meta.update",
			modes: { plan: { status: "inactive" }, goal: { status: "paused", objective: "重塑前端" } },
		});
		expect(state.modes).not.toBe(firstModesRef);
		expect(selectModeStatus(state.modes, "goal")).toBe("paused");
	});
});

describe("web/src/protocol/tool-view modern workflow, diff, ANSI & mergeToolBlock", () => {
	test("describeTool maps modern todo/break/goal to workflow and checklist todo to todo", () => {
		const wf = describeTool({
			id: "t1",
			name: "todo",
			status: "completed",
			args: { mode: "async", role: "qa", name: "qa-ui", task: "验证交互边界" },
			result: "QA started",
		});
		expect(wf.kind).toBe("workflow");
		if (wf.kind === "workflow") {
			expect(wf.action).toBe("todo");
			expect(wf.scopeName).toBe("qa-ui");
		}

		const checklist = describeTool({
			id: "t2",
			name: "todo",
			status: "completed",
			args: { phases: [{ name: "Phase 1", tasks: [{ content: "x", status: "pending" }] }] },
		});
		expect(checklist.kind).toBe("todo");

		const editView = describeTool({
			id: "t3",
			name: "edit",
			status: "completed",
			args: { path: "src/a.ts", old_string: "a\nb", new_string: "a\nc\nd" },
		});
		expect(editView.kind).toBe("edit");
		if (editView.kind === "edit") {
			expect(editView.diff.removed).toBe(1);
			expect(editView.diff.added).toBe(2);
		}

		const jsView = describeTool({
			id: "t4",
			name: "js",
			status: "completed",
			args: { code: "await api.read({ path: 'a.ts' })" },
			result: {
				content: [{ type: "text", text: "> await AsyncFunction()\nok" }],
				details: { innerCalls: [{ name: "read", args: { path: "a.ts" }, resultText: "code", isError: false }] },
			},
		});
		expect(jsView.kind).toBe("eval");
		if (jsView.kind === "eval") {
			expect(jsView.output).toBe("ok");
			expect(jsView.innerCallCount).toBe(1);
			expect(jsView.children?.[0].kind).toBe("read");
		}
	});

	test("describeTool maps current task sync/async lanes and allocated async scopes", () => {
		const mixed = describeTool({
			id: "t-task-mixed",
			name: "task",
			status: "completed",
			args: {
				context: "共享背景",
				sync: { agent: "devops", name: "mainline", task: "实现主路径", solutionSpace: "narrow" },
				async: [
					{ agent: "qa", name: "tests", task: "编写测试", solutionSpace: "narrow" },
					{ agent: "scout", task: "检查兼容性", solutionSpace: "open" },
				],
			},
			details: {
				result: {
					sync: { role: "devops", sameSession: true, scope: "main" },
					async: [
						{ scope: "qa-tests", role: "qa", model: "@task" },
						{ scope: "scout-1", role: "scout", model: "@task" },
					],
				},
			},
			result: "mixed started",
		});
		expect(mixed.kind).toBe("workflow");
		if (mixed.kind === "workflow") {
			expect(mixed.action).toBe("task");
			expect(mixed.execution).toBe("mixed");
			expect(mixed.scopeName).toBeUndefined();
			expect(mixed.allocatedScopes).toEqual(["qa-tests", "scout-1"]);
			expect(mixed.tasks?.map((item) => [item.lane, item.role, item.scopeName])).toEqual([
				["sync", "devops", "mainline"],
				["async", "qa", "qa-tests"],
				["async", "scout", "scout-1"],
			]);
			expect(mixed.async?.map((item) => item.scopeName)).toEqual(["qa-tests", "scout-1"]);
		}

		const legacy = describeTool({
			id: "t-task-legacy",
			name: "task",
			status: "completed",
			args: { agent: "qa", task: "旧平铺任务", solutionSpace: "" },
			result: "native result",
		});
		expect(legacy.kind).toBe("task");
		if (legacy.kind === "task") {
			expect(legacy.agent).toBe("qa");
			expect(legacy.result).toBe("native result");
		}
	});

	test("ansiSegments handles carriage-return overwrite and 256/RGB colors; lineDiff handles large fallback", () => {
		const segments = ansiSegments("loading...\r\x1b[38;2;10;20;30mdone\x1b[0m");
		expect(segments.map((s) => s.text).join("")).toBe("doneing...");
		expect(segments[0].color).toBe("rgb(10, 20, 30)");

		const diff = lineDiff("x\ny", "x\nz");
		expect(diff.added).toBe(1);
		expect(diff.removed).toBe(1);
	});

	test("mergeToolBlock accepts both MessageBlock and ToolExecution without letting running overwrite completed", () => {
		const mergedFromExec = mergeToolBlock(
			{ id: "tc-1", name: "bash", status: "completed", result: "done" },
			{ id: "tc-1", name: "bash", status: "running" },
		);
		expect(mergedFromExec.status).toBe("completed");
		expect(mergedFromExec.result).toBe("done");

		const mergedFromBlock = mergeToolBlock(
			{ type: "toolCall", id: "tc-2", name: "read", status: "running", args: { path: "a.ts" } },
			{ id: "tc-2", name: "read", status: "failed", isError: true },
		);
		expect(mergedFromBlock.status).toBe("failed");
		expect(mergedFromBlock.isError).toBe(true);
	});
});

describe("web/src/lib UX helpers (step-summary, safe-links, capabilities)", () => {
	test("summarizeSteps aggregates thinking & tool kinds into compact Chinese editorial label", () => {
		expect(summarizeSteps([]).label).toBe("");
		const summary = summarizeSteps([
			{
				key: "seg-1",
				steps: [
					{ key: "s1", kind: "thinking", text: "hmm", streaming: false },
					{ key: "s2", kind: "tool", tool: { id: "1", name: "read", status: "completed" } },
					{ key: "s3", kind: "tool", tool: { id: "2", name: "edit", status: "completed" } },
					{
						key: "s4",
						kind: "tool",
						tool: { id: "3", name: "todo", status: "completed", args: { mode: "async", role: "qa", task: "x" } },
					},
				],
			},
		]);
		expect(summary.total).toBe(4);
		expect(summary.thinking).toBe(1);
		expect(summary.tools).toBe(3);
		expect(summary.label).toBe("4 步 · 1 思考 · 1 读 · 1 改 · 1 工作流");
		// `detail` is what the collapsible header appends after its own "N 步",
		// so it must never repeat the step count (regression: header rendered
		// the whole StepSummary object, i.e. `[object Object]`).
		expect(summary.detail).toBe("1 思考 · 1 读 · 1 改 · 1 工作流");
		expect(summary.detail).not.toContain("步");
	});

	test("summarizeSteps detail is empty when there are no steps", () => {
		expect(summarizeSteps([]).detail).toBe("");
	});

	test("safe-links rejects javascript:, data:, vbscript:, and control-char obfuscated URLs", () => {
		expect(sanitizeExternalUrl("https://github.com/bytedance/deer-flow")).toBe(
			"https://github.com/bytedance/deer-flow",
		);
		expect(sanitizeExternalUrl("javascript:alert(1)")).toBeNull();
		expect(sanitizeExternalUrl("java\tscript:alert(1)")).toBeNull();
		expect(sanitizeExternalUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
		expect(sanitizeExternalUrl("vbscript:msgbox(1)")).toBeNull();
		expect(externalLinkAttributes("http://127.0.0.1:37421")).toEqual({
			href: "http://127.0.0.1:37421",
			target: "_blank",
			rel: "noreferrer noopener",
		});
	});

	test("instance-capabilities normalizes transport instances and derives mode defaults", () => {
		expect(normalizeManagerInstance(null)).toBeNull();
		expect(normalizeManagerInstance({ instanceId: "" })).toBeNull();
		const inst = normalizeManagerInstance({
			instanceId: "i1",
			mode: "tui",
			session: { id: "s1", cwd: "/repo" },
		});
		expect(inst?.instanceId).toBe("i1");
		const caps = capabilitiesForSession(inst ? [inst] : [], "s1");
		expect(caps).toEqual({
			canCompose: true,
			canUseTuiSurface: true,
			canAttachments: true,
			canSlashCommands: true,
		});
		expect(capabilitiesForSession(inst ? [inst] : [], "missing")).toBeNull();
	});

	test("manager.instance_gone clears live session state while preserving session catalog and notifications", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "manager.sessions",
			sessions: [{ id: "s-old", title: "Old session", cwd: "/repo", modified: "2026-12-19T00:00:00Z" }],
		});
		state = reduceWebState(state, {
			type: "snapshot",
			session: { id: "s-live", title: "Live session", cwd: "/repo" },
			messages: [{ id: "m1", role: "user", text: "hello" }],
			busy: true,
		});
		state = reduceWebState(state, {
			type: "toast",
			level: "info",
			message: "notice",
		});
		state = reduceWebState(state, {
			type: "manager.instance_gone",
			instanceId: "inst-1",
		});
		expect(state.liveSession.session).toBeNull();
		expect(state.session).toBeNull();
		expect(state.messages).toHaveLength(0);
		expect(state.streaming).toBe(false);
		expect(state.openInteractions).toEqual([]);
		expect(state.subagents).toEqual([]);
		expect(state.sessions.map((s) => s.id)).toEqual(["s-old"]);
		expect(state.notifications.map((n) => n.message)).toEqual(["notice"]);
	});
});
