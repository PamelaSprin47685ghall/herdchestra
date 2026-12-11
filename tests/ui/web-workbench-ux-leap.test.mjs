import { describe, expect, test } from "bun:test";
import { describeTool } from "../../web/src/protocol/tool-view";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { buildTurnGroupsResumable } from "../../web/src/lib/build-steps";

describe("web/protocol/tool-view allocatedScope priority fix", () => {
	test("prefers allocated details.result.scope (qa-auth-edge) over raw args.name (auth-edge)", () => {
		const view = describeTool({
			id: "tc-1",
			name: "todo",
			status: "completed",
			args: { mode: "async", role: "qa", name: "auth-edge", task: "验证认证边界" },
			details: { result: { scope: "qa-auth-edge", mode: "async", role: "qa" } },
			result: { content: [{ type: "text", text: "QA started asynchronously: qa-auth-edge" }] },
		});
		expect(view.scopeName).toBe("qa-auth-edge");
	});

	test("uses allocated scope for unnamed async QA and falls back to args.name while running", () => {
		const unnamedDone = describeTool({
			id: "tc-2",
			name: "todo",
			status: "completed",
			args: { mode: "async", role: "qa", task: "匿名对抗测试" },
			details: { result: { scope: "qa-1" } },
		});
		expect(unnamedDone.scopeName).toBe("qa-1");

		const running = describeTool({
			id: "tc-3",
			name: "todo",
			status: "running",
			args: { mode: "async", role: "qa", name: "auth-edge", task: "运行中" },
		});
		expect(running.scopeName).toBe("auth-edge");
	});
});

describe("web/protocol/store artifact.update, subagent recentTools/tokens, and session subagentCount", () => {
	test("handles live artifact.update for active session, rejects foreign session, and clears on switch", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "snapshot",
			sessionId: "s1",
			payload: {
				session: { id: "s1", title: "Session 1", cwd: "/proj" },
				messages: [],
				artifacts: [{ id: "a0", path: "README.md", kind: "read", language: "markdown", content: "# hi" }],
				sessions: [
					{ id: "s1", title: "Session 1", cwd: "/proj", subagentCount: 3, modified: "2026-12-08T10:00:00.000Z" },
				],
			},
		});
		expect(state.artifacts).toHaveLength(1);
		expect(state.sessions[0]?.subagentCount).toBe(3);

		// Live update for matching session
		state = reduceWebState(state, {
			type: "artifact.update",
			sessionId: "s1",
			payload: {
				artifacts: [
					{ id: "a0", path: "README.md", kind: "read", language: "markdown", content: "# hi" },
					{
						id: "a1",
						path: "src/app.ts",
						kind: "edit",
						language: "typescript",
						previous: "const x = 1;",
						content: "const x = 2;",
						diff: { added: 1, removed: 1 },
					},
				],
			},
		});
		expect(state.artifacts).toHaveLength(2);
		expect(state.artifacts[1]?.path).toBe("src/app.ts");
		expect(state.artifacts[1]?.previous).toBe("const x = 1;");

		// Foreign session update MUST be ignored
		state = reduceWebState(state, {
			type: "artifact.update",
			sessionId: "s-other",
			payload: {
				artifacts: [{ id: "evil", path: "evil.ts", kind: "write", language: "typescript" }],
			},
		});
		expect(state.artifacts.map((a) => a.path)).toEqual(["README.md", "src/app.ts"]);

		// Switching session clears artifacts & subagents
		state = reduceWebState(state, {
			type: "session.switched",
			sessionId: "s2",
			payload: { session: { id: "s2", title: "Session 2" } },
		});
		expect(state.artifacts).toEqual([]);
		expect(state.subagents).toEqual([]);
	});

	test("preserves subagent recentTools and tokens across subagent.update frames", () => {
		let state = createInitialWebState();
		state = reduceWebState(state, {
			type: "subagent.update",
			payload: {
				subagent: { id: "qa-1", agent: "qa", task: "check ux", status: "running", startedAt: 100 },
			},
		});
		state = reduceWebState(state, {
			type: "subagent.update",
			payload: {
				subagent: {
					id: "qa-1",
					agent: "qa",
					status: "running",
					toolCount: 3,
					tokens: 1450,
					recentTools: [
						{ name: "read", status: "completed" },
						{ name: "bash", status: "running" },
					],
				},
			},
		});
		expect(state.subagents[0]?.tokens).toBe(1450);
		expect(state.subagents[0]?.recentTools).toEqual([
			{ name: "read", status: "completed" },
			{ name: "bash", status: "running" },
		]);

		// Malformed recentTools degrades cleanly instead of crashing
		state = reduceWebState(state, {
			type: "subagent.update",
			payload: {
				subagent: { id: "qa-1", status: "running", toolCount: 4, recentTools: "not-an-array" },
			},
		});
		expect(Array.isArray(state.subagents[0]?.recentTools)).toBe(true);
	});
});

