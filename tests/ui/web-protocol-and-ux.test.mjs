import { describe, expect, test } from "bun:test";
import { createInitialWebState, reduceWebState, selectModeStatus } from "../../web/src/protocol/store";
import { ansiSegments, describeTool, lineDiff, mergeToolBlock } from "../../web/src/protocol/tool-view";
import {
	createInitialWorkbenchState,
	deriveWorkbenchBadges,
	openArtifactInWorkbench,
	openSubagentInWorkbench,
	openSurfaceInWorkbench,
	reconcileWorkbenchOnSessionSwitch,
} from "../../web/src/lib/workbench";
import { matchShortcut } from "../../web/src/lib/shortcuts";
import { summarizeSteps } from "../../web/src/lib/step-summary";
import { externalLinkAttributes, sanitizeExternalUrl } from "../../web/src/lib/safe-links";
import {
	capabilitiesForSession,
	normalizeManagerInstance,
} from "../../web/src/lib/instance-capabilities";

describe("web/src/protocol store & reducers", () => {
	test("strict session isolation ignores frames from non-active sessions and clears session-scoped state on switch", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "snapshot",
			seq: 10,
			session: { id: "sess-A", title: "Session A" },
			models: [{ provider: "anthropic", id: "claude-sonnet-4.5" }],
			sessions: [{ id: "sess-A" }, { id: "sess-B" }],
			artifacts: [
				{
					id: "src/server.mjs",
					path: "src/server.mjs",
					kind: "edit",
					previous: "old line",
					content: "new line",
				},
			],
			subagents: [
				{ id: "qa-A", agent: "qa", status: "running", currentTool: "bash", toolCount: 2, tokens: 500, durationMs: 900 },
			],
			messages: [{ id: "m1", role: "user", blocks: [{ type: "text", text: "from A" }] }],
		});

		// Artifact `previous` must survive snapshot normalization for Workbench Diff.
		expect(state.artifacts[0].previous).toBe("old line");
		expect(state.artifacts[0].content).toBe("new line");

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

		// Switching sessions clears artifacts/subagents/interactions while preserving models & sessions catalog.
		state = reduceWebState(state, { type: "session.select", sessionId: "sess-B", title: "Session B" });
		expect(state.session?.id).toBe("sess-B");
		expect(state.artifacts).toEqual([]);
		expect(state.subagents).toEqual([]);
		expect(state.models).toHaveLength(1);
		expect(state.sessions).toHaveLength(2);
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

describe("web/src/lib UX helpers (workbench, shortcuts, step-summary, safe-links, capabilities)", () => {
	test("workbench state transitions and badge derivations", () => {
		let wb = createInitialWorkbenchState();
		expect(wb.open).toBe(false);

		wb = openArtifactInWorkbench(wb, "src/server.mjs");
		expect(wb).toMatchObject({ open: true, tab: "artifacts", selectedArtifactPath: "src/server.mjs" });

		wb = openSubagentInWorkbench(wb, "qa-auth");
		expect(wb).toMatchObject({ open: true, tab: "workers", selectedSubagentId: "qa-auth" });

		wb = openSurfaceInWorkbench(wb);
		expect(wb.tab).toBe("surface");

		wb = reconcileWorkbenchOnSessionSwitch(wb);
		expect(wb.selectedArtifactPath).toBeNull();
		expect(wb.selectedSubagentId).toBeNull();

		const badges = deriveWorkbenchBadges({
			artifacts: [{ id: "1" }, { id: "2" }],
			subagents: [
				{ id: "a", agent: "qa", description: "", task: "", status: "running", toolCount: 0, tokens: 0, durationMs: 0, startedAt: 0, updatedAt: 0 },
				{ id: "b", agent: "qa", description: "", task: "", status: "completed", toolCount: 0, tokens: 0, durationMs: 0, startedAt: 0, updatedAt: 0 },
			],
			overlays: [{ id: "ov1" }],
		});
		expect(badges).toEqual({
			artifactCount: 2,
			runningWorkers: 1,
			totalWorkers: 2,
			overlayCount: 1,
			prefixBreaks: 0,
			totalActive: 5,
		});
	});

	test("matchShortcut respects IME composition, editable focus guard for Cmd+B, and altKey rejection", () => {
		expect(matchShortcut({ key: "k", metaKey: true })).toBe("command-palette");
		expect(matchShortcut({ key: "K", ctrlKey: true, target: { tagName: "TEXTAREA" } })).toBe("command-palette");
		expect(matchShortcut({ key: "k", metaKey: true, isComposing: true })).toBeNull();
		expect(matchShortcut({ key: "k", metaKey: true, altKey: true })).toBeNull();
		expect(matchShortcut({ key: "b", metaKey: true })).toBe("toggle-sidebar");
		expect(matchShortcut({ key: "b", metaKey: true, target: { tagName: "INPUT" } })).toBeNull();
		expect(matchShortcut({ key: "b", metaKey: true, target: { isContentEditable: true } })).toBeNull();
		expect(matchShortcut({ key: ".", ctrlKey: true })).toBe("toggle-workbench");
		expect(matchShortcut({ key: "Escape" })).toBe("close-panel");
	});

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
});
