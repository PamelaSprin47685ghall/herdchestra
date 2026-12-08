import { describe, expect, test } from "bun:test";
import { describeTool } from "../../web/src/protocol/tool-view";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import {
	DEFAULT_WORKBENCH_WIDTH,
	clampWorkbenchWidth,
	filterArtifacts,
	findSubagentRun,
} from "../../web/src/lib/workbench";
import { buildTurnGroupsResumable } from "../../web/src/lib/build-steps";
import { buildConversationChapters } from "../../web/src/lib/conversation-outline";

describe("web/protocol/tool-view allocatedScope priority fix", () => {
	test("prefers allocated details.result.scope (qa-auth-edge) over raw args.name (auth-edge)", () => {
		const view = describeTool({
			id: "tc-1",
			name: "todo",
			status: "completed",
			args: { mode: "async", role: "qa", name: "auth-edge", task: "验证认证边界" },
			details: { result: { scope: "qa-auth-edge", mode: "async", role: "qa" } },
			result: { content: [{ type: "text", text: "QA started asynchronously: qa-auth-edge" }] },
		});
		expect(view.scopeName).toBe("qa-auth-edge");
	});

	test("uses allocated scope for unnamed async QA and falls back to args.name while running", () => {
		const unnamedDone = describeTool({
			id: "tc-2",
			name: "todo",
			status: "completed",
			args: { mode: "async", role: "qa", task: "匿名对抗测试" },
			details: { result: { scope: "qa-1" } },
		});
		expect(unnamedDone.scopeName).toBe("qa-1");

		const running = describeTool({
			id: "tc-3",
			name: "todo",
			status: "running",
			args: { mode: "async", role: "qa", name: "auth-edge", task: "运行中" },
		});
		expect(running.scopeName).toBe("auth-edge");
	});
});

describe("web/protocol/store artifact.update, subagent recentTools/tokens, and session subagentCount", () => {
	test("handles live artifact.update for active session, rejects foreign session, and clears on switch", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "snapshot",
			sessionId: "s1",
			payload: {
				session: { id: "s1", title: "Session 1", cwd: "/proj" },
				messages: [],
				artifacts: [{ id: "a0", path: "README.md", kind: "read", language: "markdown", content: "# hi" }],
				sessions: [
					{ id: "s1", title: "Session 1", cwd: "/proj", subagentCount: 3, modified: "2026-12-08T10:00:00.000Z" },
				],
			},
		});
		expect(state.artifacts).toHaveLength(1);
		expect(state.sessions[0]?.subagentCount).toBe(3);

		// Live update for matching session
		state = reduceWebState(state, {
			type: "artifact.update",
			sessionId: "s1",
			payload: {
				artifacts: [
					{ id: "a0", path: "README.md", kind: "read", language: "markdown", content: "# hi" },
					{
						id: "a1",
						path: "src/app.ts",
						kind: "edit",
						language: "typescript",
						previous: "const x = 1;",
						content: "const x = 2;",
						diff: { added: 1, removed: 1 },
					},
				],
			},
		});
		expect(state.artifacts).toHaveLength(2);
		expect(state.artifacts[1]?.path).toBe("src/app.ts");
		expect(state.artifacts[1]?.previous).toBe("const x = 1;");

		// Foreign session update MUST be ignored
		state = reduceWebState(state, {
			type: "artifact.update",
			sessionId: "s-other",
			payload: {
				artifacts: [{ id: "evil", path: "evil.ts", kind: "write", language: "typescript" }],
			},
		});
		expect(state.artifacts.map((a) => a.path)).toEqual(["README.md", "src/app.ts"]);

		// Switching session clears artifacts & subagents
		state = reduceWebState(state, {
			type: "session.switched",
			sessionId: "s2",
			payload: { session: { id: "s2", title: "Session 2" } },
		});
		expect(state.artifacts).toEqual([]);
		expect(state.subagents).toEqual([]);
	});

	test("preserves subagent recentTools and tokens across subagent.update frames", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "subagent.update",
			payload: {
				subagent: { id: "qa-1", agent: "qa", task: "check ux", status: "running", startedAt: 100 },
			},
		});
		state = reduceWebState(state, {
			type: "subagent.update",
			payload: {
				subagent: {
					id: "qa-1",
					agent: "qa",
					status: "running",
					toolCount: 3,
					tokens: 1450,
					recentTools: [
						{ name: "read", status: "completed" },
						{ name: "bash", status: "running" },
					],
				},
			},
		});
		expect(state.subagents[0]?.tokens).toBe(1450);
		expect(state.subagents[0]?.recentTools).toEqual([
			{ name: "read", status: "completed" },
			{ name: "bash", status: "running" },
		]);

		// Malformed recentTools degrades cleanly instead of crashing
		state = reduceWebState(state, {
			type: "subagent.update",
			payload: {
				subagent: { id: "qa-1", status: "running", toolCount: 4, recentTools: "not-an-array" },
			},
		});
		expect(Array.isArray(state.subagents[0]?.recentTools)).toBe(true);
	});
});

