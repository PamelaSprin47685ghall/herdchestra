// 任意目录新建会话：项目选择器把 "选项目 → 建会话" 交到后端，后端只认一个真实存在的目录。
// Implements: src/ui/tickets/manager-tickets.mjs (creatableCwd), src/ui/runtime/fs-dirs.mjs
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { newSessionTicket } from "../../src/ui/tickets/manager-tickets.mjs";
import { expandHome, listDirectories, normalizeDirectoryPath } from "../../src/ui/runtime/fs-dirs.mjs";

function fakeStation(agent = { instanceId: "inst-1", launchId: "L1" }) {
	const calls = { results: [], selected: [], launched: [] };
	const station = {
		calls,
		result: (_client, requestId, ok, code) => calls.results.push({ requestId, ok, code }),
		beginOperation: () => ({ operation: {}, generation: 1 }),
		operationCurrent: () => true,
		registered: () => true,
		releaseOperation: () => true,
		generationOf: () => 1,
		select: (_client, instanceId) => calls.selected.push(instanceId),
		agentById: (id) => (id === agent.instanceId ? agent : null),
	};
	return station;
}

async function runNewSession(command, agent) {
	const station = fakeStation(agent);
	const newSession = async (input) => {
		station.calls.launched.push(input.cwd);
		return { ok: true, instanceId: "inst-1", launchId: "L1" };
	};
	await newSessionTicket({
		station,
		client: {},
		command: { requestId: "r1", ...command },
		newSession,
	});
	return station.calls;
}

describe("creatableCwd: 项目目录不再要求已有实例", () => {
	const root = mkdtempSync(join(tmpdir(), "herd-proj-"));

	test("任意存在的目录都能建会话，并选中新实例", async () => {
		const fresh = join(root, "brand-new-project");
		mkdirSync(fresh, { recursive: true });
		const calls = await runNewSession({ cwd: fresh });
		expect(calls.results).toEqual([]);
		expect(calls.launched).toEqual([fresh]);
		expect(calls.selected).toEqual(["inst-1"]);
	});

	test("不存在的目录被拒绝，且不会启动进程", async () => {
		const calls = await runNewSession({ cwd: join(root, "not-there") });
		expect(calls.results[0]).toEqual({ requestId: "r1", ok: false, code: "invalid_cwd" });
		expect(calls.launched).toEqual([]);
	});

	test("文件不能当项目目录", async () => {
		const file = join(root, "a-file.txt");
		writeFileSync(file, "x", "utf8");
		const calls = await runNewSession({ cwd: file });
		expect(calls.results[0].code).toBe("invalid_cwd");
	});

	test("相对路径与穿越路径被拒绝", async () => {
		expect((await runNewSession({ cwd: "some/relative/dir" })).results[0].code).toBe("invalid_cwd");
		expect((await runNewSession({ cwd: `${root}/../etc` })).results[0].code).toBe("invalid_cwd");
	});

	test("~ 展开成主目录", async () => {
		const calls = await runNewSession({ cwd: "~" });
		expect(calls.launched).toEqual([homedir()]);
	});
});

describe("listDirectories: 项目选择器的目录浏览", () => {
	const root = mkdtempSync(join(tmpdir(), "herd-dirs-"));
	mkdirSync(join(root, "beta"));
	mkdirSync(join(root, "alpha"));
	mkdirSync(join(root, ".hidden"));
	writeFileSync(join(root, "note.md"), "x", "utf8");

	test("只列目录、跳过隐藏项、按名称排序", async () => {
		const listing = await listDirectories(root);
		expect(listing.ok).toBe(true);
		expect(listing.entries.map((entry) => entry.name)).toEqual(["alpha", "beta"]);
		expect(listing.path).toBe(root);
	});

	test("invalid_path / missing_path / not_a_directory 各有明确 code", async () => {
		expect((await listDirectories("relative/dir")).code).toBe("invalid_path");
		expect((await listDirectories(join(root, "nope"))).code).toBe("missing_path");
		expect((await listDirectories(join(root, "note.md"))).code).toBe("not_a_directory");
	});

	test("expandHome 与 normalizeDirectoryPath 的边界", () => {
		expect(expandHome("~")).toBe(homedir());
		expect(expandHome("~/x")).toBe(join(homedir(), "x"));
		expect(expandHome("")).toBe("");
		expect(normalizeDirectoryPath("/tmp/../etc")).toBeNull();
		expect(normalizeDirectoryPath("relative")).toBeNull();
	});
});
