// QA RED contract for clean-break changes panel + session reachability.
// Implements: web/src/lib/changes.ts (filterChangedArtifacts, createInitialChangesState,
// openChangesPanel, closeChangesPanel, summarizeSubagents) and reuse of
// instanceSessionState / normalizeManagerInstance from lib/instance-capabilities.
// DevOps shortcut traps falsified here: running-only latest subagent, read files
// leaking into changed list, ?? vs || fallback on empty path, in-place sort/mutation.
import { describe, expect, test } from "bun:test";
import {
	closeChangesPanel,
	createInitialChangesState,
	filterChangedArtifacts,
	openChangesPanel,
	summarizeSubagents,
} from "../../web/src/lib/changes";
import {
	instanceSessionState,
	normalizeManagerInstance,
} from "../../web/src/lib/instance-capabilities";

const art = (patch) => ({
	id: patch.path ?? "a.mjs",
	name: "a.mjs",
	path: "a.mjs",
	kind: "read",
	diff: null,
	previous: null,
	...patch,
});

const run = (patch) => ({
	id: "r1",
	agent: "qa",
	status: "running",
	description: "",
	task: "",
	toolCount: 0,
	tokens: 0,
	durationMs: 0,
	startedAt: 0,
	updatedAt: 0,
	...patch,
});

describe("filterChangedArtifacts: changed predicate is a strict OR, read excluded", () => {
	// Axis A (changed evidence): kind=edit|write | diff!=null | previous is string.
	// Frozen inputs: any in-place sort/mutation by implementation throws.
	const rows = [
		["kind=edit 无 diff/previous", art({ kind: "edit" }), true],
		["kind=write 无 diff/previous", art({ kind: "write" }), true],
		["kind=read 且 diff=null previous=null", art({ kind: "read" }), false],
		["无 kind 但 diff 为对象", art({ kind: undefined, diff: { added: 2, removed: 1 } }), true],
		["kind=read 但 diff 为字符串(覆盖)", art({ kind: "read", diff: "@@ -1 +1 @@\n-x\n+y" }), true],
		["kind=read 但 previous 为字符串(覆盖)", art({ kind: "read", previous: "old line" }), true],
		["previous 为空字符串仍算 string", art({ kind: "read", previous: "" }), true],
		["previous 为非字符串数字不算", art({ kind: "read", previous: 42 }), false],
		["diff 与 previous 皆 undefined", art({ kind: "read", diff: undefined, previous: undefined }), false],
		["kind=create 不在 edit|write 内", art({ kind: "create" }), false],
		["kind 缺失且无任何变更证据", art({ kind: undefined }), false],
	];
	for (const [name, artifact, changed] of rows) {
		test(name, () => {
			const frozen = Object.freeze([Object.freeze({ ...artifact })]);
			const got = filterChangedArtifacts(frozen);
			expect(got.length).toBe(changed ? 1 : 0);
			if (changed) expect(got[0].path ?? got[0].id).toBe(artifact.path ?? artifact.id);
		});
	}

	test("合并行：changed/read 混列保序过滤、新数组、输入不变", () => {
		const input = Object.freeze([
			Object.freeze(art({ id: "read1", path: "read1.mjs", kind: "read" })),
			Object.freeze(art({ id: "edit1", path: "edit1.mjs", kind: "edit" })),
			Object.freeze(art({ id: "read2", path: "read2.mjs", kind: "read", diff: { added: 1 } })),
			Object.freeze(art({ id: "write1", path: "write1.mjs", kind: "write" })),
			Object.freeze(art({ id: "prev1", path: "prev1.mjs", kind: "read", previous: "old" })),
		]);
		const got = filterChangedArtifacts(input);
		expect(got.map((a) => a.id)).toEqual(["edit1", "read2", "write1", "prev1"]);
		expect(got).not.toBe(input);
		expect(input.map((a) => a.id)).toEqual(["read1", "edit1", "read2", "write1", "prev1"]);
	});

	test("空列表返回空列表", () => {
		expect(filterChangedArtifacts([])).toEqual([]);
	});
});

