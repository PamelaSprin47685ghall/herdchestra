// 项目分组：侧边栏按目录折叠、新建会话先选项目。
// Implements: web/src/lib/projects.ts
import { describe, expect, test } from "bun:test";
import {
	filterProjectGroups,
	groupSessionsByProject,
	normalizeCwd,
	projectName,
	projectOptions,
	seedOrderBook,
} from "../../web/src/lib/projects";

const session = (id, cwd, modified, extra = {}) => ({
	id,
	title: `会话 ${id}`,
	cwd,
	modified,
	...extra,
});

describe("normalizeCwd / projectName", () => {
	test("去掉尾部斜杠，但根目录保持 /", () => {
		expect(normalizeCwd("/Users/me/app/")).toBe("/Users/me/app");
		expect(normalizeCwd("/")).toBe("/");
		expect(normalizeCwd(null)).toBe("");
	});

	test("项目名取目录最后一段", () => {
		expect(projectName("/Users/me/IdeaProject/csrap-analysis")).toBe("csrap-analysis");
		expect(projectName("")).toBe("未归属项目");
	});
});

describe("groupSessionsByProject", () => {
	const sessions = [
		session("a1", "/work/alpha", "2026-12-01T10:00:00.000Z"),
		session("a2", "/work/alpha/", "2026-12-10T10:00:00.000Z"),
		session("b1", "/work/beta", "2026-12-11T10:00:00.000Z"),
		session("x1", null, "2026-12-12T10:00:00.000Z"),
	];

	test("同一目录（含尾斜杠差异）落到一个分组", () => {
		const groups = groupSessionsByProject(sessions);
		const alpha = groups.find((group) => group.cwd === "/work/alpha");
		expect(alpha?.sessions.map((item) => item.id)).toEqual(["a2", "a1"]);
	});

	test("分组按最近活跃排序，未归属永远最后", () => {
		const groups = groupSessionsByProject(sessions);
		expect(groups.map((group) => group.name)).toEqual([
			"beta",
			"alpha",
			"未归属项目",
		]);
	});

	test("live 状态不参与排序：选中会话不会跳到最前", () => {
		const groups = groupSessionsByProject(sessions, { liveIds: ["a1"] });
		// alpha 的最新仍是 a2（12-10），不是被选中的 a1（12-01）。
		expect(groups[0].cwd).toBe("/work/beta");
		const alpha = groups.find((group) => group.cwd === "/work/alpha");
		expect(alpha?.liveCount).toBe(1);
		expect(alpha?.sessions.map((item) => item.id)).toEqual(["a2", "a1"]);
	});

	test("pendingCwds 让只有启动中实例的项目也出现在列表里，并被视为 live", () => {
		const groups = groupSessionsByProject(sessions, {
			pendingCwds: ["/work/gamma", null, ""],
			now: Date.parse("2026-12-13T10:00:00.000Z"),
		});
		const gamma = groups.find((group) => group.cwd === "/work/gamma");
		expect(gamma).toBeDefined();
		expect(gamma?.sessions).toEqual([]);
		expect(gamma?.liveCount).toBe(1);
		// 刚新建的项目排最前，否则新建的会话会沉到列表底部。
		expect(groups[0].cwd).toBe("/work/gamma");
	});
});

