import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	accumulateUsageTokens,
	recordRecentTool,
	toProgressRecentTools,
} from "../../src/host/sub-session.mjs";
import { SERVER_FRAMES } from "../../src/ui/domain/protocol.mjs";
import {
	MAX_SUBAGENTS,
	applySubagentLifecycle,
	applySubagentProgress,
	createSubagentRegistry,
	hydrateSubagents,
} from "../../src/ui/domain/subagents.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";
import { scanMachineSessions } from "../../src/ui/runtime/machine-catalog.mjs";
import {
	discoverSessionSubagents,
	isAllowedSubagentFile,
} from "../../src/ui/runtime/subagent-reader.mjs";

let rootTmp;

beforeAll(() => {
	rootTmp = mkdtempSync(join(tmpdir(), "herd-subagent-discovery-test-"));
});

afterAll(() => {
	if (rootTmp) rmSync(rootTmp, { recursive: true, force: true });
});

function jsonl(entries) {
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

describe("host/sub-session telemetry helpers", () => {
	test("accumulateUsageTokens handles totalTokens, component sums, and rejects invalid/negative values", () => {
		expect(accumulateUsageTokens({ totalTokens: 1280 })).toBe(1280);
		expect(
			accumulateUsageTokens({ input: 500, output: 200, cacheRead: 100, cacheWrite: 50 }),
		).toBe(850);
		expect(
			accumulateUsageTokens({ totalTokens: 0, input: 300, output: 120 }),
		).toBe(420);
		expect(accumulateUsageTokens(null)).toBe(0);
		expect(accumulateUsageTokens(undefined)).toBe(0);
		expect(accumulateUsageTokens({ totalTokens: -50 })).toBe(0);
		expect(accumulateUsageTokens({ totalTokens: Number.NaN, input: -10, output: "bad" })).toBe(0);
	});

	test("recordRecentTool updates in-place by id, bounds to max entries, and never mutates input", () => {
		const initial = Object.freeze([]);
		const step1 = recordRecentTool(initial, { id: "t1", name: "read", status: "running" });
		expect(initial).toHaveLength(0);
		expect(step1).toEqual([{ id: "t1", name: "read", status: "running" }]);

		const step2 = recordRecentTool(step1, { id: "t1", name: "read", status: "completed" });
		expect(step1[0].status).toBe("running");
		expect(step2).toEqual([{ id: "t1", name: "read", status: "completed" }]);

		let list = step2;
		for (let i = 2; i <= 9; i += 1) {
			list = recordRecentTool(list, { id: `t${i}`, name: `tool-${i}`, status: "completed" }, 6);
		}
		expect(list).toHaveLength(6);
		expect(list.map((item) => item.id)).toEqual(["t4", "t5", "t6", "t7", "t8", "t9"]);
	});

	test("toProgressRecentTools emits omp AgentProgress schema (newest-first, string tool/args, isError, endMs) and preserves Web fields", () => {
		const endTimes = new Map([
			["t1", 1000],
			["t2", 2000],
		]);
		const recorded = [
			{ id: "t1", name: "read", status: "completed" },
			{ id: "t2", name: "grep", status: "failed" },
		];
		const formatted = toProgressRecentTools(recorded, 3000, endTimes);
		expect(formatted).toEqual([
			{ tool: "grep", args: "", isError: true, endMs: 2000, name: "grep", status: "failed" },
			{ tool: "read", args: "", isError: false, endMs: 1000, name: "read", status: "completed" },
		]);
		// Every entry must satisfy omp's replaceTabs(recent.tool) contract (string tool & args)
		for (const item of formatted) {
			expect(typeof item.tool).toBe("string");
			expect(item.tool.includes("\t")).toBe(false);
			expect(typeof item.args).toBe("string");
			expect(typeof item.endMs).toBe("number");
			expect(typeof item.isError).toBe("boolean");
		}
		// Malformed entries without a valid name/tool are dropped cleanly
		expect(toProgressRecentTools([null, {}, { name: "" }, { tool: "bash", isError: true, endMs: 500 }])).toEqual([
			{ tool: "bash", args: "", isError: true, endMs: 500, name: "bash", status: "failed" },
		]);
	});
});

describe("ui/runtime/machine-catalog excludes child sub-sessions and annotates parent subagentCount", () => {
	test("child JSONLs with header.parentSession never pollute top-level list and increment parent subagentCount", async () => {
		const sessionDir = join(rootTmp, "catalog-sessions");
		const parentFile = join(sessionDir, "parent-1.jsonl");
		const parentSubDir = join(sessionDir, "parent-1");
		const standaloneFile = join(sessionDir, "standalone.jsonl");
		mkdirSync(parentSubDir, { recursive: true });

		writeFileSync(
			parentFile,
			jsonl([
				{ type: "session", id: "parent-1", cwd: "/proj/alpha", title: "Alpha Parent", timestamp: "2026-12-08T10:00:00.000Z" },
				{ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "build web ui" }] } },
			]),
			"utf8",
		);
		writeFileSync(
			standaloneFile,
			jsonl([
				{ type: "session", id: "standalone-1", cwd: "/proj/beta", title: "Beta Solo", timestamp: "2026-12-08T10:05:00.000Z" },
				{ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "solo task" }] } },
			]),
			"utf8",
		);
		// Child 1: exact canonical parentSession
		writeFileSync(
			join(parentSubDir, "qa-auth.jsonl"),
			jsonl([
				{ type: "session", id: "qa-auth", cwd: "/proj/alpha", parentSession: parentFile, timestamp: "2026-12-08T10:01:00.000Z" },
				{ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "verify auth edge" }] } },
			]),
			"utf8",
		);
		// Child 2: redundant /./ segment in parentSession path
		writeFileSync(
			join(parentSubDir, "qa-2.jsonl"),
			jsonl([
				{
					type: "session",
					id: "qa-2",
					cwd: "/proj/alpha",
					parentSession: `${sessionDir}/./parent-1.jsonl`,
					timestamp: "2026-12-08T10:02:00.000Z",
				},
				{ type: "message", id: "m1", message: { role: "user", content: [{ type: "text", text: "verify css" }] } },
			]),
			"utf8",
		);

		const { sessions: results } = await scanMachineSessions({ extraDirs: [sessionDir] });
		const ids = results.map((item) => item.id);
		expect(ids).toContain("parent-1");
		expect(ids).toContain("standalone-1");
		expect(ids).not.toContain("qa-auth");
		expect(ids).not.toContain("qa-2");

		const parentEntry = results.find((item) => item.id === "parent-1");
		const soloEntry = results.find((item) => item.id === "standalone-1");
		expect(parentEntry?.subagentCount).toBe(2);
		expect(soloEntry?.subagentCount).toBe(0);
	});
});

