// 会话摘要合并：快照里的"当前项目会话"没有 cwd，合并时不能把目录丢掉，
// 否则侧边栏会把整组会话搬进「未归属项目」，看起来每个项目只剩一条。
// Implements: web/src/protocol/reducers/normalize.ts (mergeSessions),
//             web/src/protocol/reducers/snapshot.ts (withProjectCwd),
//             web/src/lib/projects.ts (mergeInstanceSessions)
import { describe, expect, test } from "bun:test";
import { mergeSessions } from "../../web/src/protocol/reducers/normalize";
import { reduceWebState, createInitialWebState } from "../../web/src/protocol/store";
import { groupSessionsByProject, mergeInstanceSessions } from "../../web/src/lib/projects";

const CWD = "/Users/me/IdeaProject/csrap-analysis";
const DIR = "/Users/me/.omp/agent/sessions/-IdeaProject-csrap-analysis";

const catalog = (id, extra = {}) => ({
	id,
	title: `会话 ${id}`,
	cwd: CWD,
	path: `${DIR}/2026-12-01T00:00:00-000Z_${id}.jsonl`,
	modified: "2026-12-01T00:00:00.000Z",
	messageCount: 3,
	...extra,
});

// 快照里的当前项目会话：有 path 和 mtime，但没有 cwd
const snapshotEntry = (id, extra = {}) => ({
	id,
	title: `会话 ${id}`,
	path: `${DIR}/2026-12-02T00:00:00-000Z_${id}.jsonl`,
	modified: "2026-12-02T00:00:00.000Z",
	messageCount: 4,
	...extra,
});

describe("mergeSessions: 较新的局部记录不能抹掉已知字段", () => {
	test("快照条目没有 cwd，合并后仍保留目录", () => {
		const merged = mergeSessions([catalog("a")], [snapshotEntry("a")]);
		expect(merged).toHaveLength(1);
		expect(merged[0].cwd).toBe(CWD);
		expect(merged[0].modified).toBe("2026-12-02T00:00:00.000Z");
		expect(merged[0].messageCount).toBe(4);
	});

	test("旧记录反过来也不能让 cwd 变成 null", () => {
		const merged = mergeSessions([catalog("b")], [snapshotEntry("b", { modified: "2026-11-01T00:00:00.000Z" })]);
		expect(merged[0].cwd).toBe(CWD);
		expect(merged[0].modified).toBe("2026-12-01T00:00:00.000Z");
	});

	test("新出现的条目直接进入列表", () => {
		const merged = mergeSessions([catalog("a")], [snapshotEntry("z")]);
		expect(merged.map((item) => item.id).sort()).toEqual(["a", "z"]);
	});
});

describe("snapshot 会话带上项目目录", () => {
	test("按 sessionDir 推断 cwd，会话留在项目分组里", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, { type: "manager.sessions", sessions: [catalog("a")] });
		state = reduceWebState(state, {
			type: "snapshot",
			session: { id: "a", cwd: CWD, sessionDir: DIR, title: "会话 a" },
			messages: [],
			sessions: [snapshotEntry("a"), snapshotEntry("n")],
		});

		const group = groupSessionsByProject(state.sessions).find((item) => item.cwd === CWD);
		expect(group?.sessions.map((item) => item.id).sort()).toEqual(["a", "n"]);
		const unassigned = groupSessionsByProject(state.sessions).find((item) => item.cwd === "");
		expect(unassigned).toBeUndefined();
	});

	test("目录外的条目不会被乱认领", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "snapshot",
			session: { id: "a", cwd: CWD, sessionDir: DIR, title: "会话 a" },
			messages: [],
			sessions: [snapshotEntry("a", { path: "/Users/me/other-project/x.jsonl" })],
		});
		expect(state.sessions.find((item) => item.id === "a")?.cwd ?? null).toBeNull();
	});
});

describe("mergeInstanceSessions: 实例只补它知道的两件事", () => {
	test("实例没有 modified 时保留目录日期，标题不为 null 时不覆盖", () => {
		const merged = mergeInstanceSessions(
			[catalog("a")],
			[{ session: { id: "a", title: null, cwd: CWD } }],
		);
		expect(merged).toHaveLength(1);
		expect(merged[0].modified).toBe("2026-12-01T00:00:00.000Z");
		expect(merged[0].title).toBe("会话 a");
		expect(merged[0].cwd).toBe(CWD);
	});

	test("实例标题更新时用新标题", () => {
		const merged = mergeInstanceSessions([catalog("a")], [{ session: { id: "a", title: "新标题", cwd: CWD } }]);
		expect(merged[0].title).toBe("新标题");
		expect(merged[0].modified).toBe("2026-12-01T00:00:00.000Z");
	});

	test("目录里还没有的新会话会被补进来", () => {
		const merged = mergeInstanceSessions([], [{ session: { id: "fresh", title: null, cwd: CWD } }]);
		expect(merged).toEqual([{ id: "fresh", title: null, cwd: CWD, modified: null }]);
		const group = groupSessionsByProject(merged).find((item) => item.cwd === CWD);
		expect(group?.sessions).toHaveLength(1);
	});
});
