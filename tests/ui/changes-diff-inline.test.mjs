// 改动面逐行展开：每个文件都要能拿到可渲染的差异，而不是只有一行统计。
// Implements: web/src/lib/changes.ts (buildArtifactDiff, artifactBadge)
import { describe, expect, test } from "bun:test";
import { artifactBadge, buildArtifactDiff } from "../../web/src/lib/changes";

const noExecs = {};

describe("buildArtifactDiff: 新文件（write 且无 previous）", () => {
	const artifact = {
		id: "write:src/a.ts",
		path: "src/a.ts",
		kind: "write",
		language: "ts",
		content: "const a = 1;\nconst b = 2;\n",
		diff: { added: 2, removed: 0 },
	};

	test("整份内容按新增行展开，而不是只给统计", () => {
		const diff = buildArtifactDiff(artifact, noExecs);
		expect(diff.view).not.toBeNull();
		expect(diff.view.diff.lines.every((line) => line.kind === "add")).toBe(true);
		expect(diff.view.diff.lines.map((line) => line.text)).toEqual(["const a = 1;", "const b = 2;"]);
		expect(diff.added).toBe(2);
		expect(diff.removed).toBe(0);
		expect(diff.exact).toBe(false);
	});

	test("徽标记为 A（新增）", () => {
		expect(artifactBadge(artifact)).toBe("A");
	});
});

describe("buildArtifactDiff: 已有文件的编辑", () => {
	const artifact = {
		id: "edit:src/b.ts",
		path: "src/b.ts",
		kind: "edit",
		language: "ts",
		previous: "const a = 1;\nconst b = 2;\n",
		content: "const a = 1;\nconst b = 3;\nconst c = 4;\n",
	};

	test("既有删除也有新增，行号可对齐", () => {
		const diff = buildArtifactDiff(artifact, noExecs);
		const kinds = diff.view.diff.lines.map((line) => line.kind);
		expect(kinds).toContain("same");
		expect(kinds).toContain("remove");
		expect(kinds).toContain("add");
		expect(diff.removed).toBe(1);
		expect(diff.added).toBe(2);
		expect(artifactBadge(artifact)).toBe("M");
	});
});

describe("buildArtifactDiff: 仅统计没有正文", () => {
	test("返回空视图但保留统计，界面给出说明而不是空白", () => {
		const diff = buildArtifactDiff(
			{ id: "edit:src/c.ts", path: "src/c.ts", kind: "edit", diff: { added: 7, removed: 3 } },
			noExecs,
		);
		expect(diff.view).toBeNull();
		expect(diff.added).toBe(7);
		expect(diff.removed).toBe(3);
	});
});

describe("buildArtifactDiff: 工具执行里有真实 edit view", () => {
	test("优先采用工具执行，exact 为 true", () => {
		const execs = {
			t1: {
				id: "t1",
				name: "edit",
				status: "completed",
				isError: false,
				args: { path: "src/d.ts", old_string: "one\ntwo\n", new_string: "one\nthree\n" },
			},
		};
		const diff = buildArtifactDiff(
			{ id: "edit:src/d.ts", path: "src/d.ts", kind: "edit", diff: { added: 1, removed: 1 } },
			execs,
		);
		expect(diff.exact).toBe(true);
		expect(diff.view.diff.lines.map((line) => line.text)).toContain("three");
	});
});
