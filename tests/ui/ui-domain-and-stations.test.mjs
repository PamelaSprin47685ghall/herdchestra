import { describe, expect, test } from "bun:test";
import {
	JS_ECHO_PREFIX,
	describeWorkflowCall,
	languageFor,
	lineNumber,
	readRange,
	stripAnsi,
	stripReplEcho,
} from "../../src/shared/tool-view.mjs";
import {
	MAX_SUBAGENTS,
	applySubagentLifecycle,
	applySubagentProgress,
	createSubagentRegistry,
	listSubagents,
} from "../../src/ui/domain/subagents.mjs";
import { collectArtifacts, mergeLiveArtifact } from "../../src/ui/domain/artifacts.mjs";
import { buildHistoryIndex } from "../../src/ui/domain/transcript.mjs";
import { parseClientCommand, toServerFrame } from "../../src/ui/domain/protocol.mjs";
import {
	buildDefaultFormData,
	parseAskHtmlForm,
	validateFormSubmission,
} from "../../src/ui/domain/html-form.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";

describe("shared/tool-view isomorphic primitives", () => {
	test("stripAnsi removes CSI colors and OSC title/hyperlink payloads without mangling CJK", () => {
		const raw = "\x1b]0;Window Title\x07\x1b[32;1m测试通过\x1b[0m \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\";
		expect(stripAnsi(raw)).toBe("测试通过 link");
		expect(stripAnsi(null)).toBe("");
	});

	test("stripReplEcho only removes fixed JS REPL header line", () => {
		expect(stripReplEcho(`${JS_ECHO_PREFIX}code)\nactual output\nline2`)).toBe("actual output\nline2");
		expect(stripReplEcho(`${JS_ECHO_PREFIX}code)`)).toBe("");
		expect(stripReplEcho("normal output\nline2")).toBe("normal output\nline2");
	});

	test("readRange & lineNumber reject negative/malformed values and bound valid ranges", () => {
		expect(lineNumber(10, 1)).toBe(10);
		expect(lineNumber("42", 1)).toBe(42);
		expect(lineNumber(-1, 1)).toBeNull();
		expect(lineNumber("3.14", 1)).toBeNull();
		expect(readRange({ offset: 10, limit: 20 })).toBe("10-29");
		expect(readRange({ offset: 10 })).toBe("10-");
		expect(readRange({ offset: -5, limit: 10 })).toBe("");
	});

	test("languageFor distinguishes base vs extended tables", () => {
		expect(languageFor("src/app.tsx", false)).toBe("tsx");
		expect(languageFor("config/bunfig.toml", false)).toBe("text");
		expect(languageFor("config/bunfig.toml", true)).toBe("toml");
	});

	test("describeWorkflowCall maps modern todo/break/goal and rejects checklist todo(phases)", () => {
		const qaSubscope = describeWorkflowCall(
			"todo",
			{ role: "qa", name: "qa-auth", task: "验证路径安全边界\n第二行详情" },
			"QA started: qa-auth",
		);
		expect(qaSubscope).toMatchObject({
			kind: "workflow",
			action: "todo",
			role: "qa",
			scopeName: "qa-auth",
			title: "QA · qa-auth",
			summary: "验证路径安全边界",
		});

		const syncDevops = describeWorkflowCall(
			"todo",
			{ mode: "sync", role: "devops", task: "实现工作台" },
			"",
		);
		expect(syncDevops).toMatchObject({
			kind: "workflow",
			action: "todo",
			mode: "sync",
			role: "devops",
			title: "同步 · DEVOPS",
		});

		// Checklist-style todo with phases MUST NOT be misclassified as workflow.
		expect(
			describeWorkflowCall("todo", { phases: [{ name: "Phase 1", tasks: [] }] }, "ok"),
		).toBeNull();
		expect(describeWorkflowCall("todo", {}, "empty")).toBeNull();

		expect(
			describeWorkflowCall(
				"break",
				{ relax: "1. read, none\n2. edit, compact 0.9 edited a.mjs" },
				"Scope exited",
			),
		).toMatchObject({
			kind: "workflow",
			action: "break",
			relax: "1. read, none\n2. edit, compact 0.9 edited a.mjs",
			title: "break · 2 项",
			summary: "Scope exited",
		});

		expect(
			describeWorkflowCall("break", { relax: "1. read, none" }, ""),
		).toMatchObject({
			kind: "workflow",
			action: "break",
			relax: "1. read, none",
			title: "break · 1 项",
			summary: "1. read, none",
		});

		// The standalone relax tool was merged into break.
		expect(describeWorkflowCall("relax", { ol: "1. read, none" }, "ok")).toBeNull();

		expect(
			describeWorkflowCall("goal", { op: "create", objective: "重构 Web UI" }, "ok"),
		).toMatchObject({
			kind: "workflow",
			action: "goal",
			op: "create",
			objective: "重构 Web UI",
			title: "goal · create",
		});

		expect(describeWorkflowCall("bash", { command: "ls" }, "")).toBeNull();
	});

	test("describeWorkflowCall maps current task lanes and rejects legacy task shapes", () => {
		const syncOnly = describeWorkflowCall(
			"task",
			{
				context: "共享背景",
				sync: { agent: "devops", name: "feature", task: "实现当前功能\n补充细节", solutionSpace: "narrow" },
			},
			"Entered sync devops",
		);
		expect(syncOnly).toMatchObject({
			kind: "workflow",
			action: "task",
			execution: "sync",
			role: "devops",
			scopeName: "feature",
			task: "实现当前功能\n补充细节",
			title: "同步 · DEVOPS · feature",
			summary: "实现当前功能",
		});
		expect(syncOnly.sync).toEqual({
			lane: "sync",
			role: "devops",
			scopeName: "feature",
			task: "实现当前功能\n补充细节",
		});
		expect(syncOnly.async).toEqual([]);
		expect(syncOnly.tasks).toEqual([syncOnly.sync]);

		const asyncSingle = describeWorkflowCall(
			"task",
			{
				context: "共享背景",
				async: [{ agent: "qa", name: "auth", task: "验证认证边界", solutionSpace: "" }],
			},
			"QA started: qa-auth",
		);
		expect(asyncSingle).toMatchObject({
			kind: "workflow",
			action: "task",
			execution: "async",
			role: "qa",
			scopeName: "auth",
			task: "验证认证边界",
			title: "QA · auth",
		});
		expect(asyncSingle.tasks).toEqual([
			{ lane: "async", role: "qa", scopeName: "auth", task: "验证认证边界" },
		]);

		const asyncMulti = describeWorkflowCall(
			"task",
			{
				context: "共享背景",
				async: [
					{ agent: "scout", name: "recon", task: "调查调用方", solutionSpace: "open" },
					{ agent: "side", task: "整理独立说明", solutionSpace: "" },
				],
			},
			"started",
		);
		expect(asyncMulti).toMatchObject({
			kind: "workflow",
			action: "task",
			execution: "async",
			title: "异步任务 · 2",
			summary: "调查调用方",
		});
		expect(asyncMulti.role).toBeUndefined();
		expect(asyncMulti.scopeName).toBeUndefined();
		expect(asyncMulti.task).toBeUndefined();
		expect(asyncMulti.tasks.map((item) => [item.lane, item.role, item.task])).toEqual([
			["async", "scout", "调查调用方"],
			["async", "side", "整理独立说明"],
		]);

		const mixed = describeWorkflowCall(
			"task",
			{
				context: "共享背景",
				sync: { agent: "devops", name: "mainline", task: "实现主路径", solutionSpace: "narrow" },
				async: [
					{ agent: "qa", name: "tests", task: "编写对抗测试", solutionSpace: "narrow" },
					{ agent: "scout", name: "compat", task: "检查兼容性", solutionSpace: "open" },
				],
			},
			"mixed started",
		);
		expect(mixed).toMatchObject({
			kind: "workflow",
			action: "task",
			execution: "mixed",
			title: "同步 DEVOPS · 异步 × 2",
			summary: "实现主路径",
		});
		expect(mixed.role).toBeUndefined();
		expect(mixed.scopeName).toBeUndefined();
		expect(mixed.task).toBeUndefined();
		expect(mixed.tasks.map((item) => item.lane)).toEqual(["sync", "async", "async"]);
		expect(mixed.async.map((item) => item.scopeName)).toEqual(["tests", "compat"]);

		// Legacy task protocol shapes are not workflow cards; native fallback owns them.
		expect(describeWorkflowCall("task", { context: "c", tasks: [{ agent: "qa", task: "旧任务", solutionSpace: "" }] }, "")).toBeNull();
		expect(describeWorkflowCall("task", { context: "c", mode: "sync", sync: { agent: "qa", task: "旧模式", solutionSpace: "" } }, "")).toBeNull();
		expect(describeWorkflowCall("task", { agent: "qa", task: "平铺旧任务", solutionSpace: "" }, "")).toBeNull();
		expect(describeWorkflowCall("task", { context: "c", async: [{ agent: "custom", task: "原生任务", solutionSpace: "" }] }, "")).toBeNull();
		expect(describeWorkflowCall("task", { context: "c" }, "")).toBeNull();
	});
});

