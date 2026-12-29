import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compactModelName, modelNickname } from "../../web/src/lib/model-display";
import { describeTool, inlineSingleLineArg, mergeToolBlock } from "../../web/src/protocol/tool-view";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import {
	buildTurnGroupsResumable,
	countRunningTools,
	isStepGroupActive,
} from "../../web/src/lib/build-steps";
import {
	bookmarkScrollLeft,
	buildTurnPages,
	computePageLayout,
	computeThreePaneFocus,
	nextPageOverride,
	turnBookmarks,
	resolvePagePaneState,
	turnIndexAt,
	turnScrollTarget,
} from "../../web/src/lib/turn-pages";
import {
	resolveComposerTone,
	resolveSessionTone,
	resolveStepsTone,
	resolveToolTone,
} from "../../web/src/lib/botanical-tone";
import {
	INITIAL_TOOL_ACCORDION,
	reduceToolAccordion,
	resolveOpenToolKey,
	toolHasResult,
} from "../../web/src/lib/tool-accordion";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createHostTickets } from "../../src/ui/tickets/host-tickets.mjs";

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

	test("maps allocated scopes onto current single and multiple async task items", () => {
		const single = describeTool({
			id: "tc-task-1",
			name: "task",
			status: "completed",
			args: {
				context: "共享背景",
				async: [{ agent: "qa", name: "auth-edge", task: "验证认证边界", solutionSpace: "" }],
			},
			details: { result: { scope: "qa-auth-edge", role: "qa", model: "@task" } },
			result: { content: [{ type: "text", text: "QA started: qa-auth-edge" }] },
		});
		expect(single.kind).toBe("workflow");
		if (single.kind === "workflow") {
			expect(single.action).toBe("task");
			expect(single.execution).toBe("async");
			expect(single.scopeName).toBe("qa-auth-edge");
			expect(single.allocatedScopes).toEqual(["qa-auth-edge"]);
			expect(single.tasks?.[0].scopeName).toBe("qa-auth-edge");
			expect(single.async?.[0].scopeName).toBe("qa-auth-edge");
		}

		const multi = describeTool({
			id: "tc-task-2",
			name: "task",
			status: "completed",
			args: {
				context: "共享背景",
				async: [
					{ agent: "qa", name: "one", task: "第一项", solutionSpace: "" },
					{ agent: "devops", name: "two", task: "第二项", solutionSpace: "" },
				],
			},
			details: {
				result: {
					scopes: [
						{ scope: "qa-one", role: "qa", model: "@task" },
						{ scope: "devops-two", role: "devops", model: "@task" },
					],
				},
			},
			result: { content: [{ type: "text", text: "started" }] },
		});
		expect(multi.kind).toBe("workflow");
		if (multi.kind === "workflow") {
			expect(multi.execution).toBe("async");
			expect(multi.scopeName).toBeUndefined();
			expect(multi.allocatedScopes).toEqual(["qa-one", "devops-two"]);
			expect(multi.tasks?.map((item) => item.scopeName)).toEqual(["qa-one", "devops-two"]);
			expect(multi.async?.map((item) => item.scopeName)).toEqual(["qa-one", "devops-two"]);
		}
	});

	test("maps mixed async allocated scopes without inventing a single top-level scope", () => {
		const mixed = describeTool({
			id: "tc-task-3",
			name: "task",
			status: "completed",
			args: {
				context: "共享背景",
				sync: { agent: "devops", name: "mainline", task: "实现主路径", solutionSpace: "narrow" },
				async: [{ agent: "qa", name: "tests", task: "编写测试", solutionSpace: "narrow" }],
			},
			details: {
				result: {
					sync: { role: "devops", sameSession: true, scope: "main" },
					async: [{ scope: "qa-tests", role: "qa", model: "@task" }],
				},
			},
			result: { content: [{ type: "text", text: "mixed started" }] },
		});
		expect(mixed.kind).toBe("workflow");
		if (mixed.kind === "workflow") {
			expect(mixed.execution).toBe("mixed");
			expect(mixed.scopeName).toBeUndefined();
			expect(mixed.allocatedScopes).toEqual(["qa-tests"]);
			expect(mixed.tasks?.map((item) => item.scopeName)).toEqual(["mainline", "qa-tests"]);
			expect(mixed.async?.[0].scopeName).toBe("qa-tests");
		}

		const legacy = describeTool({
			id: "tc-task-4",
			name: "task",
			status: "completed",
			args: { context: "c", tasks: [{ agent: "qa", task: "旧协议", solutionSpace: "" }] },
			result: "native task result",
		});
		expect(legacy.kind).toBe("task");
		if (legacy.kind === "task") {
			expect(legacy.result).toBe("native task result");
		}
	});
});

