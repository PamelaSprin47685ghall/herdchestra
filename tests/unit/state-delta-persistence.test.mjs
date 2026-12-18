// Regression: persist() must not append a full state snapshot per mutation.
//
// A long session once reached 28 GiB because every settle/drain/break
// appended the entire {features, ledger, transplants} snapshot to the journal
// (O(snaps x state)). The fix appends checkpoints + small deltas instead.
// These tests pin: (1) total persisted bytes stay ~linear in real content,
// (2) fold-restore reproduces live features/transplants/ledger status,
// (3) legacy v1 full snapshots (including an ignored `relax` slice) still restore,
// (4) a failed append retries without losing the pending delta.

import { describe, expect, test } from "bun:test";
import {
	applyStateDelta,
	checkpointSnapshot,
	diffStateSnapshot,
	mergePersistedStateRecords,
	planStateRecord,
} from "../../src/core/domain/state-delta.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";

function fakeHost(messages = []) {
	return {
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
			messagesOf: () => messages,
		},
		prefix: {
			capture: () => null,
			materialize: () => [],
		},
		report: { record: () => {} },
	};
}

const CONV = [
	{ role: "user", content: [{ type: "text", text: "do work" }], timestamp: 1 },
	{
		role: "assistant",
		content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }],
		timestamp: 2,
	},
	{ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "out" }], timestamp: 3 },
];

const TRANSPLANT_BATCH = {
	anchorKind: "user",
	anchorText: "wake",
	anchorToolCallId: null,
	exitPromptText: "wake",
	scopes: [{ scopeId: "qa-1", role: "qa", messages: [{ role: "user", content: "hi" }] }],
};

describe("state-delta domain functions", () => {
	test("diff/apply round-trips transplant appends, ledger and features; legacy relax is ignored", () => {
		const base = {
			version: 1,
			features: { chinese: "on", model: "inherit" },
			ledger: { version: 1, seq: 0, readySeq: 0, order: [], scopes: {}, readyQueue: [] },
			transplants: [],
		};
		const next = {
			...base,
			features: { chinese: "off", model: "smol:high" },
			ledger: { ...base.ledger, seq: 3 },
			transplants: [TRANSPLANT_BATCH],
		};
		const delta = diffStateSnapshot(base, next);
		expect(Object.hasOwn(delta, "relax")).toBe(false);
		expect(delta.transplantAppend).toHaveLength(1);
		expect(delta.features).toEqual(next.features);
		const folded = applyStateDelta(base, delta);
		expect(Object.hasOwn(folded, "relax")).toBe(false);
		expect(folded.transplants).toHaveLength(1);
		expect(folded.ledger.seq).toBe(3);
		expect(folded.features).toEqual(next.features);

		// A rebuilt transplant list (reset) must replace, not append.
		const rebuilt = { ...next, transplants: [] };
		const replacement = diffStateSnapshot(next, rebuilt);
		expect(replacement.transplantAppend).toBeUndefined();
		expect(applyStateDelta(next, replacement).transplants).toEqual([]);

		// Legacy `relax` slices on either side of a diff are ignored, never carried.
		const legacyBase = { ...base, relax: { c1: { kind: "none" } } };
		const legacyNext = { ...next, relax: { c1: { kind: "none" }, c2: { kind: "compact" } } };
		const legacyDelta = diffStateSnapshot(legacyBase, legacyNext);
		expect(Object.hasOwn(legacyDelta, "relax")).toBe(false);
		expect(Object.hasOwn(applyStateDelta(legacyBase, legacyDelta), "relax")).toBe(false);
	});

	test("merge treats full snapshots as checkpoints, ignores orphan deltas and legacy relax fields", () => {
		const legacy = {
			version: 1,
			features: { chinese: "on", model: "inherit" },
			ledger: null,
			relax: { c1: { kind: "none" } },
			transplants: [],
		};
		const mergedLegacy = mergePersistedStateRecords([legacy]);
		expect(mergedLegacy).not.toBeNull();
		expect(Object.hasOwn(mergedLegacy, "relax")).toBe(false);
		expect(mergedLegacy.features).toEqual(legacy.features);

		const orphan = { format: "delta", version: 2, seq: 1, delta: { features: { chinese: "off" } } };
		expect(mergePersistedStateRecords([orphan])).toBeNull();

		// Legacy `relax` inside a delta is folded away while other slices still apply.
		const delta = {
			format: "delta",
			version: 2,
			seq: 1,
			delta: { transplantAppend: [TRANSPLANT_BATCH], relax: { c9: { kind: "none" } } },
		};
		const merged = mergePersistedStateRecords([legacy, delta]);
		expect(Object.hasOwn(merged, "relax")).toBe(false);
		expect(merged.transplants).toHaveLength(1);
		expect(mergePersistedStateRecords([])).toBeNull();
		expect(mergePersistedStateRecords(null)).toBeNull();
	});

	test("checkpoint prunes delivered scope payloads but keeps restore-readable fields", () => {
		const snap = {
			features: {},
			transplants: [],
			ledger: {
				version: 1,
				seq: 2,
				readySeq: 1,
				order: ["qa-a", "qa-b"],
				readyQueue: [],
				scopes: {
					"qa-a": {
						scopeId: "qa-a",
						role: "qa",
						task: `delivered task ${"t".repeat(5000)}`,
						label: null,
						status: "delivered",
						prefixState: "captured",
						report: `huge report ${"r".repeat(5000)}`,
						transplantMessages: [{ role: "user", content: "x" }],
						failed: false,
						reason: null,
						startedAt: 1,
						readyAt: 2,
						readyOrder: 1,
						deliveredAt: 3,
					},
					"qa-b": {
						scopeId: "qa-b",
						role: "qa",
						task: "still running task",
						label: null,
						status: "running",
						prefixState: "pending",
						report: null,
						transplantMessages: null,
						failed: false,
						reason: null,
						startedAt: 4,
						readyAt: null,
						readyOrder: null,
						deliveredAt: null,
					},
				},
			},
		};
		const checkpoint = checkpointSnapshot(snap);
		const pruned = checkpoint.ledger.scopes["qa-a"];
		expect(pruned.task).toBeUndefined();
		expect(pruned.report).toBeUndefined();
		expect(pruned.status).toBe("delivered");
		expect(checkpoint.ledger.scopes["qa-b"].task).toBe("still running task");
		// Folding the checkpoint into restore inputs must survive restoreScopeLedger.
		const { restoreScopeLedger } = require("../../src/core/domain/scope-ledger.mjs");
		const restored = restoreScopeLedger(checkpoint.ledger);
		expect(restored.scopes["qa-a"].status).toBe("delivered");
		expect(restored.scopes["qa-b"].status).toBe("ready"); // interrupted -> failed ready (existing semantics)
	});
});