describe("ui/domain/subagents invariants", () => {
	test("terminal statuses (completed/aborted/failed) never regress on late running frames and counters never decrease", () => {
		let list = createSubagentRegistry();
		({ list } = applySubagentLifecycle(
			list,
			{ id: "qa-1", agent: "qa", status: "running", task: "边界审计", sessionFile: "/tmp/qa-1.jsonl" },
			1000,
		));
		({ list } = applySubagentProgress(
			list,
			{ id: "qa-1", status: "running", currentTool: "bash", toolCount: 5, tokens: 3200, durationMs: 1200 },
			2200,
		));
		({ list } = applySubagentLifecycle(list, { id: "qa-1", status: "completed", durationMs: 2500 }, 3500));

		// Late out-of-order progress trying to regress status & metrics.
		const lateProgress = applySubagentProgress(
			list,
			{ id: "qa-1", status: "running", currentTool: "read", toolCount: 2, tokens: 900, durationMs: 500 },
			4000,
		);
		expect(lateProgress.subagent.status).toBe("completed");
		expect(lateProgress.subagent.currentTool).toBeUndefined();
		expect(lateProgress.subagent.toolCount).toBe(5);
		expect(lateProgress.subagent.tokens).toBe(3200);
		expect(lateProgress.subagent.durationMs).toBe(2500);

		// Late running lifecycle also cannot undo terminal state.
		const lateLifecycle = applySubagentLifecycle(
			lateProgress.list,
			{ id: "qa-1", status: "running", currentTool: "grep" },
			4500,
		);
		expect(lateLifecycle.subagent.status).toBe("completed");
		expect(lateLifecycle.subagent.currentTool).toBeUndefined();
	});

	test("capacity eviction bounds list to MAX_SUBAGENTS (64), evicting oldest terminal runs first and keeping all running workers", () => {
		let list = createSubagentRegistry();
		// Insert 10 terminal runs first, then 60 running runs (70 total).
		for (let i = 0; i < 10; i++) {
			({ list } = applySubagentLifecycle(
				list,
				{ id: `done-${i}`, agent: "qa", status: "completed", description: `Done ${i}` },
				1000 + i,
			));
		}
		for (let i = 0; i < 60; i++) {
			({ list } = applySubagentLifecycle(
				list,
				{ id: `run-${i}`, agent: "qa", status: "running", description: `Run ${i}` },
				2000 + i,
			));
		}

		expect(list.length).toBe(MAX_SUBAGENTS);
		const ids = new Set(listSubagents(list).map((r) => r.id));
		// Every single one of the 60 running subagents MUST survive eviction.
		for (let i = 0; i < 60; i++) {
			expect(ids.has(`run-${i}`)).toBe(true);
		}
		// Only the 4 newest terminal runs survive (done-6..done-9); oldest done-0..done-5 evicted.
		for (let i = 0; i < 6; i++) {
			expect(ids.has(`done-${i}`)).toBe(false);
		}
		for (let i = 6; i < 10; i++) {
			expect(ids.has(`done-${i}`)).toBe(true);
		}
	});
});