describe("web/protocol/store subagent recentTools/tokens and session subagentCount", () => {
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

describe("ProcessingSteps end-state / closed-state contract (正在执行 → 已执行)", () => {
	test("isStepGroupActive truth table across isLastGroup x sessionStreaming x hasBody x runningStepsOrTools", () => {
		const rows = [
			// Idle session is NEVER active — even on last group with no final body (abort, tool-only, break, error)
			{ isLastGroup: true, sessionStreaming: false, hasBody: false, runningStepsOrTools: false, want: false },
			{ isLastGroup: true, sessionStreaming: false, hasBody: true, runningStepsOrTools: false, want: false },
			{ isLastGroup: true, sessionStreaming: false, hasBody: false, runningStepsOrTools: true, want: false },
			{ isLastGroup: false, sessionStreaming: false, hasBody: false, runningStepsOrTools: false, want: false },
			// Streaming session: active while running steps/tools OR on last group before body starts
			{ isLastGroup: true, sessionStreaming: true, hasBody: false, runningStepsOrTools: false, want: true },
			{ isLastGroup: true, sessionStreaming: true, hasBody: false, runningStepsOrTools: true, want: true },
			{ isLastGroup: true, sessionStreaming: true, hasBody: true, runningStepsOrTools: true, want: true },
			// Streaming final answer body after all steps/tools completed -> closes cleanly to 已执行
			{ isLastGroup: true, sessionStreaming: true, hasBody: true, runningStepsOrTools: false, want: false },
			// Historical earlier turn while new turn streams -> stays closed
			{ isLastGroup: false, sessionStreaming: true, hasBody: false, runningStepsOrTools: false, want: false },
			{ isLastGroup: false, sessionStreaming: true, hasBody: true, runningStepsOrTools: false, want: false },
		];
		for (const row of rows) {
			expect(
				isStepGroupActive(row),
				JSON.stringify(row),
			).toBe(row.want);
		}
	});

	test("trailing herdSkill receipt after the final assistant answer must NOT wrap that answer inside ProcessingSteps", () => {
		const { groups } = buildTurnGroupsResumable(
			[
				{ id: "u1", role: "user", attribution: "user", blocks: [{ type: "text", text: "跑一下" }] },
				{
					id: "a1",
					role: "assistant",
					blocks: [
						{ type: "thinking", text: "先跑" },
						{ type: "toolCall", id: "tc-1", name: "bash", args: { command: "ls" }, status: "completed" },
					],
				},
				{
					id: "tr1",
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "bash",
					blocks: [{ type: "text", text: "main.mjs\nREADME.md" }],
				},
				{
					id: "a2",
					role: "assistant",
					blocks: [{ type: "text", text: "本地目录包含 main.mjs 和 AGENTS.md。" }],
				},
				{
					id: "receipt-1",
					role: "user",
					attribution: "agent",
					herdSkill: true,
					blocks: [{ type: "text", text: "mode: DEVOPS // capability receipt" }],
				},
			],
			null,
		);
		const proc = groups.find((g) => g.kind === "processing");
		expect(proc?.kind).toBe("processing");
		if (proc?.kind !== "processing") return;
		// Final answer stays in the body pane...
		expect(proc.body).toBe("本地目录包含 main.mjs 和 AGENTS.md。");
		// ...and is NOT duplicated as a text step inside 已执行.
		const stepTexts = proc.steps.filter((s) => s.kind === "text" || s.kind === "thinking").map((s) => s.text);
		expect(stepTexts).not.toContain("本地目录包含 main.mjs 和 AGENTS.md。");
		expect(stepTexts).toContain("mode: DEVOPS // capability receipt");
	});

	test("persisted/snapshot toolCall blocks without status/result pair with toolResult and NEVER stay stuck running", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "snapshot",
			seq: 1,
			payload: {
				session: { id: "s-hist", title: "History" },
				meta: { busy: false },
				streaming: false,
				toolExecutions: {},
				messages: [
					{ id: "u1", role: "user", blocks: [{ type: "text", text: "检查代码" }] },
					{
						id: "a1",
						role: "assistant",
						blocks: [
							{ type: "thinking", text: "先读文件" },
							{ type: "toolCall", id: "tc-read", name: "read", args: { path: "src/a.mjs" } },
						],
					},
					{
						id: "tr1",
						role: "toolResult",
						toolCallId: "tc-read",
						toolName: "read",
						isError: false,
						blocks: [{ type: "text", text: "export const a = 1;" }],
					},
					{ id: "a2", role: "assistant", blocks: [{ type: "text", text: "检查完毕。" }] },
					// Second turn ended on a tool call (no trailing assistant body, e.g. break/abort)
					{ id: "u2", role: "user", blocks: [{ type: "text", text: "再跑个命令" }] },
					{
						id: "a3",
						role: "assistant",
						blocks: [{ type: "toolCall", id: "tc-bash", name: "bash", args: { command: "ls" } }],
					},
					{
						id: "tr2",
						role: "toolResult",
						toolCallId: "tc-bash",
						toolName: "bash",
						isError: true,
						blocks: [{ type: "text", text: "exit 1" }],
					},
				],
			},
		});

		expect(state.streaming).toBe(false);
		const { groups } = buildTurnGroupsResumable(state.messages, null);
		const processing = groups.filter((g) => g.kind === "processing");
		expect(processing).toHaveLength(2);

		// Turn 1: paired read result attached, 0 running tools, inactive
		const g1 = processing[0];
		expect(g1.runningTools).toBe(0);
		expect(countRunningTools(g1.segments, state.toolExecutions)).toBe(0);
		const readStep = g1.steps.find((s) => s.kind === "tool");
		expect(readStep?.kind === "tool" && readStep.tool.status).toBe("completed");
		expect(readStep?.kind === "tool" && describeTool(readStep.tool).kind === "read" && describeTool(readStep.tool).preview).toContain("export const a = 1;");

		// Turn 2: error toolResult paired as failed, no body, STILL inactive because session is idle!
		const g2 = processing[1];
		expect(g2.runningTools).toBe(0);
		expect(countRunningTools(g2.segments, state.toolExecutions)).toBe(0);
		const bashStep = g2.steps.find((s) => s.kind === "tool");
		expect(bashStep?.kind === "tool" && bashStep.tool.status).toBe("failed");
		expect(bashStep?.kind === "tool" && bashStep.tool.isError).toBe(true);
		expect(
			isStepGroupActive({
				isLastGroup: true,
				sessionStreaming: state.streaming,
				hasBody: Boolean(g2.body.trim()),
				runningStepsOrTools: g2.hasStreamingStep || countRunningTools(g2.segments, state.toolExecutions) > 0,
			}),
		).toBe(false);
	});

	test("live tool lifecycle: running after message_end + tool_start, closes on final body stream, and settles on aborted agent_end", () => {
		const frames = [];
		const station = createUiBridgeStation({
			capabilities: { dispatch: (event) => frames.push(JSON.parse(JSON.stringify(event))) },
			schedule: (fn) => fn(),
		});
		let web = createInitialWebState();
		const pump = () => {
			while (frames.length > 0) {
				const frame = frames.shift();
				web = reduceWebState(web, { type: frame.type, seq: frame.seq, payload: frame.payload });
			}
		};

		station.onSessionHydrate({ id: "s-live", title: "Live" }, []);
		pump();

		// Turn 1 (normal full lifecycle): thinking -> tool -> tool_end -> toolResult -> streaming final body -> agent_end
		station.onAgentEvent({ type: "agent_start" });
		station.onAgentEvent({ type: "message_start", message: { role: "assistant" } });
		station.onAgentEvent({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", delta: "先看文件" },
		});
		station.onAgentEvent({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_start", toolCallId: "call-1", toolName: "bash" },
		});
		station.onAgentEvent({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_end", toolCallId: "call-1", toolName: "bash", arguments: { command: "echo hi" } },
		});
		station.onAgentEvent({
			type: "message_end",
			message: {
				role: "assistant",
				timestamp: 10,
				content: [
					{ type: "thinking", thinking: "先看文件" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } },
				],
			},
		});
		station.onAgentEvent({
			type: "tool_execution_start",
			toolCallId: "call-1",
			toolName: "bash",
			args: { command: "echo hi" },
		});
		pump();

		// Tool IS running right now despite finalized message_end snapshot
		expect(web.streaming).toBe(true);
		let built = buildTurnGroupsResumable(web.messages, null);
		let proc = built.groups.find((g) => g.kind === "processing");
		expect(proc?.kind).toBe("processing");
		if (proc?.kind === "processing") {
			expect(countRunningTools(proc.segments, web.toolExecutions)).toBe(1);
			const toolStep = proc.steps.find((s) => s.kind === "tool");
			expect(
				toolStep?.kind === "tool" && mergeToolBlock(toolStep.tool, web.toolExecutions["call-1"]).status,
			).toBe("running");
			expect(
				isStepGroupActive({
					isLastGroup: true,
					sessionStreaming: web.streaming,
					hasBody: Boolean(proc.body.trim()),
					runningStepsOrTools: proc.hasStreamingStep || countRunningTools(proc.segments, web.toolExecutions) > 0,
				}),
			).toBe(true);
		}

		// Tool finishes, toolResult lands, final answer begins streaming -> ProcessingSteps closes to 已执行!
		station.onAgentEvent({
			type: "tool_execution_end",
			toolCallId: "call-1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "hi" }] },
			isError: false,
		});
		station.onAgentEvent({
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				isError: false,
				timestamp: 11,
				content: [{ type: "text", text: "hi" }],
			},
		});
		station.onAgentEvent({ type: "message_start", message: { role: "assistant" } });
		station.onAgentEvent({
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "已完成输出 hi。" },
		});
		pump();

		expect(web.streaming).toBe(true);
		built = buildTurnGroupsResumable(web.messages, null);
		proc = built.groups.find((g) => g.kind === "processing");
		expect(proc?.kind).toBe("processing");
		if (proc?.kind === "processing") {
			expect(proc.body).toBe("已完成输出 hi。");
			expect(countRunningTools(proc.segments, web.toolExecutions)).toBe(0);
			expect(proc.hasStreamingStep).toBe(false);
			expect(
				isStepGroupActive({
					isLastGroup: true,
					sessionStreaming: web.streaming,
					hasBody: Boolean(proc.body.trim()),
					runningStepsOrTools: proc.hasStreamingStep || countRunningTools(proc.segments, web.toolExecutions) > 0,
				}),
			).toBe(false);
		}

		// Final assistant message ends + agent_end -> completely idle & closed
		station.onAgentEvent({
			type: "message_end",
			message: { role: "assistant", timestamp: 12, content: [{ type: "text", text: "已完成输出 hi。" }] },
		});
		station.onAgentEvent({ type: "agent_end" });
		pump();
		expect(web.streaming).toBe(false);
		expect(web.meta.busy).toBe(false);

		// Turn 2 (aborted mid-tool): agent_end fires WITHOUT tool_execution_end -> must settle and close!
		station.onAgentEvent({ type: "message_end", message: { role: "user", timestamp: 20, content: "跑个会中断的命令" } });
		station.onAgentEvent({ type: "agent_start" });
		station.onAgentEvent({ type: "message_start", message: { role: "assistant" } });
		station.onAgentEvent({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_start", toolCallId: "call-abort", toolName: "bash" },
		});
		station.onAgentEvent({
			type: "message_end",
			message: {
				role: "assistant",
				timestamp: 21,
				content: [{ type: "toolCall", id: "call-abort", name: "bash", arguments: { command: "sleep 99" } }],
			},
		});
		station.onAgentEvent({
			type: "tool_execution_start",
			toolCallId: "call-abort",
			toolName: "bash",
			args: { command: "sleep 99" },
		});
		pump();
		expect(web.toolExecutions["call-abort"]?.status).toBe("running");

		station.onAgentEvent({ type: "agent_end" });
		pump();

		expect(web.streaming).toBe(false);
		expect(web.meta.busy).toBe(false);
		expect(web.toolExecutions["call-abort"]?.status).toBe("completed");
		expect(station.snapshot().toolExecutions["call-abort"]?.status).toBe("completed");

		built = buildTurnGroupsResumable(web.messages, null);
		const lastProc = built.groups.filter((g) => g.kind === "processing").at(-1);
		expect(lastProc?.kind).toBe("processing");
		if (lastProc?.kind === "processing") {
			expect(countRunningTools(lastProc.segments, web.toolExecutions)).toBe(0);
			expect(
				isStepGroupActive({
					isLastGroup: true,
					sessionStreaming: web.streaming,
					hasBody: Boolean(lastProc.body.trim()),
					runningStepsOrTools: lastProc.hasStreamingStep || countRunningTools(lastProc.segments, web.toolExecutions) > 0,
				}),
			).toBe(false);
		}
	});
});

describe("Model presentation", () => {
	test("session menus distinguish routes with the same model basename in either catalog order", () => {
		const native = { provider: "fixture-provider", id: "agy-native/gemini-4-neon", name: "Neon (AGY Native)" };
		const mac = { provider: "fixture-provider", id: "mac-hermes/gemini-4-neon", name: "Neon (Mac Hermes)" };
		const other = { ...mac, provider: "other", name: "Neon via Other" };
		for (const catalog of [[other, native, mac], [mac, native, other]]) {
			for (const { provider, id, name } of catalog) {
				expect(modelNickname({ provider, id }, catalog)).toBe(name);
			}
		}
		const saved = { provider: mac.provider, id: mac.id };
		expect(modelNickname(saved, [native, other])).toBe(mac.id);
		expect(modelNickname(saved, [])).toBe(mac.id);
		expect(modelNickname(mac, [native])).toBe(mac.name);
		const legacy = { provider: "fixture-provider", id: "gemini-4-neon" };
		expect(modelNickname(legacy, [native, mac])).toBe(legacy.id);
		expect(modelNickname(legacy, [mac])).toBe(mac.name);
		expect(modelNickname({ ...saved, provider: "" }, [other, mac])).toBe(mac.id);
	});

	test("hide a routing suffix only when the model stays identifiable", () => {
		const via = { name: "Muse Ember 1.1 via ZProxy", id: "ember", provider: "ZProxy" };
		const other = { name: "Muse Ember 1.1 via Direct", id: "ember", provider: "Direct" };
		const bare = { ...other, name: "Muse Ember 1.1" };
		expect(compactModelName(via, [via])).toBe("Muse Ember 1.1");
		expect(compactModelName(via, [via, other])).toBe(via.name);
		expect(compactModelName(via, [via, bare])).toBe(via.name);
		expect(compactModelName(bare, [via, bare])).toBe(bare.name);
		expect(compactModelName({ ...bare, name: "Notes via HTTP 2" }, [])).toBe("Notes via HTTP 2");
	});
});