describe("seedOrderBook", () => {
	const now = Date.parse("2026-12-13T12:00:00.000Z");
	const at = (iso, extra = {}) => session("s1", "/work/alpha", iso, extra);

	test("首次出现按 modified 播种", () => {
		const book = seedOrderBook(new Map(), [at("2026-12-10T10:00:00.000Z")], now);
		expect(book.get("s1")).toBe(Date.parse("2026-12-10T10:00:00.000Z"));
	});

	test("已见过的会话保持原 key，即使 mtime 被打开操作刷新", () => {
		const first = seedOrderBook(new Map(), [at("2026-12-10T10:00:00.000Z")], now);
		const bumped = seedOrderBook(first, [at("2026-12-13T11:59:00.000Z")], now);
		expect(bumped.get("s1")).toBe(first.get("s1"));
	});

	test("没有日期的会话（刚启动、目录还没索引）按 now 播种", () => {
		const book = seedOrderBook(new Map(), [session("new", "/work/alpha", null)], now);
		expect(book.get("new")).toBe(now);
	});

	test("冻结顺序后，被点击的旧会话仍留在原位", () => {
		const list = [
			session("old", "/work/alpha", "2026-12-01T10:00:00.000Z"),
			session("newer", "/work/alpha", "2026-12-10T10:00:00.000Z"),
		];
		const book = seedOrderBook(new Map(), list, now);
		// 点击 old → omp 打开它并写入文件，mtime 变成现在
		const clicked = [list[0], list[1]].map((item, index) =>
			index === 0 ? { ...item, modified: "2026-12-13T11:59:59.000Z" } : item,
		);
		const frozen = seedOrderBook(book, clicked, now);
		const groups = groupSessionsByProject(clicked, { order: frozen, liveIds: ["old"], now });
		expect(groups[0].sessions.map((item) => item.id)).toEqual(["newer", "old"]);
	});

	test("新出现的会话按自己的 modified 排到顶部", () => {
		const list = [session("a", "/work/alpha", "2026-12-01T10:00:00.000Z")];
		const book = seedOrderBook(new Map(), list, now);
		const next = [...list, session("b", "/work/alpha", "2026-12-12T10:00:00.000Z")];
		const groups = groupSessionsByProject(next, { order: seedOrderBook(book, next, now), now });
		expect(groups[0].sessions.map((item) => item.id)).toEqual(["b", "a"]);
	});

	test("modified 是毫秒时间戳（目录接口的真实形态）时也按时间排序", () => {
		const numeric = [
			session("old", "/work/alpha", Date.parse("2026-12-01T10:00:00.000Z")),
			session("fresh", "/work/alpha", Date.parse("2026-12-12T10:00:00.000Z")),
		];
		const book = seedOrderBook(new Map(), numeric, now);
		expect(book.get("old")).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
		expect(book.get("fresh")).toBe(Date.parse("2026-12-12T10:00:00.000Z"));
		const groups = groupSessionsByProject(numeric, { order: book, now });
		expect(groups[0].sessions.map((item) => item.id)).toEqual(["fresh", "old"]);
	});
});

describe("filterProjectGroups", () => {
	const groups = groupSessionsByProject([
		session("a1", "/work/alpha", "2026-12-01T10:00:00.000Z", { title: "对账脚本" }),
		session("b1", "/work/beta", "2026-12-11T10:00:00.000Z", { title: "瓦斯量" }),
	]);

	test("按项目名过滤时保留整组", () => {
		const filtered = filterProjectGroups(groups, "alpha");
		expect(filtered).toHaveLength(1);
		expect(filtered[0].sessions).toHaveLength(1);
	});

	test("按会话标题过滤时只保留命中的会话，并保留项目头", () => {
		const filtered = filterProjectGroups(groups, "瓦斯");
		expect(filtered).toHaveLength(1);
		expect(filtered[0].name).toBe("beta");
		expect(filtered[0].sessions.map((item) => item.id)).toEqual(["b1"]);
	});

	test("空查询原样返回", () => {
		expect(filterProjectGroups(groups, "   ")).toBe(groups);
	});
});

describe("projectOptions", () => {
	test("只给真实目录，且带会话数", () => {
		const groups = groupSessionsByProject([
			session("a1", "/work/alpha", "2026-12-01T10:00:00.000Z"),
			session("x1", null, "2026-12-02T10:00:00.000Z"),
		]);
		expect(projectOptions(groups)).toEqual([
			{ cwd: "/work/alpha", name: "alpha", latest: Date.parse("2026-12-01T10:00:00.000Z"), count: 1 },
		]);
	});
});