describe("ui/domain/artifacts multi-toolCall collection & live merge", () => {
	test("collectArtifacts captures every toolCall within a single assistant message (regression for multi-toolCall bug)", () => {
		const entries = [
			{
				type: "message",
				id: "m-1",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "tc-1",
							name: "write",
							arguments: { path: "src/a.mjs", content: "export const a = 1;\n" },
						},
						{
							type: "toolCall",
							id: "tc-2",
							name: "edit",
							arguments: {
								path: "src/b.mjs",
								old_string: "const b = 1;",
								new_string: "const b = 2;",
							},
						},
					],
				},
			},
			{
				type: "message",
				id: "m-2",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "write",
					content: [{ type: "text", text: "wrote src/a.mjs" }],
				},
			},
			{
				type: "message",
				id: "m-3",
				message: {
					role: "toolResult",
					toolCallId: "tc-2",
					toolName: "edit",
					content: [{ type: "text", text: "edited src/b.mjs" }],
				},
			},
		];
		const index = buildHistoryIndex(entries);
		const artifacts = collectArtifacts({ entries, index });
		const paths = artifacts.map((a) => a.path);
		expect(paths).toContain("src/a.mjs");
		expect(paths).toContain("src/b.mjs");
		const editArtifact = artifacts.find((a) => a.path === "src/b.mjs");
		expect(editArtifact?.kind).toBe("edit");
		expect(editArtifact?.previous).toBe("const b = 1;");
		expect(editArtifact?.content).toBe("const b = 2;");
	});

	test("mergeLiveArtifact upgrades read->edit, preserves write against later read, and enforces limit", () => {
		let items = mergeLiveArtifact(
			[],
			{ name: "read", args: { path: "src/x.mjs" } },
			{ content: [{ type: "text", text: "old content" }] },
		);
		expect(items).toHaveLength(1);
		expect(items[0].kind).toBe("read");

		// Newer edit replaces earlier read.
		items = mergeLiveArtifact(
			items,
			{ name: "edit", args: { path: "src/x.mjs", old_string: "old", new_string: "new" } },
			{ content: [{ type: "text", text: "ok" }] },
		);
		expect(items).toHaveLength(1);
		expect(items[0].kind).toBe("edit");
		expect(items[0].previous).toBe("old");
		expect(items[0].content).toBe("new");

		// Subsequent read MUST NOT clobber the existing edit artifact.
		items = mergeLiveArtifact(
			items,
			{ name: "read", args: { path: "src/x.mjs" } },
			{ content: [{ type: "text", text: "new" }] },
		);
		expect(items[0].kind).toBe("edit");

		// Enforces limit keeping newest.
		for (let i = 0; i < 5; i++) {
			items = mergeLiveArtifact(
				items,
				{ name: "write", args: { path: `src/f-${i}.mjs`, content: `// ${i}` } },
				{ content: [] },
				3,
			);
		}
		expect(items).toHaveLength(3);
		expect(items.map((x) => x.path)).toEqual(["src/f-2.mjs", "src/f-3.mjs", "src/f-4.mjs"]);
	});
});