describe("Continuous conversation (turn bookmarks, steering, steps and replies)", () => {
	test("pairs each user prompt with its following processing turn as 1 page and preserves leading/trailing extras", () => {
		const groups = [
			{ kind: "boundary", id: "b0", message: { id: "b0", role: "compactionSummary", summary: "已压缩" } },
			{ kind: "user", id: "u1", message: { id: "u1", role: "user", text: "第一问" } },
			{
				kind: "processing",
				id: "p1",
				messages: [],
				segments: [],
				totalSteps: 2,
				hasStreamingStep: false,
				runningTools: 0,
				steps: [],
				body: "第一答",
				streaming: false,
				bodyFinished: true,
				stepsFinished: true,
			},
			{ kind: "terminal", id: "t1", message: { id: "t1", role: "bashExecution", command: "ls" } },
			{ kind: "user", id: "u2", message: { id: "u2", role: "user", text: "第二问" } },
			{
				kind: "processing",
				id: "p2",
				messages: [],
				segments: [],
				totalSteps: 1,
				hasStreamingStep: true,
				runningTools: 1,
				steps: [],
				body: "",
				streaming: true,
				bodyFinished: true,
				stepsFinished: false,
			},
		];

		const pages = buildTurnPages(groups);
		expect(pages.map((p) => ({ id: p.id, number: p.number, hasUser: Boolean(p.user), hasProc: Boolean(p.processing), extras: p.extras.length }))).toEqual([
			{ id: "b0", number: 1, hasUser: false, hasProc: false, extras: 1 },
			{ id: "u1", number: 2, hasUser: true, hasProc: true, extras: 1 },
			{ id: "u2", number: 3, hasUser: true, hasProc: true, extras: 0 },
		]);
		expect(pages[1].preview).toBe("第一问");
		expect(pages[2].preview).toBe("第二问");

		// A leading fragment belongs to the transcript but has no prompt to bookmark.
		const bookmarks = turnBookmarks(pages);
		expect(bookmarks.map((p) => p.id)).toEqual(["u1", "u2"]);
		const withEarlier = buildTurnPages([
			{ kind: "user", id: "u0", message: { id: "u0", role: "user", text: "更早一问" } },
			...groups,
		]);
		// The same absolute bookmark still locates u1 after loading the older prompt.
		const absoluteIndex = 1;
		expect(bookmarks[absoluteIndex - 1].id).toBe("u1");
		expect(turnBookmarks(withEarlier)[absoluteIndex].id).toBe("u1");
		expect(turnBookmarks(buildTurnPages(groups.slice(0, 1)))).toHaveLength(0);
		expect(turnBookmarks([])).toHaveLength(0);
	});

	test("bookmarks keep the manually scrolled range and reveal only a clipped target", () => {
		// 26px controls and 6px connectors, with the viewport already scrolled.
		expect(bookmarkScrollLeft(96, 240, 168, 26)).toBe(96);
		expect(bookmarkScrollLeft(96, 240, 72, 26)).toBe(64);
		expect(bookmarkScrollLeft(96, 240, 328, 26)).toBe(122);
		expect(bookmarkScrollLeft(96, 240, 8, 26)).toBe(0);
		expect(bookmarkScrollLeft(0, 900, 360, 26)).toBe(0);
		// Longer labels should use their actual width.
		expect(bookmarkScrollLeft(0, 240, 216, 36)).toBe(20);
	});

	test("the reading line changes bookmarks exactly at a prompt, including long and short turns", () => {
		const tops = [48, 219, 1864, 2011];
		const lookup = (y) => turnIndexAt(tops.length, y, (i) => tops[i]);
		expect(turnIndexAt(0, 10, () => { throw new Error("empty"); })).toBe(-1);
		expect([-2, 0, 48, 218, 219, 1100, 1863, 1864, 2010, 2011, 9999].map(lookup))
			.toEqual([0, 0, 0, 0, 1, 1, 1, 2, 2, 3, 3]);
		let measurements = 0;
		expect(turnIndexAt(10000, 6789, (i) => { measurements++; return i * 10; })).toBe(678);
		expect(measurements).toBeLessThanOrEqual(14);
	});

	test("prepending history restores a prompt or the tail of a partially loaded reply", () => {
		const reading = { turnTop: 400, offset: 12, fromEnd: 1000, aligned: false };
		expect(turnScrollTarget(1412, 528, reading)).toEqual({ top: 412, space: 0 });
		// A live answer growing below the reader must not steal the viewport.
		expect(turnScrollTarget(2412, 528, reading)).toEqual({ top: 412, space: 0 });
		expect(turnScrollTarget(2412, 528, { ...reading, turnTop: 1400 })).toEqual({ top: 1412, space: 0 });
		// The leading fragment was absorbed into a turn and its DOM node disappeared.
		const fragment = { offset: -40, fromEnd: 3401, aligned: false };
		expect(turnScrollTarget(3733, 528, fragment)).toEqual({ top: 332, space: 0 });
	});

	test("explicit bookmarks align short last prompts and following resumes at the natural bottom", () => {
		const last = { turnTop: 2491, offset: 0, fromEnd: 168, aligned: true };
		expect(turnScrollTarget(2659, 528, last)).toEqual({ top: 2491, space: 360 });
		expect(turnScrollTarget(3019, 528, last)).toEqual({ top: 2491, space: 0 });
		expect(turnScrollTarget(3500, 528, last)).toEqual({ top: 2491, space: 0 });
		expect(turnScrollTarget(3500, 528, null)).toEqual({ top: 2972, space: 0 });
		expect(turnScrollTarget(300, 528, null)).toEqual({ top: 0, space: 0 });
	});

	test("user steer breaks into a new page while closing pre-steer page, whereas synthetic/agent receipts stay inside the same page", () => {
		const frames = [];
		const station = createUiBridgeStation({
			capabilities: { dispatch: (event) => frames.push(JSON.parse(JSON.stringify(event))) },
			schedule: (fn) => fn(),
		});
		let web = createInitialWebState();
		const pump = () => {
			while (frames.length > 0) {
				const frame = frames.shift();
				web = reduceWebState(web, { type: frame.type, seq: frame.seq, payload: frame.payload });
			}
		};

		station.onSessionHydrate({ id: "s-steer", title: "Steer" }, [
			{ type: "message", id: "u1", message: { role: "user", attribution: "user", content: "原始问题" } },
		]);
		pump();

		// Turn 1 starts, emits synthetic/herdSkill receipt + tool call (must stay on Page 1!)
		station.onAgentEvent({ type: "agent_start" });
		station.onAgentEvent({
			type: "message_end",
			message: { role: "user", attribution: "agent", herdSkill: true, timestamp: 1, content: "mode: INVESTIGATE" },
		});
		station.onAgentEvent({
			type: "message_end",
			message: { role: "user", synthetic: true, timestamp: 2, content: "synthetic notice" },
		});
		station.onAgentEvent({
			type: "message_end",
			message: {
				role: "assistant",
				timestamp: 3,
				content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }],
			},
		});
		station.onAgentEvent({
			type: "message_end",
			message: { role: "toolResult", toolCallId: "t1", toolName: "read", timestamp: 4, content: [{ type: "text", text: "ok" }] },
		});
		pump();

		let groups = buildTurnGroupsResumable(web.messages, null).groups;
		let pages = buildTurnPages(groups);
		expect(pages).toHaveLength(1);
		expect(pages[0].isSteer).toBe(false);

		// User sends a mid-turn STEER -> MUST break into Page 2 while session is still streaming!
		station.onAgentEvent({
			type: "message_end",
			message: { role: "user", steering: true, attribution: "user", timestamp: 5, content: "别看 a.ts，直接看 b.ts" },
		});
		station.onAgentEvent({
			type: "message_end",
			message: {
				role: "assistant",
				timestamp: 6,
				content: [
					{ type: "toolCall", id: "t2", name: "read", arguments: { path: "b.ts" } },
				],
			},
		});
		station.onAgentEvent({
			type: "tool_execution_start",
			toolCallId: "t2",
			toolName: "read",
			args: { path: "b.ts" },
		});
		pump();

		expect(web.streaming).toBe(true);
		groups = buildTurnGroupsResumable(web.messages, null).groups;
		pages = buildTurnPages(groups);
		expect(pages).toHaveLength(2);
		expect(pages[0].id).toBe("u1");
		expect(pages[0].isSteer).toBe(false);
		expect(pages[1].isSteer).toBe(true);
		expect(pages[1].preview).toBe("别看 a.ts，直接看 b.ts");

		// Pre-steer page 1 is closed (inactive), new steer page 2 is active!
		const lastGroupId = groups[groups.length - 1]?.id;
		const p1Proc = pages[0].processing;
		const p2Proc = pages[1].processing;
		expect(p1Proc && isStepGroupActive({
			isLastGroup: p1Proc.id === lastGroupId,
			sessionStreaming: web.streaming,
			hasBody: Boolean(p1Proc.body.trim()),
			runningStepsOrTools: p1Proc.hasStreamingStep || countRunningTools(p1Proc.segments, web.toolExecutions) > 0,
		})).toBe(false);
		expect(p2Proc && isStepGroupActive({
			isLastGroup: p2Proc.id === lastGroupId,
			sessionStreaming: web.streaming,
			hasBody: Boolean(p2Proc.body.trim()),
			runningStepsOrTools: p2Proc.hasStreamingStep || countRunningTools(p2Proc.segments, web.toolExecutions) > 0,
		})).toBe(true);
	});

	test("computePageLayout covers vertical 1/2/3-pane fixed modes", () => {
		// 1 栏：仅用户提问
		expect(computePageLayout({ hasSteps: false, stepsOpen: false, hasBody: false })).toEqual({ mode: "1-pane", panes: 1 });
		// 2 栏：用户提问 + 正在工作(展开)
		expect(computePageLayout({ hasSteps: true, stepsOpen: true, hasBody: false })).toEqual({ mode: "2-pane-steps", panes: 2 });
		// 2 栏：用户提问 + 正在工作(合拢，无最终输出)
		expect(computePageLayout({ hasSteps: true, stepsOpen: false, hasBody: false })).toEqual({ mode: "2-pane-steps-collapsed", panes: 2 });
		// 2 栏：用户提问 + 最终输出（无步骤）
		expect(computePageLayout({ hasSteps: false, stepsOpen: false, hasBody: true })).toEqual({ mode: "2-pane-body", panes: 2 });
		// 3 栏默认：用户提问 + 正在工作(合拢) + 最终输出(展开)
		expect(computePageLayout({ hasSteps: true, stepsOpen: false, hasBody: true })).toEqual({ mode: "3-pane-collapsed", panes: 3 });
		// 3 栏(手动点开正在工作)：用户提问 + 正在工作(展开) + 最终输出(合拢)
		expect(computePageLayout({ hasSteps: true, stepsOpen: true, hasBody: true })).toEqual({ mode: "3-pane-expanded", panes: 3 });
		// 仅一栏赢家：手动切换只改变 focus，不改变 pane 数量
		expect(computeThreePaneFocus({ hasSteps: true, hasBody: true, stepsOpen: false })).toBe("body");
		expect(computeThreePaneFocus({ hasSteps: true, hasBody: true, stepsOpen: true })).toBe("steps");
		expect(computeThreePaneFocus({ hasSteps: true, hasBody: false, stepsOpen: true })).toBeNull();
		expect(computeThreePaneFocus({ hasSteps: false, hasBody: true, stepsOpen: true })).toBeNull();
	});
});

