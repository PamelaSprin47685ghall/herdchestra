// 机器级会话目录：子会话靠 parentSession 指向父会话的【文件】，
// 续接会话（continuationOf 交接）指向父会话的【id】。混为一谈会让
// 用户正在用的续接会话从 Web 列表里彻底消失；反过来把每条续接都当独立行，
// 每点一次就会多出一行（omp 会复制一份新文件）。
// Implements: src/ui/runtime/machine-catalog.mjs (isSessionFilePath, linkSessionChains)
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanMachineSessions } from "../../src/ui/runtime/machine-catalog.mjs";

function writeSession(path, header, mtimeSeconds) {
	writeFileSync(path, `${JSON.stringify({ type: "session", ...header })}\n`, "utf8");
	if (typeof mtimeSeconds === "number") utimesSync(path, mtimeSeconds, mtimeSeconds);
}

describe("scanMachineSessions: 续接会话 vs 子会话", () => {
	const root = mkdtempSync(join(tmpdir(), "herd-catalog-"));
	const bucket = join(root, "proj-a");
	mkdirSync(bucket, { recursive: true });
	mkdirSync(join(bucket, "scope"), { recursive: true });

	const now = Math.floor(Date.now() / 1000);
	const mainFile = join(bucket, "main.jsonl");
	writeSession(mainFile, { id: "main", cwd: "/repo/a", title: "主会话" }, now - 60);
	writeSession(
		join(bucket, "continued.jsonl"),
		{ id: "continued", cwd: "/repo/a", title: "续接会话", parentSession: "main", continuationOf: "main" },
		now - 30,
	);
	writeSession(join(bucket, "child.jsonl"), { id: "child", cwd: "/repo/a", title: "子会话", parentSession: mainFile }, now);

	test("parentSession 是 id 的续接会话与父会话折叠成一条", async () => {
		const { sessions } = await scanMachineSessions({ roots: [root] });
		const ids = sessions.map((session) => session.id);
		expect(ids).not.toContain("main");
		expect(ids).toContain("continued");

		const continued = sessions.find((session) => session.id === "continued");
		expect(continued?.cwd).toBe("/repo/a");
		expect(continued?.title).toBe("续接会话");
		expect(continued?.alternateIds).toContain("main");
		expect(continued?.previousPaths.length).toBe(1);
	});

	test("parentSession 是文件的子会话被排除，并计入父会话的子会话数", async () => {
		const { sessions } = await scanMachineSessions({ roots: [root] });
		expect(sessions.map((session) => session.id)).not.toContain("child");
		expect(sessions.find((session) => session.id === "continued")?.subagentCount).toBe(1);
	});

	test("同一对话续接两次也只出现一行", async () => {
		const forked = join(bucket, "forked.jsonl");
		writeSession(
			forked,
			{ id: "forked", cwd: "/repo/a", title: "续接会话", parentSession: "continued", continuationOf: "continued" },
			now - 10,
		);
		const { sessions } = await scanMachineSessions({ roots: [root] });
		const related = sessions.filter((session) => session.cwd === "/repo/a");
		expect(related).toHaveLength(1);
		expect(related[0].id).toBe("forked");
		expect(related[0].alternateIds).toEqual(expect.arrayContaining(["continued", "main"]));
	});
});