describe("ui/domain/protocol & html-form security validation", () => {
	test("parseClientCommand fails closed on invalid inputs and permits empty text with attachments", () => {
		expect(parseClientCommand("{bad json")).toEqual({ ok: false, code: "invalid_json" });
		expect(parseClientCommand([])).toEqual({ ok: false, code: "invalid_payload" });
		expect(parseClientCommand({ type: "unknown.op" })).toEqual({ ok: false, code: "unknown_type" });
		expect(parseClientCommand({ type: "composer.submit", text: "" })).toEqual({
			ok: false,
			code: "invalid_payload",
		});
		expect(
			parseClientCommand({
				type: "composer.submit",
				text: "",
				attachments: [{ name: "a.png", mimeType: "image/png", data: "AA==" }],
			}).ok,
		).toBe(true);
		expect(parseClientCommand({ type: "composer.draft", text: "" }).ok).toBe(true);

		const openFrame = toServerFrame({
			type: "interaction.open",
			payload: { requestId: "r1", kind: "confirm", payload: { message: "Go?" } },
		});
		expect(openFrame).toEqual({
			type: "interaction.open",
			request: { id: "r1", kind: "confirm", payload: { message: "Go?" } },
		});
	});

	test("parseAskHtmlForm strips XSS vectors and validateFormSubmission blocks unknown/out-of-range/javascript URLs", () => {
		const html = `
			<p>Review settings <script>alert(1)</script><a href="javascript:steal()" onclick="evil()">bad</a></p>
			<input type="hidden" name="sentinel" value="__none__" />
			<label><input type="number" name="port" min="1024" max="65535" required value="3000" />Port</label>
			<label><input type="url" name="endpoint" required />Endpoint</label>
			<label><input type="checkbox" name="tags" value="a" checked />A</label>
			<label><input type="checkbox" name="tags" value="b" />B</label>
		`;
		const form = parseAskHtmlForm(html);
		expect(form.contexts[0].text).not.toContain("alert(1)");
		expect(buildDefaultFormData(form)).toMatchObject({ port: "3000", tags: ["a"] });

		const bad = validateFormSubmission(form, {
			port: "80",
			endpoint: "javascript:alert(1)",
			injected: "hack",
			tags: ["a", "__none__", "a"],
		});
		expect(bad.ok).toBe(false);
		expect(bad.errors.port).toBe("Minimum is 1024");
		expect(bad.errors.endpoint).toBe("Enter an http(s) URL");
		expect(bad.errors.injected).toBe("Unknown field");
		expect(bad.normalized.tags).toEqual(["a"]);

		const good = validateFormSubmission(form, {
			port: "8080",
			endpoint: "https://example.com/hook",
			tags: ["a", "b", "__none__"],
		});
		expect(good.ok).toBe(true);
		expect(good.normalized.tags).toEqual(["a", "b"]);
	});
});