describe("ConversationView 1/2/3-pane state machine & Clearlooks full-app sweep", () => {
	test("resolvePagePaneState + nextPageOverride truth table guarantees strict 3-pane mutual exclusion and clean 2->3 auto-collapse", () => {
		// 1 栏：仅用户提问
		expect(resolvePagePaneState({ hasSteps: false, hasOutput: false, stepRunning: false })).toEqual({
			panes: 1, mode: "1-pane", isThreePane: false, stepsExpanded: false, bodyExpanded: false, focus: null,
		});
		// 2 栏：无步骤仅输出
		expect(resolvePagePaneState({ hasSteps: false, hasOutput: true, stepRunning: false })).toEqual({
			panes: 2, mode: "2-pane-body", isThreePane: false, stepsExpanded: false, bodyExpanded: true, focus: null,
		});
		// 2 栏：运行中步骤（默认展开）
		expect(resolvePagePaneState({ hasSteps: true, hasOutput: false, stepRunning: true })).toEqual({
			panes: 2, mode: "2-pane-steps", isThreePane: false, stepsExpanded: true, bodyExpanded: false, focus: null,
		});
		// 2 栏：用户手动合拢运行中步骤
		const collapsedRun = nextPageOverride({ target: "steps", nextOpen: false, hasOutput: false });
		expect(collapsedRun).toBe("steps-closed");
		expect(resolvePagePaneState({ hasSteps: true, hasOutput: false, stepRunning: true, override: collapsedRun })).toEqual({
			panes: 2, mode: "2-pane-steps-collapsed", isThreePane: false, stepsExpanded: false, bodyExpanded: false, focus: null,
		});
		// 2 栏：纯步骤结束态仍占满第 2 栏（避免 400px 留白洞），用户仍可手动合拢
		expect(resolvePagePaneState({ hasSteps: true, hasOutput: false, stepRunning: false })).toEqual({
			panes: 2, mode: "2-pane-steps", isThreePane: false, stepsExpanded: true, bodyExpanded: false, focus: null,
		});
		expect(resolvePagePaneState({ hasSteps: true, hasOutput: false, stepRunning: false, override: "steps-closed" }).stepsExpanded).toBe(false);
		// 3 栏：最终输出到达（override=null, stepRunning=false）-> 步骤自动合拢、最终输出展开
		expect(resolvePagePaneState({ hasSteps: true, hasOutput: true, stepRunning: false })).toEqual({
			panes: 3, mode: "3-pane-collapsed", isThreePane: true, stepsExpanded: false, bodyExpanded: true, focus: "body",
		});
		// 3 栏：用户人工点开「已执行」-> 步骤展开 + 最终输出合拢（互斥！）
		const openSteps = nextPageOverride({ target: "steps", nextOpen: true, hasOutput: true });
		expect(openSteps).toBe("steps");
		expect(resolvePagePaneState({ hasSteps: true, hasOutput: true, stepRunning: false, override: openSteps })).toEqual({
			panes: 3, mode: "3-pane-expanded", isThreePane: true, stepsExpanded: true, bodyExpanded: false, focus: "steps",
		});
		// 3 栏：用户再点「已执行」合拢 OR 点「最终输出」展开 -> 两者均切回 最终输出展开 + 步骤合拢
		expect(nextPageOverride({ target: "steps", nextOpen: false, hasOutput: true })).toBe("body");
		expect(nextPageOverride({ target: "body", nextOpen: true, hasOutput: true })).toBe("body");
		expect(resolvePagePaneState({ hasSteps: true, hasOutput: true, stepRunning: false, override: "body" })).toEqual({
			panes: 3, mode: "3-pane-collapsed", isThreePane: true, stepsExpanded: false, bodyExpanded: true, focus: "body",
		});
		// 3 栏：用户点「最终输出」合拢 -> 自动把展开位交回步骤（绝不出现两栏同时合拢留白洞）
		expect(nextPageOverride({ target: "body", nextOpen: false, hasOutput: true })).toBe("steps");
	});

	test("ProcessingSteps controlled mode never fires onOpenChange from mount/render effects", () => {
		const source = readFileSync(new URL("../../web/src/components/conversation/steps.tsx", import.meta.url), "utf8");
		expect(source).toContain("currentOpen");
		expect(source).toContain("open?: boolean");
		// Only setOpen (user trigger) calls onOpenChange; no effect calls onOpenChange!
		const effectBlocks = source.match(/useEffect\([\s\S]*?\}, \[[^\]]*\]\);/g) ?? [];
		for (const block of effectBlocks) {
			expect(block.includes("onOpenChange")).toBe(false);
		}
	});

	test("Clearlooks carpet-sweep covers chrome, frames, bars, wells, buttons, progress, and framed tool sub-boxes with zero Android hairlines", () => {
		const css = readFileSync(new URL("../../web/src/styles/app.css", import.meta.url), "utf8");
		for (const cls of [
			".clearlooks-chrome",
			".clearlooks-frame",
			".clearlooks-bar",
			".clearlooks-well",
			".clearlooks-input",
			".clearlooks-btn",
			".clearlooks-progress",
			".clearlooks-subframe",
		]) {
			expect(css, `missing ${cls}`).toContain(cls);
		}
		expect(css).not.toContain(".tool-icon-plate");
		expect(css).toMatch(/\.tool-card\s*\{[^}]*border:\s*1px solid/s);
		expect(css).toMatch(/\.tool-card\s*\{[^}]*border-radius:\s*7px/s);
		const view = readFileSync(new URL("../../web/src/components/ConversationView.tsx", import.meta.url), "utf8");
		expect(view).toContain("resolvePagePaneState");
		expect(view).toContain("clearlooks-frame");
		expect(view).toContain("clearlooks-bar");
		expect(view).toContain("clearlooks-well");
		expect(view).toContain('data-slot="turn-page-body"');
		expect(view).toContain("data-body-open=");
		expect(view).not.toContain("border-b border-border/70");
		expect(view).not.toContain("border-t border-border/70");
		for (const [rel, expectedClass] of [
			["../../web/src/components/TopHeader.tsx", "clearlooks-chrome"],
			["../../web/src/components/conversation/TurnPager.tsx", "clearlooks-chrome"],
			["../../web/src/components/SessionSidebar.tsx", "clearlooks-subframe"],
			["../../web/src/components/ComposerDock.tsx", "clearlooks-chrome"],
			["../../web/src/components/composer/model-controls.tsx", "clearlooks-btn"],
			["../../web/src/components/InteractionInline.tsx", 'data-slot="interaction-card"'],
			["../../web/src/components/SubagentView.tsx", "clearlooks-frame"],
			["../../web/src/components/ToolStepCard.tsx", "clearlooks-well"],
		]) {
			const src = readFileSync(new URL(rel, import.meta.url), "utf8");
			expect(src, `${rel} missing ${expectedClass}`).toContain(expectedClass);
		}
		const toolSrc = readFileSync(new URL("../../web/src/components/ToolStepCard.tsx", import.meta.url), "utf8");
		expect(toolSrc).not.toContain("tool-icon-plate");
		// The round number belongs to the gutter. Only steering needs a visible user header.
		expect(view).toContain("用户提问");
		expect(view).toContain("用户插话");
		expect(view).toContain("最终输出");
		const userSection = view.match(/data-slot="turn-page-section-user"[\s\S]*?<\/section>/)?.[0] ?? "";
		expect(userSection).not.toContain("data-extended");
		expect(userSection).not.toContain("#{number}");
		expect(userSection).toContain('className="sr-only">用户提问');
		expect(userSection).toContain("clearlooks-frame");
		expect(userSection).toContain("clearlooks-bar");
		expect(userSection).toContain("clearlooks-well");
		expect(userSection).not.toContain('flex min-h-0 flex-1 flex-col overflow-hidden"');
	});

	test("mid-turn fileMention/compactionSummary merges continuing assistant turn into the same user page (never spawns a user-less page)", () => {
		const { groups } = buildTurnGroupsResumable([
			{ id: "u1", role: "user", blocks: [{ type: "text", text: "读完文件再总结" }], text: "读完文件再总结" },
			{ id: "a1", role: "assistant", blocks: [{ type: "thinking", text: "先看文件" }, { type: "toolCall", id: "t1", name: "read", args: { path: "README.md" }, status: "completed" }] },
			{ id: "tr1", role: "toolResult", toolCallId: "t1", toolName: "read", blocks: [{ type: "text", text: "readme" }] },
			{ id: "fm1", role: "fileMention", path: "README.md" },
			{ id: "a2", role: "assistant", blocks: [{ type: "text", text: "最终总结内容" }] },
		], null);
		const pages = buildTurnPages(groups);
		expect(pages).toHaveLength(1);
		expect(pages[0]?.user?.id).toBe("u1");
		expect(pages[0]?.extras).toHaveLength(1);
		expect(pages[0]?.processing?.totalSteps).toBeGreaterThanOrEqual(2);
		expect(pages[0]?.processing?.body).toBe("最终总结内容");
	});

	test("submitComposerTicket supports interrupt (abort -> sendUserMessage), steer, aside, followUp and independent stop", async () => {
		const order = [];
		const sent = [];
		const tickets = createHostTickets({
			pi: {
				sendUserMessage: async (content, opts) => {
					order.push("send");
					sent.push({ content, opts });
				},
			},
			ctx: {
				abort: async () => {
					await Promise.resolve();
					order.push("abort");
				},
			},
			userAbort: () => {
				order.push("userAbort");
			},
		});
		const r1 = await tickets.submitComposerTicket({ text: "立刻停下换方向", mode: "interrupt" });
		expect(r1).toEqual({ ok: true });
		expect(order).toEqual(["userAbort", "abort", "send"]);
		expect(sent[0]).toEqual({ content: "立刻停下换方向", opts: undefined });

		const r2 = await tickets.submitComposerTicket({ text: "顺路看下测试", mode: "steer" });
		expect(r2).toEqual({ ok: true });
		expect(sent[1]).toEqual({ content: "顺路看下测试", opts: { deliverAs: "steer" } });

		const r3 = await tickets.submitComposerTicket({ text: "做完再发版", mode: "followUp" });
		expect(r3).toEqual({ ok: true });
		expect(sent[2]).toEqual({ content: "做完再发版", opts: { deliverAs: "followUp" } });

		expect(await tickets.submitComposerTicket({ text: "补充", mode: "aside" })).toEqual({ ok: true });
		expect(sent[3]).toEqual({ content: "补充", opts: { deliverAs: "aside" } });
		expect(order).toEqual(["userAbort", "abort", "send", "send", "send", "send"]);
		expect(await tickets.abortSessionTicket()).toEqual({ ok: true });
		expect(order.slice(-2)).toEqual(["userAbort", "abort"]);
		expect(sent).toHaveLength(4);
	});

	test("ComposerDock keeps stop independent of the four delivery actions", () => {
		const composer = readFileSync(new URL("../../web/src/components/ComposerDock.tsx", import.meta.url), "utf8");
		expect(composer).toMatch(/\{busy && \([\s\S]*?onClick=\{onAbort\}[\s\S]*?\{busy && hasContent && \(/);
		expect(composer).toContain("DELIVERY_MODES.map");
		expect(composer).toContain("sendWithAttachments(text, mode)");
		expect(composer).toContain('data-default={mode === action || undefined}');
	});

	test("zero dual-skin audit: no DeerFlow CodeBlock / MessageResponse / shadcn Button/Badge/Input/Textarea left in web components", () => {
		const unifiedFiles = [
			"../../web/src/components/ToolStepCard.tsx",
			"../../web/src/components/IncremarkMessage.tsx",
			"../../web/src/components/SubagentView.tsx",
			"../../web/src/components/tool/TerminalView.tsx",
			"../../web/src/components/tool/DiffView.tsx",
			"../../web/src/components/InteractionInline.tsx",
			"../../web/src/components/interaction/typed-dialogs.tsx",
			"../../web/src/components/interaction/ask-dialog.tsx",
			"../../web/src/components/interaction/form-dialog.tsx",
			"../../web/src/components/composer/overlays.tsx",
			"../../web/src/components/TopHeader.tsx",
			"../../web/src/components/SessionSidebar.tsx",
			"../../web/src/components/AppShell.tsx",
		];
		const forbidden = /@herd\/deer-flow-ui\/ui\/(?:button|badge|input|textarea)|from "@herd\/deer-flow-ui\/ai-elements\/(?:code-block|message)"/;
		for (const rel of unifiedFiles) {
			const src = readFileSync(new URL(rel, import.meta.url), "utf8");
			expect(forbidden.test(src), `dual-skin import leaked in ${rel}`).toBe(false);
		}
		// Shared CodeFrame owns highlighted code across both Markdown and ToolStepCard.
		// Inside ToolStepCard, tool bodies render flush (embedded) with ZERO nested sub-cards.
		const tool = readFileSync(new URL("../../web/src/components/ToolStepCard.tsx", import.meta.url), "utf8");
		const md = readFileSync(new URL("../../web/src/components/IncremarkMessage.tsx", import.meta.url), "utf8");
		expect(tool).toContain("CodeFrame");
		expect(tool).toContain("embedded");
		expect(tool).not.toContain("clearlooks-subframe");
		expect(md).toContain("CodeFrame");
		// Bottom bar model & thinking controls use the exact same Clearlooks button + popover menu (no native <select>).
		const modelControls = readFileSync(
			new URL("../../web/src/components/composer/model-controls.tsx", import.meta.url),
			"utf8",
		);
		expect(modelControls).not.toContain("<select");
		expect(modelControls).toContain('aria-label="切换模型"');
		expect(modelControls).toContain('aria-label="思考强度"');
		expect(modelControls).toContain('ariaLabel="思考强度列表"');

		// Global typography contract: Noto Serif CJK SC (proportional prose) with upright
		// Noto Sans CJK SC as its italic face, Sarasa Term SC (monospace tools/code) + ligatures,
		// and zero built-in or synthetic italic anywhere.
		const css = readFileSync(new URL("../../web/src/styles/app.css", import.meta.url), "utf8");
		expect(css).toContain('"Noto Serif CJK SC"');
		expect(css).toContain('"Noto Sans CJK SC"');
		expect(css).toContain('"Sarasa Term SC"');
		expect(css).toContain("font-synthesis-style: none");
		expect(css).toContain('"calt" 1, "liga" 1, "dlig" 1');
		expect(css).not.toContain("font-variant-ligatures: none");
		expect(css).toMatch(/\.tool-card\s*\{[^}]*font-family:\s*var\(--font-mono\)/s);
		expect(md).toContain("SHARED_TYPOGRAPHY");
		expect(md).toContain("var(--font-serif)");
		expect(md).toContain("var(--font-mono)");

		const prepareFonts = readFileSync(new URL("../../web/scripts/prepare-fonts.mjs", import.meta.url), "utf8");
		expect(prepareFonts).toContain('"Noto Serif CJK SC"');
		expect(prepareFonts).toContain("font-style: italic;");
		expect(prepareFonts).toContain("SARASA_LATIN_ITALIC_VARIANTS");
		expect(prepareFonts).toContain("LATIN_ITALIC_SUBSET");
		expect(prepareFonts).toContain("monoItalicCjkCss");

		// Optional webfont dependencies declared in both root and web manifests.
		const rootPkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
		const webPkg = JSON.parse(readFileSync(new URL("../../web/package.json", import.meta.url), "utf8"));
		expect(rootPkg.optionalDependencies?.["@fontsource-variable/noto-serif-sc"]).toBeTruthy();
		expect(rootPkg.optionalDependencies?.["@fontsource-variable/noto-sans-sc"]).toBeTruthy();
		expect(rootPkg.optionalDependencies?.["cn-font-split"]).toBeTruthy();
		expect(webPkg.optionalDependencies?.["@fontsource-variable/noto-serif-sc"]).toBeTruthy();
		expect(webPkg.optionalDependencies?.["@fontsource-variable/noto-sans-sc"]).toBeTruthy();
		expect(webPkg.optionalDependencies?.["cn-font-split"]).toBeTruthy();

		// ThinkingStepCard is always expanded (zero collapse state) and uses logical italic.
		const stepsSrc = readFileSync(new URL("../../web/src/components/conversation/steps.tsx", import.meta.url), "utf8");
		const thinkingBlock = stepsSrc.match(/function ThinkingStepCard[\s\S]*?\n\}/)?.[0] ?? "";
		expect(thinkingBlock).toContain('data-slot="thinking-step"');
		expect(thinkingBlock).toContain("italic");
		expect(thinkingBlock).not.toContain("Collapsible");
		expect(thinkingBlock).not.toContain("ChevronDownIcon");

		// Only live sessions expose close, and the first selection must not shut them down.
		const sidebarSrc = readFileSync(new URL("../../web/src/components/SessionSidebar.tsx", import.meta.url), "utf8");
		expect(sidebarSrc).toContain('data-slot="session-actions"');
		expect(sidebarSrc).toContain('onClose={isLive ? () => onCloseInstance(session.id) : undefined}');
		expect(sidebarSrc).toMatch(/if \(!confirming\) \{\s*event.preventDefault\(\);\s*setConfirming\(true\);\s*return;\s*\}\s*onClose\(\)/);
		expect(sidebarSrc).toContain("if (!open) setConfirming(false)");
	});

	test("two-mode tool accordion (follow ⇄ review): follow tracks latest result; review ignores auto open/close; bottom-scroll or clicking latest resumes follow", () => {
		expect(toolHasResult({ id: "t0", name: "bash", status: "running" })).toBe(false);
		expect(toolHasResult({ id: "t0", name: "bash", status: "running", partialResult: "   " })).toBe(false);
		expect(toolHasResult({ id: "t0", name: "bash", status: "running", partialResult: "line 1" })).toBe(true);
		expect(toolHasResult({ id: "t0", name: "bash", status: "completed", result: "" })).toBe(true);
		expect(toolHasResult({ id: "t0", name: "bash", status: "running", isError: true })).toBe(true);

		let mode = INITIAL_TOOL_ACCORDION;
		expect(mode).toEqual({ mode: "follow" });

		// 1) Follow mode: newest running with no result -> 0 open; T0 finishes -> T0 open
		expect(resolveOpenToolKey([{ key: "t0", hasResult: false }], mode)).toBeNull();
		expect(resolveOpenToolKey([{ key: "t0", hasResult: true }], mode)).toBe("t0");

		// 2) Follow mode: T1 starts without result -> 次新 T0 stays open, 最新 T1 stays collapsed
		const step3 = [
			{ key: "t0", hasResult: true },
			{ key: "t1", hasResult: false },
		];
		expect(resolveOpenToolKey(step3, mode)).toBe("t0");

		// 3) Follow mode: T1 gets result -> 次新 T0 collapses, 最新 T1 expands
		const step4 = [
			{ key: "t0", hasResult: true },
			{ key: "t1", hasResult: true },
		];
		expect(resolveOpenToolKey(step4, mode)).toBe("t1");

		// 4) User manually expands older T0 -> enters review mode, T1 collapses
		const step5 = [
			{ key: "t0", hasResult: true },
			{ key: "t1", hasResult: true },
			{ key: "t2", hasResult: false },
		];
		mode = reduceToolAccordion(mode, { type: "toggle", key: "t0", nextOpen: true, items: step5 });
		expect(mode).toEqual({ mode: "review", pinnedKey: "t0" });
		expect(resolveOpenToolKey(step5, mode)).toBe("t0");

		// 5) Review mode IGNORES incoming tool completions (T2 finishes, T3 finishes -> T0 stays open!)
		const step6 = [
			{ key: "t0", hasResult: true },
			{ key: "t1", hasResult: true },
			{ key: "t2", hasResult: true },
			{ key: "t3", hasResult: true },
		];
		expect(resolveOpenToolKey(step6, mode)).toBe("t0");

		// 6) In review mode, manually collapsing T0 keeps ALL collapsed even as T4 completes!
		mode = reduceToolAccordion(mode, { type: "toggle", key: "t0", nextOpen: false, items: step6 });
		expect(mode).toEqual({ mode: "review", pinnedKey: null });
		const step7 = [...step6, { key: "t4", hasResult: true }];
		expect(resolveOpenToolKey(step7, mode)).toBeNull();

		// 7) Clicking the latest tool (T4) restores follow mode!
		mode = reduceToolAccordion(mode, { type: "toggle", key: "t4", nextOpen: true, items: step7 });
		expect(mode).toEqual({ mode: "follow" });
		expect(resolveOpenToolKey(step7, mode)).toBe("t4");

		// 8) Enter review on T1, then manually scroll to bottom (`reach_bottom`) -> restores follow mode!
		mode = reduceToolAccordion(mode, { type: "toggle", key: "t1", nextOpen: true, items: step7 });
		expect(mode).toEqual({ mode: "review", pinnedKey: "t1" });
		mode = reduceToolAccordion(mode, { type: "reach_bottom" });
		expect(mode).toEqual({ mode: "follow" });
		expect(resolveOpenToolKey(step7, mode)).toBe("t4");

		// 9) In review mode while latest T5 has no result yet, clicking latest T5 also restores follow mode (opens 次新 T4)!
		const step8 = [...step7, { key: "t5", hasResult: false }];
		mode = reduceToolAccordion(mode, { type: "toggle", key: "t0", nextOpen: true, items: step8 });
		expect(mode).toEqual({ mode: "review", pinnedKey: "t0" });
		mode = reduceToolAccordion(mode, { type: "toggle", key: "t5", nextOpen: true, items: step8 });
		expect(mode).toEqual({ mode: "follow" });
		expect(resolveOpenToolKey(step8, mode)).toBe("t4");
	});

	test("tool calls flow at natural height (no inner vertical scroll) with sticky bottom title bars", () => {
		const toolSrc = readFileSync(new URL("../../web/src/components/ToolStepCard.tsx", import.meta.url), "utf8");
		const codeSrc = readFileSync(new URL("../../web/src/components/tool/CodeFrame.tsx", import.meta.url), "utf8");
		const termSrc = readFileSync(new URL("../../web/src/components/tool/TerminalView.tsx", import.meta.url), "utf8");
		const diffSrc = readFileSync(new URL("../../web/src/components/tool/DiffView.tsx", import.meta.url), "utf8");
		const stepsSrc = readFileSync(new URL("../../web/src/components/conversation/steps.tsx", import.meta.url), "utf8");
		const blocksSrc = readFileSync(new URL("../../web/src/components/conversation/content-blocks.tsx", import.meta.url), "utf8");
		const mdSrc = readFileSync(new URL("../../web/src/components/IncremarkMessage.tsx", import.meta.url), "utf8");
		const changesSrc = readFileSync(new URL("../../web/src/components/SubagentView.tsx", import.meta.url), "utf8");
		const convSrc = readFileSync(new URL("../../web/src/components/ConversationView.tsx", import.meta.url), "utf8");
		const css = readFileSync(new URL("../../web/src/styles/app.css", import.meta.url), "utf8");

		// Title bar lives BELOW the body inside ToolStepCard, with upward-expand chevron and data-open state.
		const bodyPos = toolSrc.indexOf('data-slot="tool-card-body"');
		const footerPos = toolSrc.indexOf('data-slot="tool-card-footer"');
		expect(bodyPos).toBeGreaterThan(-1);
		expect(footerPos).toBeGreaterThan(bodyPos);
		expect(toolSrc).toContain("ChevronRightIcon");
		expect(toolSrc).toContain("data-open={currentOpen ? \"true\" : \"false\"}");
		const bodyTag = toolSrc.match(/data-slot="tool-card-body"[^>]*>/)?.[0] ?? "";
		expect(bodyTag).toContain("overflow-clip");
		expect(bodyTag).not.toContain("overflow-hidden");

		// No vertical height caps / inner vertical scrollbars on tool cards, code, terminal, diff, md code, or reports.
		expect(toolSrc).not.toMatch(/max-h-/);
		expect(toolSrc).not.toMatch(/overflow-auto|overflow-y-auto/);
		expect(codeSrc).toContain('maxHeightClass = ""');
		expect(codeSrc).toContain('"overflow-x-auto"');
		expect(termSrc).not.toMatch(/max-h-/);
		expect(termSrc).not.toMatch(/overflow-auto|overflow-y-auto/);
		expect(diffSrc).not.toMatch(/max-h-/);
		expect(diffSrc).toContain("overflow-x-auto");
		expect(diffSrc).not.toContain("overflow-auto");
		expect(mdSrc).not.toMatch(/max-h-/);
		expect(stepsSrc).not.toMatch(/max-h-72/);
		expect(changesSrc).not.toMatch(/max-h-64/);
		expect(blocksSrc).toContain('headerPosition="bottom"');
		expect(blocksSrc).toContain('data-open="true"');

		// Sticky footer CSS + single-source --tool-bg + overflow: clip (never overflow: hidden).
		expect(css).toMatch(/\.tool-card\s*\{[^}]*overflow:\s*clip/s);
		expect(css).not.toMatch(/\.tool-card\s*\{[^}]*overflow:\s*hidden/s);
		expect(css).toMatch(/\.tool-card-footer\s*\{[^}]*position:\s*sticky/s);
		expect(css).toMatch(/\.tool-card-footer\s*\{[^}]*background-color:\s*var\(--tool-bg,\s*var\(--card\)\)/s);
		expect(stepsSrc).toContain("--steps-scroll-pad");
		expect(convSrc).toContain("--steps-scroll-pad");
	});

	test("ThinkingStepCard footer is sticky at bottom and all step footers share unified typography & single-line inline arg rule", () => {
		const toolSrc = readFileSync(new URL("../../web/src/components/ToolStepCard.tsx", import.meta.url), "utf8");
		const stepsSrc = readFileSync(new URL("../../web/src/components/conversation/steps.tsx", import.meta.url), "utf8");
		const termSrc = readFileSync(new URL("../../web/src/components/tool/TerminalView.tsx", import.meta.url), "utf8");
		const css = readFileSync(new URL("../../web/src/styles/app.css", import.meta.url), "utf8");

		// ThinkingStepCard: single header rendering thinking markdown directly with top-aligned icon.
		const thinkingBlock = stepsSrc.match(/function ThinkingStepCard[\s\S]*?\n\}/)?.[0] ?? "";
		const thinkBodyPos = thinkingBlock.indexOf("IncremarkMessage");
		const thinkFooterPos = thinkingBlock.indexOf('data-slot="thinking-step-footer"');
		expect(thinkBodyPos).toBeGreaterThan(-1);
		expect(thinkFooterPos).toBeGreaterThan(-1);
		expect(thinkBodyPos).toBeGreaterThan(thinkFooterPos);
		expect(thinkingBlock).toContain("overflow-clip");
		expect(thinkingBlock).toContain("tool-card-footer");
		expect(thinkingBlock).toContain("SparklesIcon");
		expect(thinkingBlock).toContain("items-start");
		expect(thinkingBlock).not.toContain("clearlooks-well");

		// Unified step footer CSS & component reuse across ToolStepCard, TerminalView, ThinkingStepCard.
		expect(toolSrc).toContain("export function StepFooterBar");
		expect(toolSrc).toContain("step-footer-trigger");
		expect(toolSrc).toContain("step-footer-param");
		expect(termSrc).toContain("step-footer-bar");
		expect(termSrc).toContain("step-footer-title");
		expect(css).toMatch(/\.step-footer-bar,\s*\.step-footer-trigger\s*\{[^}]*font-family:\s*var\(--font-mono\)/s);
		expect(css).toMatch(/\.step-footer-bar,\s*\.step-footer-trigger\s*\{[^}]*font-size:\s*0\.8125rem/s);
		expect(css).toMatch(/\[data-slot="thinking-step"\]\s+\.tool-card-footer/);

		// Single-line inline arg rule: rejects anything containing '\n' (including trailing '\n'),
		// and bash uses its tool name as title rather than inlining the raw command as title.
		expect(inlineSingleLineArg("bun test")).toBe("bun test");
		expect(inlineSingleLineArg("  echo ok  ")).toBe("echo ok");
		expect(inlineSingleLineArg("echo a\necho b")).toBeUndefined();
		expect(inlineSingleLineArg("echo a\n")).toBeUndefined();
		expect(inlineSingleLineArg("   ")).toBeUndefined();
		expect(inlineSingleLineArg("")).toBeUndefined();

		const bashSingle = describeTool({
			id: "b1",
			name: "bash",
			status: "completed",
			args: { command: "bun test" },
		});
		expect(bashSingle.title).toBe("bash");
		const bashMulti = describeTool({
			id: "b2",
			name: "bash",
			status: "completed",
			args: { command: "echo one\necho two" },
		});
		expect(bashMulti.title).toBe("bash");
	});
});

