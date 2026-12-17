// bootstrap 快照里的 sessions 直接喂给侧边栏。TUI 视角是「一个文件一行」，
// 一条续接过的对话会出现多次；目录（catalog）已按对话链折叠并带项目目录。
// 快照必须采用目录结果，否则刷新一次就多出几行同名的会话。
// Implements: src/ui/runtime/session-launch.mjs (createBootstrapSnapshot)
import { describe, expect, test } from "bun:test";
import { createBootstrapSnapshot } from "../../src/ui/runtime/session-launch.mjs";

const project = "/repo/project-a";

function makeSnapshot({ catalog, throws = false, tuiSessions = null } = {}) {
	const station = {
		snapshot: () => ({
			session: { id: "leaf" },
			sessions:
				tuiSessions ??
				[
					{ id: "leaf", title: "对话", modified: 300 },
					{ id: "mid", title: "对话", modified: 200 },
					{ id: "root", title: "对话", modified: 100 },
					{ id: "other-file", title: "另一条", modified: 50 },
				],
		}),
	};
	const adapter = { listProjectSessions: async () => [{ id: "adapter-fallback" }] };
	const ctx = { cwd: project, sessionManager: { getSessionDir: () => project } };
	const listSessions = async () => {
		if (throws) throw new Error("scan failed");
		return catalog ?? [];
	};
	return { station, adapter, ctx, listSessions };
}

describe("createBootstrapSnapshot: 会话列表按对话链折叠", () => {
	test("采用目录结果，而不是 TUI 的一文件一行", async () => {
		const deps = makeSnapshot({
			catalog: [
				{ id: "leaf", cwd: project, title: "对话", modified: 300, alternateIds: ["mid", "root"] },
				{ id: "other-file", cwd: project, title: "另一条", modified: 50, alternateIds: [] },
				{ id: "elsewhere", cwd: "/repo/project-b", title: "别的项目", modified: 400, alternateIds: [] },
			],
		});
		const snap = await createBootstrapSnapshot(deps)();

		expect(snap.sessions.map((item) => item.id)).toEqual(["leaf", "other-file"]);
		expect(snap.sessions.every((item) => item.cwd === project)).toBe(true);
	});

	test("目录扫描失败时回退到 TUI 列表", async () => {
		const deps = makeSnapshot({ throws: true });
		const snap = await createBootstrapSnapshot(deps)();
		expect(snap.sessions).toHaveLength(4);
	});

	test("目录里没有当前项目的会话时回退到 TUI 列表", async () => {
		const deps = makeSnapshot({ catalog: [{ id: "x", cwd: "/repo/project-b", modified: 1 }] });
		const snap = await createBootstrapSnapshot(deps)();
		expect(snap.sessions).toHaveLength(4);
	});

	test("没有目录来源时仍用 TUI 列表，不抛错", async () => {
		const deps = makeSnapshot();
		const snap = await createBootstrapSnapshot({ ...deps, listSessions: undefined })();
		expect(snap.sessions).toHaveLength(4);
	});

	test("快照保留当前会话目录，并补上 cwd", async () => {
		const deps = makeSnapshot({ catalog: [{ id: "leaf", cwd: project, modified: 300 }] });
		const snap = await createBootstrapSnapshot(deps)();
		expect(snap.session.cwd).toBe(project);
		expect(snap.session.sessionDir).toBe(project);
	});
});