describe("StewardStation incremental persist", () => {
	test("many feature mutations append small deltas; fold-restore equals live state; bytes stay linear", () => {
		const records = [];
		const station = new StewardStation({
			host: fakeHost(CONV),
			env: {},
			onPersist: (record) => records.push(record),
		});
		const ctx = { sessionManager: {}, agent: { id: "Main" } };
		for (let i = 0; i < 40; i += 1) {
			const out = station.onHerdCommand(`chinese ${i % 2 === 0 ? "off" : "on"}`);
			expect(out.ok).toBe(true);
		}
		// Mutate the ledger and append a transplant batch so all state slices round-trip.
		const started = station.beginTask(
			{
				context: "",
				sync: { agent: "side", name: "front", task: "Coordinate mainline", solutionSpace: "" },
				async: [{ agent: "qa", name: "persist", task: "persist task", solutionSpace: "" }],
			},
			ctx,
			{ callId: "persist-1" },
		);
		expect(started.kind).toBe("mixed");
		expect(station.commitYield({ data: {} }).exitedScope).toBe(true);
		station.settleQaResult(started.scopeId, {
			report: "persist report",
			transplantMessages: [
				{ role: "assistant", content: [{ type: "text", text: "persist work" }], stopReason: "stop", timestamp: 7 },
			],
			yieldPayload: { data: { ok: true }, error: null },
		});
		station.drainReadyReports({ anchorKind: "user", anchorText: "PERSIST_WAKE" });

		expect(records.length).toBeGreaterThan(0);
		expect(records[0].format).toBe("checkpoint");
		for (const record of records.slice(1)) {
			expect(record.format).toBe("delta");
			expect(JSON.stringify(record).length).toBeLessThan(2000); // never a full snapshot
		}
		const merged = mergePersistedStateRecords(records);
		const live = station.serializeState();
		expect(merged.features).toEqual(live.features);
		expect(merged.ledger).toEqual(live.ledger);
		expect(merged.transplants).toEqual(live.transplants);

		const totalBytes = records.reduce((sum, r) => sum + JSON.stringify(r).length, 0);
		const fullSnapBytes = JSON.stringify(station.serializeState()).length;
		// Compare against the *old* behavior: 40 full snapshots. Deltas must stay
		// well under that total, and every single delta stays tiny (asserted above).
		expect(totalBytes).toBeLessThan(fullSnapBytes * 40 * 0.75);
	});

	test("a failed append does not advance the baseline; the next persist retries the change", () => {
		const records = [];
		let failNext = false;
		const station = new StewardStation({
			host: fakeHost(CONV),
			env: {},
			onPersist: (record) => {
				if (failNext) throw new Error("disk full (injected)");
				records.push(record);
			},
		});
		expect(station.onHerdCommand("chinese off").ok).toBe(true);
		// No mutation since the last successful persist: empty delta, no append,
		// persist() is a successful no-op even with the sink armed to fail.
		failNext = true;
		expect(station.persist()).toBe(true);
		expect(records).toHaveLength(1);
		failNext = false;
		expect(station.onHerdCommand("chinese on").ok).toBe(true);
		failNext = true;
		const failed = station.onHerdCommand("chinese off");
		// onHerdCommand reports ok based on parsing; persist failure is recorded, not fatal.
		expect(failed.ok).toBe(true);
		failNext = false;
		expect(station.persist()).toBe(true); // retry flushes the missed delta
		const merged = mergePersistedStateRecords(records);
		expect(merged.features).toEqual(station.features);
	});

	test("restored snapshot forces a checkpoint on first persist and ignores legacy relax", () => {
		const records = [];
		const legacy = {
			version: 1,
			features: { chinese: "on", model: "inherit" },
			ledger: { version: 1, seq: 0, readySeq: 0, order: [], scopes: {}, readyQueue: [] },
			relax: { c1: { kind: "none" } },
			transplants: [],
		};
		const station = new StewardStation({
			host: fakeHost(CONV),
			env: {},
			restoredState: legacy,
			onPersist: (record) => records.push(record),
		});
		expect(station.persist()).toBe(true);
		expect(records).toHaveLength(1);
		expect(records[0].format).toBe("checkpoint");
		expect(Object.hasOwn(records[0], "relax")).toBe(false);
		const merged = mergePersistedStateRecords([legacy, ...records]);
		expect(Object.hasOwn(merged, "relax")).toBe(false);
		expect(merged.features).toEqual(station.features);
		expect(merged.transplants).toEqual(station.serializeState().transplants);
	});
});
