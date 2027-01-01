import { describe, expect, test } from "bun:test";
import {
	capMessage,
	capTool,
	compactModels,
	compactSnapshotPayload,
	projectSnapshot,
} from "../../src/ui/domain/snapshot.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";

function hugeModel(extra = 5000) {
	return {
		provider: "provider-a",
		id: "model-a",
		name: "Model A",
		displayName: "Model A Display",
		label: "A",
		contextWindow: 200000,
		cost: { input: 1, output: 2 },
		extra: "x".repeat(extra),
	};
}

describe("snapshot payload compaction", () => {
	test("compactModels keeps only display fields the web UI renders", () => {
		expect(compactModels([hugeModel(2000)])).toEqual([
			{
				provider: "provider-a",
				id: "model-a",
				name: "Model A",
				displayName: "Model A Display",
				label: "A",
			},
		]);
		expect(compactModels([{ provider: "p", modelId: "m" }])).toEqual([
			{ provider: "p", id: "m" },
		]);
		expect(compactModels([null, "bad", {}])).toEqual([]);
	});

	test("compactSnapshotPayload strips TUI surface, displayGroups, overlays and trims models", () => {
		const payload = {
			type: "snapshot",
			seq: 9,
			session: { id: "s1" },
			surface: { root: { kind: "text", text: "x".repeat(10000) }, children: [] },
			surfaceDoc: { huge: "x".repeat(10000) },
			displayGroups: [{ id: "g", kind: "user", messages: [] }],
			overlays: [{ id: "o", kind: "text" }],
			models: [hugeModel(10000)],
			messages: [{ id: "m1", role: "user" }],
		};
		const compacted = compactSnapshotPayload(payload);
		expect(compacted).not.toBe(payload);
		expect("surface" in compacted).toBe(false);
		expect("surfaceDoc" in compacted).toBe(false);
		expect("displayGroups" in compacted).toBe(false);
		expect("overlays" in compacted).toBe(false);
		expect(compacted.models).toEqual(compactModels(payload.models));
		expect(compacted.messages).toBe(payload.messages);
		expect(compacted.seq).toBe(9);
	});

	test("bridge station trims models on update and projectSnapshot drops heavy unused fields", () => {
		const events = [];
		const station = createUiBridgeStation({
			cwd: "/tmp",
			capabilities: { dispatch: (event) => events.push(event) },
		});
		station.onModelsUpdate([hugeModel()]);
		const meta = events.find((event) => event.type === "meta.update");
		expect(meta.payload.models).toEqual(compactModels([hugeModel()]));

		const snapshot = station.snapshot();
		expect(snapshot.models).toEqual(compactModels([hugeModel()]));
		expect("surface" in snapshot).toBe(false);
		expect("displayGroups" in snapshot).toBe(false);
	});

	test("manager station compacts old-agent snapshots before caching and forwarding", () => {
		const sent = [];
		const station = createManagerStation({ send: (_ws, frame) => sent.push(frame) });
		const agentWs = { data: {}, close() {} };
		const hugeSnapshot = {
			type: "snapshot",
			seq: 1,
			session: { id: "s1" },
			surface: { root: { kind: "text", text: "x".repeat(10000) } },
			displayGroups: [{ id: "g" }],
			models: [hugeModel(10000)],
			messages: [],
		};
		expect(
			station.registerAgent(agentWs, {
				instanceId: "i1",
				pid: 1,
				session: { id: "s1" },
				snapshot: hugeSnapshot,
			}),
		).toBe(true);
		expect("surface" in station.agentById("i1").snapshot).toBe(false);
		expect(station.agentById("i1").snapshot.models).toEqual(compactModels(hugeSnapshot.models));

		const browserWs = { data: { id: "c1" }, close() {} };
		station.openBrowser(browserWs);
		const request = sent.find((frame) => frame.type === "manager.snapshot_request");
		expect(request).toBeTruthy();
		station.clientFrame(station.agentById("i1"), {
			clientId: request.clientId,
			generation: request.generation,
			revision: 2,
			frame: { ...hugeSnapshot, seq: 2 },
		});
		const delivered = sent.find((frame) => frame.type === "snapshot");
		expect(delivered).toBeTruthy();
		expect("surface" in delivered).toBe(false);
		expect("displayGroups" in delivered).toBe(false);
		expect(delivered.models).toEqual(compactModels(hugeSnapshot.models));
	});

	test("trace arrays are stripped from capped messages, tools, and forwarded snapshots", () => {
		const hugeTrace = Array.from({ length: 50 }, (_, index) => ({
			i: index,
			data: "x".repeat(5000),
		}));
		const message = capMessage({
			id: "m1",
			role: "toolResult",
			details: { trace: hugeTrace, exitCode: 0, output: "ok" },
			blocks: [],
		});
		expect(message.details.trace).toBeUndefined();
		expect(message.details.output).toBe("ok");
		expect(message.details.exitCode).toBe(0);

		const tool = capTool({
			toolCallId: "t1",
			result: { content: [], details: { trace: hugeTrace, innerCalls: [1] } },
			details: { trace: hugeTrace, beat: { durationMs: 5 } },
		});
		expect(tool.result.details.trace).toBeUndefined();
		expect(tool.result.details.innerCalls).toEqual([1]);
		expect(tool.details.trace).toBeUndefined();
		expect(tool.details.beat).toEqual({ durationMs: 5 });

		const compacted = compactSnapshotPayload({
			type: "snapshot",
			messages: [{ id: "m1", role: "toolResult", details: { trace: hugeTrace, exitCode: 0 } }],
			toolExecutions: {
				t1: {
					toolCallId: "t1",
					result: { content: [], details: { trace: hugeTrace } },
					details: { trace: hugeTrace, exitCode: 0 },
				},
			},
		});
		expect(compacted.messages[0].details).toEqual({ exitCode: 0 });
		expect(compacted.toolExecutions.t1.result.details.trace).toBeUndefined();
		expect(compacted.toolExecutions.t1.details).toEqual({ exitCode: 0 });
	});
});