describe("web/lib/workbench pure UX helpers", () => {
	test("findSubagentRun matches exact id, qa- prefixed id, stripped prefix, running fallback, and handles empty list", () => {
		const runs = [
			{ id: "qa-done", role: "qa", task: "done", status: "completed" },
			{ id: "qa-auth-edge", role: "qa", task: "auth", status: "running" },
			{ id: "raw-worker", role: "qa", task: "raw", status: "completed" },
		];
		expect(findSubagentRun(runs, "qa-done")?.id).toBe("qa-done");
		expect(findSubagentRun(runs, "auth-edge")?.id).toBe("qa-auth-edge");
		expect(findSubagentRun(runs, "qa-raw-worker")?.id).toBe("raw-worker");
		// Fallback prefers running run
		expect(findSubagentRun(runs, null)?.id).toBe("qa-auth-edge");
		expect(findSubagentRun(runs, "missing")?.id).toBe("qa-auth-edge");
		// All completed falls back to first
		expect(findSubagentRun([runs[0], runs[2]], null)?.id).toBe("qa-done");
		expect(findSubagentRun([], "qa-done")).toBeNull();
	});

	test("clampWorkbenchWidth enforces minimum, viewport ratio maximum, and defaults on invalid input", () => {
		expect(clampWorkbenchWidth(520, 1440)).toBe(520);
		expect(clampWorkbenchWidth(200, 1440)).toBe(360);
		expect(clampWorkbenchWidth(2000, 1440)).toBe(Math.floor(1440 * 0.72));
		expect(clampWorkbenchWidth(Number.NaN, 1440)).toBe(DEFAULT_WORKBENCH_WIDTH);
		expect(clampWorkbenchWidth(-100, 1440)).toBe(DEFAULT_WORKBENCH_WIDTH);
		expect(clampWorkbenchWidth(0, 1440)).toBe(DEFAULT_WORKBENCH_WIDTH);
		// Narrow viewport clamp
		expect(clampWorkbenchWidth(600, 500)).toBe(420);
	});

	test("filterArtifacts filters by changed/read kind and case-insensitive path or name query", () => {
		const artifacts = [
			{ id: "1", path: "src/ui/Workbench.tsx", name: "Workbench.tsx", kind: "edit", language: "tsx", diff: { added: 5, removed: 2 } },
			{ id: "2", path: "src/ui/types.ts", name: "types.ts", kind: "read", language: "ts", diff: null },
			{ id: "3", path: "README.md", name: "README.md", kind: "write", language: "markdown", content: "# doc" },
			{ id: "4", path: "docs/guide.md", name: "guide.md", kind: "file", language: "markdown", previous: "old", content: "new" },
		];
		expect(filterArtifacts(artifacts, { filter: "all", query: "" })).toHaveLength(4);
		expect(filterArtifacts(artifacts, { filter: "changed", query: "" }).map((a) => a.id)).toEqual(["1", "3", "4"]);
		expect(filterArtifacts(artifacts, { filter: "read", query: "" }).map((a) => a.id)).toEqual(["2"]);
		expect(filterArtifacts(artifacts, { filter: "all", query: "  WORKBENCH " }).map((a) => a.id)).toEqual(["1"]);
		expect(filterArtifacts(artifacts, { filter: "changed", query: ".md" }).map((a) => a.id)).toEqual(["3", "4"]);
	});
});

