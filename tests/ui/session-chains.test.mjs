// 对话链：一次对话会散落在多个文件里。`omp --resume` 一个已被续接的会话时
// 会复制出全新文件（新 id），不折叠的话每点一次列表就多一行。
// Implements: src/ui/runtime/session-chains.mjs (linkSessionChains)
import { describe, expect, test } from "bun:test";
import { chainIdsOf, linkSessionChains } from "../../src/ui/runtime/session-chains.mjs";
import { resolveSessionTarget } from "../../src/ui/runtime/session-catalog.mjs";

const file = (id, modified, header = {}) => ({
	id,
	path: `/sessions/${id}.jsonl`,
	header: { id, ...header },
	modified,
});

describe("linkSessionChains", () => {
	test("三条续接折叠成一条，最新文件在最前", () => {
		const root = file("a", 100);
		const mid = file("b", 200, { continuationOf: "a" });
		const leaf = file("c", 300, { continuationOf: "b" });
		const chains = linkSessionChains([root, mid, leaf]);

		expect(chains).toHaveLength(1);
		expect(chains[0].map((item) => item.id)).toEqual(["c", "b", "a"]);
	});

	test("同一父会话分出的多个副本也折叠成一条", () => {
		const parent = file("a", 100);
		const forkOne = file("b", 300, { continuationOf: "a", parentSession: "a" });
		const forkTwo = file("c", 200, { continuationOf: "a", parentSession: "a" });
		const chains = linkSessionChains([parent, forkOne, forkTwo]);

		expect(chains).toHaveLength(1);
		expect(chains[0][0].id).toBe("b");
		expect(chainIdsOf(chains[0])).toEqual(["b", "c", "a"]);
	});

	test("不同对话不会被并到一起", () => {
		const chains = linkSessionChains([file("a", 100), file("b", 200, { continuationOf: "zzz" })]);
		expect(chains).toHaveLength(2);
	});

	test("指向自己的续接不会自环", () => {
		const chains = linkSessionChains([file("a", 100, { continuationOf: "a" })]);
		expect(chains).toHaveLength(1);
		expect(chains[0]).toHaveLength(1);
	});

	test("互相指向的两个文件不会死循环", () => {
		const one = file("a", 100, { continuationOf: "b" });
		const two = file("b", 200, { continuationOf: "a" });
		const chains = linkSessionChains([one, two]);
		expect(chains).toHaveLength(1);
		expect(chains[0]).toHaveLength(2);
	});

	test("文件名的 stem 形态也能连上（旧头部写文件名）", () => {
		const parent = file("a", 100);
		parent.path = "/sessions/2026-12-11T07-41-09-284Z_a.jsonl";
		const root = file("b", 200, { continuationOf: "2026-12-11T07-41-09-284Z_a" });
		const chains = linkSessionChains([root, parent]);
		expect(chains).toHaveLength(1);
		expect(chains[0][0].id).toBe("b");
	});
});

describe("resolveSessionTarget", () => {
	const catalog = [
		{ id: "leaf", path: "/a/leaf.jsonl", alternateIds: ["mid", "root"] },
		{ id: "other", path: "/a/other.jsonl", alternateIds: [] },
	];

	test("链上旧 id 解析到唯一一行", () => {
		expect(resolveSessionTarget(catalog, "root")?.id).toBe("leaf");
		expect(resolveSessionTarget(catalog, "mid")?.id).toBe("leaf");
	});

	test("未知 id 与路径形态都返回 null", () => {
		expect(resolveSessionTarget(catalog, "nope")).toBeNull();
		expect(resolveSessionTarget(catalog, "/a/leaf.jsonl")).toBeNull();
	});
});