describe("changes panel state: ?? 语义、纯函数、不吞已选路径", () => {
	test("初始态精确形状", () => {
		expect(createInitialChangesState()).toEqual({ open: false, selectedPath: null });
	});

	// [起点, 传入 path, 期望] —— path 省略必须保留原选择（?? 而非 || 或重置 null）
	const rows = [
		["首开带路径", { open: false, selectedPath: null }, "src/a.mjs", { open: true, selectedPath: "src/a.mjs" }],
		["无路径重开保留已选", { open: true, selectedPath: "src/a.mjs" }, undefined, { open: true, selectedPath: "src/a.mjs" }],
		["空字符串路径按 ?? 保留(证伪 || 写法)", { open: false, selectedPath: "src/a.mjs" }, "", { open: true, selectedPath: "" }],
		["显式 null 按 ?? 回退已选", { open: false, selectedPath: "src/b.mjs" }, null, { open: true, selectedPath: "src/b.mjs" }],
	];
	for (const [name, from, path, want] of rows) {
		test(name, () => {
			const frozen = Object.freeze({ ...from });
			const got = path === undefined ? openChangesPanel(frozen) : openChangesPanel(frozen, path);
			expect(got).toEqual(want);
			expect(got).not.toBe(frozen);
			expect(frozen).toEqual(from);
		});
	}

	test("close 只关面板不丢已选路径，且对已关态幂等", () => {
		const opened = Object.freeze({ open: true, selectedPath: "src/a.mjs" });
		expect(closeChangesPanel(opened)).toEqual({ open: false, selectedPath: "src/a.mjs" });
		expect(closeChangesPanel(Object.freeze(closeChangesPanel(opened)))).toEqual({
			open: false,
			selectedPath: "src/a.mjs",
		});
		expect(closeChangesPanel(createInitialChangesState())).toEqual({
			open: false,
			selectedPath: null,
		});
	});
});

describe("summarizeSubagents: 三态计数独立 + latest 全状态可达(非 running-only)", () => {
	// latestId 决胜钉死：updatedAt 最大 > startedAt 最大 > 数组靠后位置。
	// failedCount 仅在无 aborted 的行断言（aborted 归类契约未定，见 break 报告缺口）。
	const rows = [
		["空列表", [], { runningCount: 0, completedCount: 0, failedCount: 0, latestId: null }],
		["单个 running", [run({ id: "r1", status: "running", updatedAt: 100 })],
			{ runningCount: 1, completedCount: 0, failedCount: 0, latestId: "r1" }],
		["completed 比 running 更新 → latest 是 completed(证伪 running-only)", [
			run({ id: "c1", status: "completed", updatedAt: 300 }),
			run({ id: "r1", status: "running", updatedAt: 200 }),
		], { runningCount: 1, completedCount: 1, failedCount: 0, latestId: "c1" }],
		["三态混列计数互不吞没, latest 取 updatedAt 最大", [
			run({ id: "f1", status: "failed", updatedAt: 200 }),
			run({ id: "c1", status: "completed", updatedAt: 100 }),
			run({ id: "r1", status: "running", updatedAt: 300 }),
		], { runningCount: 1, completedCount: 1, failedCount: 1, latestId: "r1" }],
		["updatedAt 平局 → startedAt 大者胜", [
			run({ id: "c1", status: "completed", updatedAt: 200, startedAt: 100 }),
			run({ id: "r1", status: "running", updatedAt: 200, startedAt: 150 }),
		], { runningCount: 1, completedCount: 1, failedCount: 0, latestId: "r1" }],
		["双平局 → 数组靠后者胜", [
			run({ id: "r1", status: "running", updatedAt: 200, startedAt: 100 }),
			run({ id: "c1", status: "completed", updatedAt: 200, startedAt: 100 }),
		], { runningCount: 1, completedCount: 1, failedCount: 0, latestId: "c1" }],
		["无时间戳 → 数组末尾为 latest(与现有 fixtures 省略时间戳兼容)", [
			run({ id: "r1", status: "running", updatedAt: undefined, startedAt: undefined }),
			run({ id: "c1", status: "completed", updatedAt: undefined, startedAt: undefined }),
		], { runningCount: 1, completedCount: 1, failedCount: 0, latestId: "c1" }],
		["仅 startedAt → 按 startedAt 最大", [
			run({ id: "c1", status: "completed", updatedAt: undefined, startedAt: 100 }),
			run({ id: "r1", status: "running", updatedAt: undefined, startedAt: 300 }),
		], { runningCount: 1, completedCount: 1, failedCount: 0, latestId: "r1" }],
		["全部 failed → completedCount=0 但 latest 仍可达", [
			run({ id: "f1", status: "failed", updatedAt: 100 }),
			run({ id: "f2", status: "failed", updatedAt: 200 }),
		], { runningCount: 0, completedCount: 0, failedCount: 2, latestId: "f2" }],
	];
	for (const [name, list, want] of rows) {
		test(name, () => {
			const frozen = Object.freeze(list.map((x) => Object.freeze({ ...x })));
			expect(summarizeSubagents(frozen)).toEqual(want);
		});
	}

	test("aborted 最新行：running/completed 计数不受污染, latest 仍指向 aborted", () => {
		const got = summarizeSubagents([
			run({ id: "a1", status: "aborted", updatedAt: 999 }),
			run({ id: "r1", status: "running", updatedAt: 100 }),
			run({ id: "c1", status: "completed", updatedAt: 50 }),
		]);
		expect(got.runningCount).toBe(1);
		expect(got.completedCount).toBe(1);
		expect(got.latestId).toBe("a1");
	});
});