describe("web/lib/conversation-outline buildConversationChapters", () => {
	test("extracts non-empty user turns from real GroupLog & arrays, aggregates steps/tools, truncates titles, and normalizes positions", () => {
		const groups = [
			{
				kind: "user",
				id: "u-1",
				message: {
					id: "u-1",
					role: "user",
					blocks: [{ type: "text", text: "   第一轮\n\n梳理   Web UI 架构   " }],
				},
			},
			{
				kind: "processing",
				id: "p-1",
				messages: [],
				steps: [
					{ key: "th-1", kind: "thinking", text: "plan", format: "markdown", streaming: false },
					{ key: "tl-1", kind: "tool", tool: { id: "tc1", name: "read", status: "completed" }, format: "pre", streaming: false },
				],
				segments: [
					{
						id: "seg-1",
						steps: [
							{ key: "th-1", kind: "thinking", text: "plan", format: "markdown", streaming: false },
							{ key: "tl-1", kind: "tool", tool: { id: "tc1", name: "read", status: "completed" }, format: "pre", streaming: false },
						],
					},
				],
				totalSteps: 2,
				hasStreamingStep: false,
				runningTools: 0,
				body: "done",
				bodyFinished: true,
				stepsFinished: true,
				streaming: false,
			},
			{
				kind: "boundary",
				id: "b-1",
				message: { id: "b-1", role: "compactionSummary", blocks: [] },
			},
			{
				kind: "user",
				id: "u-empty",
				message: { id: "u-empty", role: "user", blocks: [{ type: "text", text: "   \n  " }] },
			},
			{
				kind: "user",
				id: "u-2",
				message: {
					id: "u-2",
					role: "user",
					blocks: [
						{
							type: "text",
							text: "这是一段非常非常长的用户提示词用于测试章节大纲自动清洗折叠空白并在四十八字符上限处优雅截断省略号功能验证",
						},
					],
				},
			},
			{
				kind: "processing",
				id: "p-2",
				messages: [],
				steps: [
					{ key: "th-2", kind: "thinking", text: "only thought", format: "markdown", streaming: false },
				],
				segments: [
					{
						id: "seg-2",
						steps: [
							{ key: "th-2", kind: "thinking", text: "only thought", format: "markdown", streaming: false },
						],
					},
				],
				totalSteps: 1,
				hasStreamingStep: false,
				runningTools: 0,
				body: "reply",
				bodyFinished: true,
				stepsFinished: true,
				streaming: false,
			},
			{
				kind: "user",
				id: "u-3",
				message: {
					id: "u-3",
					role: "user",
					blocks: [{ type: "text", text: "最终验收" }],
				},
			},
		];

		const chapters = buildConversationChapters(groups);
		expect(chapters).toHaveLength(3);
		expect(chapters[0]).toMatchObject({
			index: 1,
			groupId: "u-1",
			title: "第一轮 梳理 Web UI 架构",
			stepCount: 2,
			hasTools: true,
			position: 0,
		});
		expect(chapters[1].index).toBe(2);
		expect(chapters[1].groupId).toBe("u-2");
		expect(chapters[1].title.length).toBeLessThanOrEqual(48);
		expect(chapters[1].title.endsWith("…")).toBe(true);
		expect(chapters[1].stepCount).toBe(1);
		expect(chapters[1].hasTools).toBe(false);
		expect(chapters[1].position).toBeCloseTo(0.5, 5);

		expect(chapters[2]).toMatchObject({
			index: 3,
			groupId: "u-3",
			title: "最终验收",
			stepCount: 0,
			hasTools: false,
			position: 1,
		});

		// Verify real persistent GroupLog produced by buildTurnGroupsResumable works seamlessly
		const { groups: groupLog } = buildTurnGroupsResumable(
			[
				{ id: "m1", role: "user", attribution: "user", blocks: [{ type: "text", text: "第一步排查" }] },
				{
					id: "m2",
					role: "assistant",
					blocks: [
						{ type: "toolCall", id: "tc-a", name: "read", args: { path: "README.md" }, result: { content: [{ type: "text", text: "ok" }] } },
						{ type: "text", text: "已完成第一步" },
					],
				},
				{ id: "m3", role: "user", attribution: "user", blocks: [{ type: "text", text: "第二步修复" }] },
			],
			null,
		);
		expect(Array.isArray(groupLog)).toBe(false);
		const fromLog = buildConversationChapters(groupLog);
		expect(fromLog).toHaveLength(2);
		expect(fromLog[0].title).toBe("第一步排查");
		expect(fromLog[0].hasTools).toBe(true);
		expect(fromLog[1].title).toBe("第二步修复");
		expect(fromLog[1].position).toBe(1);

		// Single chapter gets position 0
		expect(buildConversationChapters([groups[0]])[0]?.position).toBe(0);
		expect(buildConversationChapters([])).toEqual([]);
	});
});