describe("ui/runtime/subagent-reader discoverSessionSubagents security & telemetry", () => {
	test("discovers valid child subagents with accurate counts while rejecting symlinks, non-jsonl, corrupt files, and cross-parent files", async () => {
		const dir = join(rootTmp, "discover-sessions");
		const outsideDir = join(rootTmp, "discover-outside");
		const parentFile = join(dir, "session-main.jsonl");
		const otherParentFile = join(dir, "session-other.jsonl");
		const subDir = join(dir, "session-main");
		mkdirSync(subDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		writeFileSync(
			parentFile,
			jsonl([{ type: "session", id: "session-main", cwd: "/proj/a" }]),
			"utf8",
		);
		writeFileSync(
			otherParentFile,
			jsonl([{ type: "session", id: "session-other", cwd: "/proj/b" }]),
			"utf8",
		);

		// Valid subagent 1
		writeFileSync(
			join(subDir, "qa-alpha.jsonl"),
			jsonl([
				{ type: "session", id: "qa-alpha", cwd: "/proj/a", parentSession: parentFile, timestamp: "2026-12-08T11:00:00.000Z" },
				{ type: "message", id: "u1", timestamp: "2026-12-08T11:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "检查权限边界与回归测试" }] } },
				{
					type: "message",
					id: "a1",
					timestamp: "2026-12-08T11:00:05.000Z",
					message: {
						role: "assistant",
						usage: { totalTokens: 640 },
						content: [
							{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/a.mjs" } },
							{ type: "toolCall", id: "tc2", name: "bash", arguments: { command: "bun test" } },
						],
					},
				},
				{
					type: "message",
					id: "a2",
					timestamp: "2026-12-08T11:00:12.000Z",
					message: {
						role: "assistant",
						usage: { input: 200, output: 110, cacheRead: 50, cacheWrite: 0 },
						content: [{ type: "text", text: "QA 完成：全部 12 项对抗断言已写入" }],
					},
				},
			]),
			"utf8",
		);

		// Valid subagent 2 (older timestamp to verify chronological sort)
		writeFileSync(
			join(subDir, "qa-early.jsonl"),
			jsonl([
				{ type: "session", id: "qa-early", cwd: "/proj/a", parentSession: parentFile, timestamp: "2026-12-08T10:50:00.000Z" },
				{ type: "message", id: "u1", timestamp: "2026-12-08T10:50:01.000Z", message: { role: "user", content: [{ type: "text", text: "首轮边界探查" }] } },
			]),
			"utf8",
		);

		// Adversarial 1: symlink to outside file
		const secretFile = join(outsideDir, "secret.jsonl");
		writeFileSync(
			secretFile,
			jsonl([{ type: "session", id: "secret", parentSession: parentFile }]),
			"utf8",
		);
		symlinkSync(secretFile, join(subDir, "qa-escape.jsonl"));

		// Adversarial 2: non-jsonl file
		writeFileSync(join(subDir, "notes.txt"), "ignore me", "utf8");

		// Adversarial 3: corrupt JSON header
		writeFileSync(join(subDir, "qa-corrupt.jsonl"), "{not valid json\n", "utf8");

		// Adversarial 4: explicit parentSession pointing to another parent
		writeFileSync(
			join(subDir, "qa-foreign.jsonl"),
			jsonl([{ type: "session", id: "qa-foreign", parentSession: otherParentFile }]),
			"utf8",
		);

		const discovered = await discoverSessionSubagents(parentFile);
		expect(discovered.map((run) => run.id)).toEqual(["qa-early", "qa-alpha"]);

		const alpha = discovered.find((run) => run.id === "qa-alpha");
		expect(alpha?.status).toBe("completed");
		expect(alpha?.toolCount).toBe(2);
		expect(alpha?.tokens).toBe(1000);
		expect(alpha?.task).toContain("检查权限边界");
		expect(alpha?.summary).toContain("QA 完成");
		expect(alpha?.lazyPrefixInherited).toBe(true);
		expect(Array.isArray(alpha?.recentTools)).toBe(true);

		// maxCount cap
		const capped = await discoverSessionSubagents(parentFile, { maxCount: 1 });
		expect(capped).toHaveLength(1);

		// Non-existent / null input degrades cleanly
		expect(await discoverSessionSubagents(null)).toEqual([]);
		expect(await discoverSessionSubagents(join(dir, "missing.jsonl"))).toEqual([]);
	});
});

describe("ui/domain/subagents pure hydrateSubagents & telemetry normalization", () => {
	test("hydrateSubagents preserves active running runs, merges history, respects MAX_SUBAGENTS, and stays immutable", () => {
		let live = createSubagentRegistry();
		live = applySubagentLifecycle(live, {
			id: "qa-live",
			agent: "qa",
			status: "started",
			task: "running task",
			sessionFile: "/tmp/s/qa-live.jsonl",
		}).list;
		live = applySubagentProgress(live, {
			id: "qa-live",
			toolCount: 4,
			tokens: 920,
			recentTools: [
				{ name: "read", status: "completed" },
				{ name: "bash", status: "running" },
			],
		}).list;

		const snapshotBefore = structuredClone(live);
		const discovered = [
			{
				id: "qa-live",
				agent: "qa",
				task: "stale disk task",
				status: "completed",
				sessionFile: "/tmp/s/qa-live.jsonl",
				toolCount: 1,
				tokens: 100,
			},
			{
				id: "qa-history",
				agent: "qa",
				task: "older historical run",
				status: "completed",
				sessionFile: "/tmp/s/qa-history.jsonl",
				toolCount: 3,
				tokens: 540,
			},
		];

		const merged = hydrateSubagents(live, discovered);
		expect(live).toEqual(snapshotBefore);

		const liveEntry = merged.find((run) => run.id === "qa-live");
		expect(liveEntry?.status).toBe("running");
		expect(liveEntry?.toolCount).toBe(4);
		expect(liveEntry?.tokens).toBe(920);
		expect(liveEntry?.recentTools).toEqual([
			{ name: "read", status: "completed" },
			{ name: "bash", status: "running" },
		]);

		const histEntry = merged.find((run) => run.id === "qa-history");
		expect(histEntry?.status).toBe("completed");
		expect(histEntry?.tokens).toBe(540);
		expect(histEntry?.sessionFile).toBe("/tmp/s/qa-history.jsonl");

		// Overflow cap
		const flood = Array.from({ length: MAX_SUBAGENTS + 10 }, (_, idx) => ({
			id: `qa-flood-${idx}`,
			status: "completed",
			sessionFile: `/tmp/s/qa-flood-${idx}.jsonl`,
		}));
		expect(hydrateSubagents([], flood).length).toBeLessThanOrEqual(MAX_SUBAGENTS);
	});

	test("applySubagentProgress rejects negative/NaN tokens and bounds recentTools to 6 valid items", () => {
		let list = applySubagentLifecycle([], {
			id: "qa-prog",
			agent: "qa",
			status: "started",
			task: "progress test",
		}).list;
		list = applySubagentProgress(list, {
			id: "qa-prog",
			toolCount: 7,
			tokens: 333,
			recentTools: Array.from({ length: 10 }, (_, i) => ({
				name: `tool-${i}`,
				status: i === 9 ? "running" : "completed",
			})),
		}).list;
		expect(list[0].tokens).toBe(333);
		expect(list[0].recentTools).toHaveLength(6);
		expect(list[0].recentTools[0].name).toBe("tool-4");
		expect(list[0].recentTools[5]).toEqual({ name: "tool-9", status: "running" });

		// Negative/NaN tokens should not corrupt existing positive tokens
		list = applySubagentProgress(list, {
			id: "qa-prog",
			tokens: -50,
		}).list;
		expect(list[0].tokens).toBe(333);
		list = applySubagentProgress(list, {
			id: "qa-prog",
			tokens: Number.NaN,
		}).list;
		expect(list[0].tokens).toBe(333);
	});
});

describe("ui/station live artifact.update frame & hydrated subagent authorization", () => {
	test("SERVER_FRAMES includes artifact.update and BridgeStation emits it immediately on file tool end", () => {
		expect(SERVER_FRAMES.has("artifact.update")).toBe(true);

		const frames = [];
		const station = createUiBridgeStation({
			capabilities: { dispatch: (frame) => frames.push(frame) },
		});
		station.onSessionHydrate(
			{ id: "s-live", file: "/tmp/s-live.jsonl", cwd: "/proj" },
			[],
		);
		frames.length = 0;

		// Non-artifact tool should NOT emit artifact.update
		station.onAgentEvent({
			type: "tool_execution_start",
			toolCallId: "tc-bash",
			toolName: "bash",
			args: { command: "echo hi" },
		});
		station.onAgentEvent({
			type: "tool_execution_end",
			toolCallId: "tc-bash",
			toolName: "bash",
			result: { content: [{ type: "text", text: "hi" }] },
			isError: false,
		});
		expect(frames.filter((f) => f.type === "artifact.update")).toHaveLength(0);

		// Write tool MUST emit artifact.update immediately without waiting for message_end
		station.onAgentEvent({
			type: "tool_execution_start",
			toolCallId: "tc-write",
			toolName: "write",
			args: { path: "src/live.ts", content: "export const ok = true;\n" },
		});
		station.onAgentEvent({
			type: "tool_execution_end",
			toolCallId: "tc-write",
			toolName: "write",
			result: { content: [{ type: "text", text: "wrote src/live.ts" }] },
			isError: false,
		});
		const artifactFrames = frames.filter((f) => f.type === "artifact.update");
		expect(artifactFrames).toHaveLength(1);
		expect(artifactFrames[0].payload.artifacts.some((a) => a.path === "src/live.ts")).toBe(true);
	});

	test("onSubagentsHydrate broadcasts snapshot and registers historical subagent files in ManagerStation", async () => {
		const dir = join(rootTmp, "mgr-auth");
		const subDir = join(dir, "s-auth");
		mkdirSync(subDir, { recursive: true });
		const subFile = join(subDir, "qa-hist.jsonl");
		writeFileSync(subFile, jsonl([{ type: "session", id: "qa-hist" }]), "utf8");

		const manager = createManagerStation({ send: () => {} });
		const agentWs = { data: {}, close: () => {} };
		manager.registerAgent(agentWs, {
			instanceId: "inst-1",
			pid: 1234,
			session: { id: "s-auth", file: join(dir, "s-auth.jsonl"), cwd: "/proj" },
		});
		const agent = manager.agentById("inst-1");

		const bridgeFrames = [];
		const station = createUiBridgeStation({
			capabilities: {
				dispatch: (frame) => {
					bridgeFrames.push(frame);
					if (frame.type === "snapshot") {
						manager.agentFrame(agent, { revision: 1, frame: { type: "snapshot", ...frame.payload } });
					}
				},
			},
		});
		station.onSessionHydrate(
			{ id: "s-auth", file: join(dir, "s-auth.jsonl"), cwd: "/proj" },
			[],
		);
		bridgeFrames.length = 0;

		station.onSubagentsHydrate([
			{
				id: "qa-hist",
				agent: "qa",
				task: "historical check",
				status: "completed",
				sessionFile: subFile,
				toolCount: 2,
				tokens: 400,
			},
		]);

		expect(bridgeFrames.some((f) => f.type === "snapshot")).toBe(true);
		const snap = bridgeFrames.find((f) => f.type === "snapshot");
		expect(snap.payload.subagents.map((r) => r.id)).toContain("qa-hist");

		const access = manager.subagentAccessOptions();
		const check = await isAllowedSubagentFile(subFile, access);
		expect(check.ok).toBe(true);
	});
});