describe("Kami-botanical semantic tones (克制红橙黄绿植物色系)", () => {
	test("resolveSessionTone: green=live running, yellow=idle, orange=needs confirmation/starting, red=active error/offline", () => {
		// Idle historical = pale yellow even when connection is healthy
		expect(resolveSessionTone({ isLive: false, isActive: false })).toBe("yellow");
		// Live non-active instance still gets calm green base
		expect(resolveSessionTone({ isLive: true, isActive: false })).toBe("green");
		// Active running = green
		expect(resolveSessionTone({ isLive: true, isActive: true })).toBe("green");
		// Active + interaction to answer = orange attention
		expect(resolveSessionTone({ isLive: true, isActive: true, hasPendingInteraction: true })).toBe("orange");
		expect(resolveSessionTone({ isLive: true, isActive: true, hasFailedSubagent: true })).toBe("orange");
		expect(resolveSessionTone({ isLive: true, isActive: true, connection: "reconnecting" })).toBe("orange");
		// Active + error/offline = red
		expect(resolveSessionTone({ isLive: true, isActive: true, hasError: true })).toBe("red");
		expect(resolveSessionTone({ isLive: true, isActive: true, connection: "offline" })).toBe("red");
		// Startup placeholder without a liverow = orange attention
		expect(resolveSessionTone({ isLive: false, isActive: false, isStarting: true })).toBe("orange");
	});

	test("resolveComposerTone: green=busy, yellow=idle, orange=queued/waiting/disabled, red=error/disconnected", () => {
		expect(resolveComposerTone({ connected: true, busy: true })).toBe("green");
		expect(resolveComposerTone({ connected: true, busy: false })).toBe("yellow");
		expect(resolveComposerTone({ connected: true, busy: true, hasQueue: true })).toBe("orange");
		expect(resolveComposerTone({ connected: true, hasPendingInteraction: true })).toBe("orange");
		expect(resolveComposerTone({ connected: true, disabled: true })).toBe("orange");
		expect(resolveComposerTone({ connected: false })).toBe("red");
		expect(resolveComposerTone({ connected: true, hasError: true })).toBe("red");
	});

	test("resolveToolTone: red=failed/error, orange=running, green=completed", () => {
		expect(resolveToolTone({ status: "failed", isError: true, kind: "bash" })).toBe("red");
		expect(resolveToolTone({ status: "running", kind: "bash" })).toBe("orange");
		expect(resolveToolTone({ status: "running", kind: "ask" })).toBe("orange");
		expect(resolveToolTone({ status: "completed", kind: "read" })).toBe("green");
		expect(resolveToolTone({ status: "completed", kind: "edit" })).toBe("green");
		expect(resolveToolTone({ status: "completed", kind: "write" })).toBe("green");
	});

	test("resolveStepsTone: red=error>waiting, orange=waiting ask, green=running, yellow=settled", () => {
		expect(resolveStepsTone({ running: true })).toBe("green");
		expect(resolveStepsTone({ running: false })).toBe("yellow");
		expect(resolveStepsTone({ running: true, hasWaiting: true })).toBe("orange");
		expect(resolveStepsTone({ running: false, hasError: true })).toBe("red");
		expect(resolveStepsTone({ running: true, hasError: true })).toBe("red");
	});

	test("HSV V-inversion palette applies botanical surfaces to left sidebar, bottom dock, and tool states (spot checks)", () => {
		const css = readFileSync(new URL("../../web/src/styles/app.css", import.meta.url), "utf8");
		// Unified semantic token names exist (single source of truth for red/orange/yellow/green)
		for (const name of [
			"--bot-green-bg",
			"--bot-yellow-bg",
			"--bot-orange-bg",
			"--bot-red-bg",
			".bot-surface",
			".bot-bar",
			".bot-dot",
			".tool-card[data-state=\"running\"]",
			".tool-card[data-state=\"error\"]",
		]) {
			expect(css, `missing ${name}`).toContain(name);
		}
		// Same logical tool stays distinguishable by tone in both light + dark plants
		expect(css).toMatch(/--bot-green-bg:\s*#[0-9a-f]{6}/i);
		expect(css).toMatch(/--bot-yellow-bg:\s*#[0-9a-f]{6}/i);
		expect(css).toMatch(/--bot-orange-bg:\s*#[0-9a-f]{6}/i);
		expect(css).toMatch(/--bot-red-bg:\s*#[0-9a-f]{6}/i);
	});

	test("dark palette is exactly derived from light (H, S, 1 - V) and both modes meet WCAG AA (>=4.5) for real text", () => {
		const css = readFileSync(new URL("../../web/src/styles/app.css", import.meta.url), "utf8");
		// Slice the two real palette blocks by their section markers (the first `:root`
		// in the file is only the --chat-max-w stub, not the light botanical palette).
		const lightStart = css.indexOf("/* Kami-Botanical Light Theme");
		const darkStart = css.indexOf("/* Kami-Botanical Dark Theme");
		const toolStart = css.indexOf("/* ── Tool rendering:");
		expect(lightStart, "light palette marker").toBeGreaterThanOrEqual(0);
		expect(darkStart, "dark palette marker").toBeGreaterThan(lightStart);
		const lightBlock = css.slice(lightStart, darkStart);
		const darkBlock = css.slice(darkStart, toolStart >= 0 ? toolStart : undefined);
		const parseTokens = (block) => {
			const map = new Map();
			for (const m of block.matchAll(/(--[\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) {
				map.set(m[1], m[2].toLowerCase());
			}
			// Tool tokens live in later :root/.dark blocks; scan whole file for pairs when absent above
			return map;
		};
		const lightTokens = parseTokens(lightBlock);
		const darkTokens = parseTokens(darkBlock);
		// Core Kami + botanical tokens must exist in BOTH modes for V-inversion audit
		const core = [
			"--parchment", "--ivory", "--sidebar", "--warm-sand", "--line", "--border-soft",
			"--near-black", "--dark-warm", "--olive", "--stone",
			"--brand", "--brand-light", "--brand-tint", "--tag-bg", "--link", "--link-hover", "--destructive",
			"--bot-green-bg", "--bot-green-bg-hover", "--bot-green-border", "--bot-green-fg", "--bot-green-dot",
			"--bot-yellow-bg", "--bot-yellow-bg-hover", "--bot-yellow-border", "--bot-yellow-fg", "--bot-yellow-dot",
			"--bot-orange-bg", "--bot-orange-bg-hover", "--bot-orange-border", "--bot-orange-fg", "--bot-orange-dot",
			"--bot-red-bg", "--bot-red-bg-hover", "--bot-red-border", "--bot-red-fg", "--bot-red-dot",
		];
		const hexToRgb = (hex) => {
			const n = hex.replace("#", "");
			return [parseInt(n.slice(0, 2), 16), parseInt(n.slice(2, 4), 16), parseInt(n.slice(4, 6), 16)];
		};
		function rgbToHsv([r, g, b]) {
			const rn = r / 255, gn = g / 255, bn = b / 255;
			const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn), d = max - min;
			let h = 0;
			if (d !== 0) {
				if (max === rn) h = 60 * (((gn - bn) / d) % 6);
				else if (max === gn) h = 60 * ((bn - rn) / d + 2);
				else h = 60 * ((rn - gn) / d + 4);
			}
			if (h < 0) h += 360;
			return [h, max === 0 ? 0 : d / max, max];
		}
		function hsvDiff(a, b) {
			const [h1, s1, v1] = rgbToHsv(hexToRgb(a));
			const [h2, s2, v2] = rgbToHsv(hexToRgb(b));
			const dh = Math.min(Math.abs(h1 - h2), 360 - Math.abs(h1 - h2));
			return { dh, ds: Math.abs(s1 - s2), dvSum: v1 + v2 };
		}
		for (const name of core) {
			const light = lightTokens.get(name);
			const dark = darkTokens.get(name);
			expect(light, `${name} light missing`).toBeTruthy();
			expect(dark, `${name} dark missing`).toBeTruthy();
			const { dh, ds, dvSum } = hsvDiff(light, dark);
			// 8-bit quantization near pure black/white destroys H/S (chroma < 1-2 LSB);
			// when either side carries essentially no absolute chroma (S*V <= 0.06),
			// hue/saturation drift is invisible and must not be asserted.
			const lightChroma = rgbToHsv(hexToRgb(light))[1] * rgbToHsv(hexToRgb(light))[2];
			const darkChroma = rgbToHsv(hexToRgb(dark))[1] * rgbToHsv(hexToRgb(dark))[2];
			if (lightChroma > 0.06 && darkChroma > 0.06) {
				expect(dh, `${name} hue drift ${light}->${dark} (${dh.toFixed(1)}deg)`).toBeLessThanOrEqual(3.5);
				expect(ds, `${name} saturation drift`).toBeLessThanOrEqual(0.02);
			}
			expect(dvSum, `${name} V not inverted (${light}->${dark}, sum=${dvSum.toFixed(3)})`).toBeGreaterThanOrEqual(0.99);
			expect(dvSum, `${name} V not inverted`).toBeLessThanOrEqual(1.01);
		}

		const relLum = ([r, g, b]) => {
			const f = (c) => {
				const x = c / 255;
				return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
			};
			return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
		};
		function contrast(a, b) {
			const la = relLum(hexToRgb(a)), lb = relLum(hexToRgb(b));
			return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
		}
		// Real user-visible text pairings only: fg token on its actual bg surface token in each mode.
		const textChecks = [
			["--near-black", "--parchment", "body ink on parchment"],
			["--near-black", "--ivory", "ink on card"],
			["--near-black", "--sidebar", "ink on sidebar"],
			["--stone", "--parchment", "muted text on parchment"],
			["--stone", "--ivory", "muted text on card"],
			["--stone", "--warm-sand", "muted text on sand chips"],
			["--brand", "--parchment", "brand accent text"],
			["--link", "--ivory", "link on card"],
			["--destructive", "--parchment", "error text on parchment"],
			["--bot-green-fg", "--bot-green-bg", "green tone text"],
			["--near-black", "--bot-green-bg", "body ink on green wash"],
			["--bot-yellow-fg", "--bot-yellow-bg", "yellow tone text"],
			["--near-black", "--bot-yellow-bg", "body ink on yellow wash"],
			["--bot-orange-fg", "--bot-orange-bg", "orange tone text"],
			["--near-black", "--bot-orange-bg", "body ink on orange wash"],
			["--bot-red-fg", "--bot-red-bg", "red tone text"],
			["--near-black", "--bot-red-bg", "body ink on red wash"],
		];
		for (const [fg, bg, label] of textChecks) {
			const l = contrast(lightTokens.get(fg), lightTokens.get(bg));
			const d = contrast(darkTokens.get(fg), darkTokens.get(bg));
			expect(l, `${label} LIGHT ${l.toFixed(2)} < 4.5`).toBeGreaterThanOrEqual(4.5);
			expect(d, `${label} DARK ${d.toFixed(2)} < 4.5`).toBeGreaterThanOrEqual(4.5);
		}
		// Primary button: ivory-on-brand in light, parchment-on-brand in dark (both real pairings)
		expect(contrast(lightTokens.get("--ivory"), lightTokens.get("--brand"))).toBeGreaterThanOrEqual(4.5);
		expect(contrast(darkTokens.get("--parchment"), darkTokens.get("--brand"))).toBeGreaterThanOrEqual(4.5);
	});

	test("cool accents stay orthogonal to the botanical base: none in components, and actively reused inside content rendering", () => {
		const css = readFileSync(new URL("../../web/src/styles/app.css", import.meta.url), "utf8");
		// Main-base chrome must not borrow raw cyan/blue/purple Tailwind utilities for shell meaning.
		const componentFiles = [
			"../../web/src/components/SessionSidebar.tsx",
			"../../web/src/components/ComposerDock.tsx",
			"../../web/src/components/TopHeader.tsx",
			"../../web/src/components/ToolStepCard.tsx",
			"../../web/src/components/conversation/steps.tsx",
			"../../web/src/components/conversation/TurnPager.tsx",
			"../../web/src/components/InteractionInline.tsx",
			"../../web/src/components/SubagentView.tsx",
		];
		const coolUtility = /(?:bg|text|border|ring|from|to|via)-(?:blue|sky|cyan|violet|purple|fuchsia|indigo)-\d+/;
		for (const rel of componentFiles) {
			const source = readFileSync(new URL(rel, import.meta.url), "utf8");
			expect(coolUtility.test(source), `${rel} leaks cool accent into botanical chrome`).toBe(false);
		}
		// Content rendering actively reuses cyan/blue/purple (orthogonal accents):
		// markdown links/headings/code/tables/lists/KaTeX + Incremark theme + file/ANSI/code surfaces.
		for (const token of [
			"--content-cyan",
			"--content-blue",
			"--content-violet",
			".incremark a",
			".incremark h1",
			".incremark code",
			".incremark th",
			".incremark .katex",
			"--ansi-blue",
			"--ansi-magenta",
			"--ansi-cyan",
			".file-type-icon",
			".shiki",
		]) {
			expect(css, `missing orthogonal content accent ${token}`).toContain(token);
		}
		const incremark = readFileSync(new URL("../../web/src/components/IncremarkMessage.tsx", import.meta.url), "utf8");
		expect(incremark).toContain("#204e96");
		expect(incremark).toContain("#5b4391");
		expect(incremark).toContain("#0e5a6d");
		expect(incremark).toContain("CodeFrame");
		const codeFrame = readFileSync(new URL("../../web/src/components/tool/CodeFrame.tsx", import.meta.url), "utf8");
		expect(codeFrame).toContain("clearlooks-code-bar");
		// Tool-kind accents are plant-derived: no blue/purple tool token remains.
		for (const toolToken of ["--tool-read", "--tool-write", "--tool-edit", "--tool-search", "--tool-web", "--tool-task", "--tool-workflow", "--tool-todo", "--tool-ask", "--tool-js"]) {
			const lightValue = css.match(new RegExp(`${toolToken}:\\s*(#[0-9a-fA-F]{6})`))?.[1];
			expect(lightValue, `${toolToken} light missing`).toBeTruthy();
			const [h] = rgbHueForTest(lightValue);
			// Botanical band only: reds/oranges through greens (H <= 175), never blue/purple (200-320).
			expect(h <= 175 || h >= 340, `${toolToken} hue ${h.toFixed(0)} (${lightValue}) is cool blue/purple, expected botanical`).toBe(true);
		}
		function rgbHueForTest(hex) {
			const n = hex.replace("#", "");
			const r = parseInt(n.slice(0, 2), 16) / 255;
			const g = parseInt(n.slice(2, 4), 16) / 255;
			const b = parseInt(n.slice(4, 6), 16) / 255;
			const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
			let h = 0;
			if (d !== 0) {
				if (max === r) h = 60 * (((g - b) / d) % 6);
				else if (max === g) h = 60 * ((b - r) / d + 2);
				else h = 60 * ((r - g) / d + 4);
			}
			if (h < 0) h += 360;
			return [h];
		}
	});
});


describe("completion bridge parity with the TUI", () => {
	test("forwards a completion list longer than 50 items instead of cutting it", () => {
		const frames = [];
		const station = createUiBridgeStation({
			capabilities: { dispatch: (event) => frames.push(JSON.parse(JSON.stringify(event))) },
			schedule: (fn) => fn(),
		});
		const items = Array.from({ length: 60 }, (_, index) => ({ value: `/cmd-${index}`, label: `/cmd-${index}` }));
		station.onTuiCompletionChanged({ open: true, prefix: "/", items, selectedIndex: 57, enterAccepts: true });

		const frame = frames.at(-1);
		expect(frame.type).toBe("completion.state");
		expect(frame.payload.items).toHaveLength(60);
		expect(frame.payload.selectedIndex).toBe(57);
	});
});