describe("ui/station BridgeStation & ManagerStation state transitions", () => {
	test("BridgeStation commits subagents & live artifacts before tail-dispatch and resets on session switch", () => {
		const dispatched = [];
		const station = createUiBridgeStation({
			cwd: "/workspace/herdchestra",
			capabilities: {
				dispatch(event) {
					dispatched.push(event);
				},
			},
		});

		const life = station.onSubagentLifecycle(
			{
				id: "qa-1",
				agent: "qa",
				status: "running",
				task: "check",
				sessionFile: "/tmp/qa-1.jsonl",
			},
			1000,
		);
		expect(life.ok).toBe(true);
		expect(dispatched.at(-1)).toMatchObject({
			type: "subagent.update",
			payload: { subagent: { id: "qa-1", status: "running" } },
		});

		station.onSubagentProgress(
			{ id: "qa-1", status: "running", currentTool: "bash", toolCount: 3, tokens: 1200 },
			1500,
		);
		expect(station.snapshot().subagents).toHaveLength(1);
		expect(station.snapshot().subagents[0].currentTool).toBe("bash");

		// Live tool execution merges artifact immediately.
		station.onAgentEvent({
			type: "tool_execution_start",
			toolCallId: "tc-edit",
			toolName: "edit",
			args: { path: "src/app.mjs", old_string: "a", new_string: "b" },
		});
		station.onAgentEvent({
			type: "tool_execution_end",
			toolCallId: "tc-edit",
			toolName: "edit",
			args: { path: "src/app.mjs", old_string: "a", new_string: "b" },
			result: { content: [{ type: "text", text: "ok" }] },
			isError: false,
		});
		expect(station.snapshot().artifacts.some((a) => a.path === "src/app.mjs")).toBe(true);

		// Switching session clears stale subagents, artifacts, and open interactions.
		station.openInteraction({ id: "i-1", kind: "confirm", payload: { message: "stay?" } });
		expect(station.snapshot().pendingInteractions).toHaveLength(1);

		station.onSessionSwitch({ session: { id: "sess-2", cwd: "/workspace/herdchestra" }, entries: [] });
		const afterSwitch = station.snapshot();
		expect(afterSwitch.subagents).toEqual([]);
		expect(afterSwitch.artifacts).toEqual([]);
		expect(afterSwitch.pendingInteractions).toEqual([]);
	});

	test("ManagerStation enforces snapshot barriers, records knownSubagentFiles, and supersedes overlapping selections", () => {
		const sent = [];
		const station = createManagerStation({
			send(ws, frame) {
				sent.push({ ws, frame });
			},
		});

		const wsAgent1 = { data: { kind: "agent", id: "a1" } };
		const wsAgent2 = { data: { kind: "agent", id: "a2" } };
		const wsBrowser = { data: { kind: "browser", id: "c1" } };

		station.registerAgent(wsAgent1, {
			instanceId: "inst-1",
			pid: 101,
			session: { id: "s1", cwd: "/proj", sessionDir: "/tmp/sessions-1" },
		});
		station.registerAgent(wsAgent2, {
			instanceId: "inst-2",
			pid: 102,
			session: { id: "s2", cwd: "/proj", sessionDir: "/tmp/sessions-2" },
		});

		const client = station.openBrowser(wsBrowser);
		const agent1 = station.agentById("inst-1");
		expect(client.selected).toBe("inst-1");

		// Frames emitted before snapshot are buffered behind the barrier, and subagent files are harvested.
		station.agentFrame(agent1, {
			frame: {
				type: "subagent.update",
				subagent: { id: "qa-1", sessionFile: "/tmp/sessions-1/sub/qa-1.jsonl" },
			},
		});
		expect(station.subagentAccessOptions()).toEqual({
			allowedDirs: ["/tmp/sessions-1", "/tmp/sessions-2"],
			allowedFiles: ["/tmp/sessions-1/sub/qa-1.jsonl"],
		});

		// Snapshot arrives for current generation -> barrier flushes snapshot then buffered frame.
		const gen = station.generationOf(client);
		sent.length = 0;
		station.clientFrame(agent1, {
			clientId: client.id,
			generation: gen,
			frame: { type: "snapshot", session: { id: "s1" }, messages: [] },
		});
		const browserTypes = sent.filter((item) => item.ws === wsBrowser).map((item) => item.frame.type);
		expect(browserTypes).toEqual(["snapshot", "subagent.update"]);

		// Overlapping select supersedes prior in-flight selection with explicit selection_superseded.
		sent.length = 0;
		station.select(client, "inst-2", "req-select-2");
		station.select(client, "inst-1", "req-select-1");
		const superseded = sent.find(
			(item) =>
				item.ws === wsBrowser &&
				item.frame.type === "command.result" &&
				item.frame.requestId === "req-select-2",
		);
		expect(superseded?.frame).toMatchObject({ ok: false, code: "selection_superseded" });

		station.closeAll();
	});
});
