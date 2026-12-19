// Contract for subagents summary + session reachability.
// Implements: web/src/lib/subagents.ts (createInitialSubagentsPanelState,
// openSubagentsPanel, closeSubagentsPanel, summarizeSubagents) and reuse of
// instanceSessionState / normalizeManagerInstance from lib/instance-capabilities.
import { describe, expect, test } from "bun:test";
import {
	closeSubagentsPanel,
	createInitialSubagentsPanelState,
	openSubagentsPanel,
	summarizeSubagents,
} from "../../web/src/lib/subagents";
import {
	instanceSessionState,
	normalizeManagerInstance,
} from "../../web/src/lib/instance-capabilities";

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

describe("subagents panel state: 纯函数、不吞已选子代理", () => {
	test("初始态精确形状", () => {
		expect(createInitialSubagentsPanelState()).toEqual({ open: false, selectedSubagentId: null });
	});

	test("打开并选中子代理，无参数重开保留已选", () => {
		const start = Object.freeze(createInitialSubagentsPanelState());
		const opened = openSubagentsPanel(start, "qa-1");
		expect(opened).toEqual({ open: true, selectedSubagentId: "qa-1" });
		expect(openSubagentsPanel(opened)).toEqual({ open: true, selectedSubagentId: "qa-1" });
		expect(openSubagentsPanel(opened, null)).toEqual({ open: true, selectedSubagentId: null });
	});

	test("close 只关面板不丢已选子代理，且对已关态幂等", () => {
		const opened = Object.freeze({ open: true, selectedSubagentId: "qa-1" });
		expect(closeSubagentsPanel(opened)).toEqual({ open: false, selectedSubagentId: "qa-1" });
		expect(closeSubagentsPanel(Object.freeze(closeSubagentsPanel(opened)))).toEqual({
			open: false,
			selectedSubagentId: "qa-1",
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

	test("合并行：子代理摘要、会话状态两维度独立", () => {
		const subagents = [
			run({ id: "c1", status: "completed", updatedAt: 10 }),
			run({ id: "f1", status: "failed", updatedAt: 20 }),
		];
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