test("the initial window keeps three real turns and pages to the first row without gaps", () => {
	const station = createUiBridgeStation({ capabilities: { dispatch() {} } });
	const branch = Array.from({ length: 600 }, (_, index) => ({
		type: "message", id: "row" + index,
		message: { role: index % 3 === 2 ? "assistant" : "user", synthetic: index % 3 === 1, content: "正文" },
	}));
	station.onSessionHydrate({ id: "long" }, branch);
	let { history, messages } = station.snapshot();
	expect(history).toEqual({ hasMore: true, earlierTurns: 197, oldestId: "row591" });
	expect(messages).toHaveLength(9);
	while (history.hasMore) {
		const page = station.historyPage({ before: history.oldestId, limit: 24, windowMode: "before" });
		expect(page.ok).toBe(true);
		messages = [...page.messages, ...messages];
		history = { ...page.history, oldestId: messages[0].id };
	}
	expect(messages.map(row => row.id)).toEqual(branch.map(row => row.id));
});

test("large turns use a byte budget, drop nested traces and keep only relevant or active tools", () => {
	const rows = Array.from({ length: 110 }, (_, i) => ({
		id: "row" + i, role: i === 0 ? "user" : "assistant",
		blocks: [{ type: "toolCall", id: "call" + i, resultText: "文".repeat(18000), details: { trace: ["trace-data"], innerCalls: [1] } }],
	}));
	const state = { widgets: {}, meta: {}, toolExecutions: {
		old: { toolCallId: "old", status: "completed", result: "stale" },
		current: { toolCallId: "call109", status: "completed" },
		active: { toolCallId: "active", status: "running" },
	} };
	const snap = projectSnapshot({ state, total: rows.length, range: (a, b) => rows.slice(a, b), countEarlierTurns: () => 1 });
	expect(snap.history).toEqual({ oldestId: "row108", earlierTurns: 1, hasMore: true });
	expect(Object.keys(snap.toolExecutions)).toEqual(["call109", "active"]);
	expect(snap.messages[0].blocks[0].details).toEqual({ innerCalls: [1] });
	expect(rows[108].blocks[0].details.trace).toEqual(["trace-data"]);
});
