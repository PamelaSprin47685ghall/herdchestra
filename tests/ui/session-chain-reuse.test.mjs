// 一次对话会散落在多个文件里，实例可能注册在链上的旧 id 下。
// 打开这条对话时必须按【链】复用，否则每点一次就会多起一个 omp；
// omp 面对已被占用的对话会复制出整份文件（新 id），列表也就越点越长。
// Implements: src/ui/runtime/session-service.mjs (ensureSession / useLiveLookup)
import { describe, expect, test } from "bun:test";
import { createSessionService } from "../../src/ui/runtime/session-service.mjs";

const chain = [
	{ id: "leaf", path: "/s/leaf.jsonl", cwd: "/repo/a", title: "链尾", alternateIds: ["mid", "root"] },
	{ id: "other", path: "/s/other.jsonl", cwd: "/repo/b", title: "另一条", alternateIds: [] },
];

function service(overrides = {}) {
	const launches = [];
	const svc = createSessionService({
		loadSessions: () => chain,
		buildPlan: (session) => ({ tmuxSession: `tmux-${session.id}`, sessionId: session.id }),
		launch: async (plan) => {
			launches.push(plan.sessionId);
			return { ok: true };
		},
		awaitRegistration: async (plan) => ({ ok: true, instanceId: `inst-${plan.sessionId}` }),
		...overrides,
	});
	return { svc, launches };
}

describe("ensureSession: 按对话链复用", () => {
	test("链上旧 id 已被实例占用时不再启动", async () => {
		const { svc, launches } = service();
		const live = new Map([["root", { instanceId: "inst-root" }]]);
		svc.useLiveLookup((id) => live.get(id) ?? null);

		const outcome = await svc.ensureSession("root");
		expect(outcome).toEqual({ ok: true, kind: "reused", instanceId: "inst-root" });
		expect(launches).toEqual([]);
	});

	test("链尾被占用时，用旧 id 打开也复用", async () => {
		const { svc, launches } = service();
		const live = new Map([["leaf", { instanceId: "inst-leaf" }]]);
		svc.useLiveLookup((id) => live.get(id) ?? null);

		const outcome = await svc.ensureSession("mid");
		expect(outcome).toEqual({ ok: true, kind: "reused", instanceId: "inst-leaf" });
		expect(launches).toEqual([]);
	});

	test("链上没有任何实例时才重新启动一次，且用链尾文件", async () => {
		const { svc, launches } = service();
		svc.useLiveLookup(() => null);

		const outcome = await svc.ensureSession("mid");
		expect(outcome.ok).toBe(true);
		expect(launches).toEqual(["leaf"]);
	});

	test("两次并发打开同一条链只启动一次", async () => {
		const { svc, launches } = service();
		svc.useLiveLookup(() => null);

		await Promise.all([svc.ensureSession("root"), svc.ensureSession("leaf")]);
		expect(launches).toHaveLength(1);
	});

	test("不同对话互不影响", async () => {
		const { svc, launches } = service();
		const live = new Map([["leaf", { instanceId: "inst-leaf" }]]);
		svc.useLiveLookup((id) => live.get(id) ?? null);

		await svc.ensureSession("other");
		expect(launches).toEqual(["other"]);
	});
});