describe("会话维度: starting ≠ live, 缺 session 不得伪造 live", () => {
	const rows = [
		["有 session.id → live", { session: { id: "s1" } }, "live"],
		["session.id 为空串 → starting", { session: { id: "" } }, "starting"],
		["session 为 null → starting", { session: null }, "starting"],
		["无 session 字段 → starting", {}, "starting"],
		["实例本身为 null → starting", null, "starting"],
		["实例本身为 undefined → starting", undefined, "starting"],
	];
	for (const [name, input, want] of rows) {
		test(name, () => {
			expect(instanceSessionState(input)).toBe(want);
		});
	}

	test("normalizeManagerInstance 缺 session 时保留实例但状态为 starting(不伪造 live)", () => {
		const normalized = normalizeManagerInstance({ instanceId: "i1" });
		expect(normalized).not.toBeNull();
		expect(normalized.instanceId).toBe("i1");
		expect(instanceSessionState(normalized)).toBe("starting");
	});

	test("normalizeManagerInstance 有 session.id 时状态为 live; 无 instanceId → null", () => {
		const live = normalizeManagerInstance({ instanceId: "i2", session: { id: "s9", title: "T" } });
		expect(live).not.toBeNull();
		expect(instanceSessionState(live)).toBe("live");
		expect(normalizeManagerInstance({ session: { id: "s9" } })).toBeNull();
		expect(normalizeManagerInstance(null)).toBeNull();
	});

	test("合并行：改动过滤、子代理摘要、会话状态三维度同表独立", () => {
		const artifacts = [
			art({ id: "r", kind: "read" }),
			art({ id: "e", kind: "edit" }),
		];
		const subagents = [
			run({ id: "c1", status: "completed", updatedAt: 10 }),
			run({ id: "f1", status: "failed", updatedAt: 20 }),
		];
		expect(filterChangedArtifacts(artifacts).map((a) => a.id)).toEqual(["e"]);
		expect(summarizeSubagents(subagents)).toEqual({
			runningCount: 0,
			completedCount: 1,
			failedCount: 1,
			latestId: "f1",
		});
		expect(instanceSessionState({ session: { id: "s1" } })).toBe("live");
		expect(instanceSessionState({ session: null })).toBe("starting");
	});
});
