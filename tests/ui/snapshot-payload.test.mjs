import { describe, expect, test } from "bun:test";
import {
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
});
