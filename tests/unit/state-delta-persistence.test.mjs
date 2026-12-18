// Regression: persist() must not append a full state snapshot per mutation.
//
// A long session once reached 28 GiB because every settle/drain/break
// appended the entire {ledger, relax, transplants} snapshot to the journal
// (O(snaps x state)). The fix appends checkpoints + small deltas instead.
// These tests pin: (1) total persisted bytes stay ~linear in real content,
// (2) fold-restore reproduces live relax rules/transplants/ledger status,
// (3) legacy v1 full snapshots still restore, (4) a failed append retries
// without losing the pending delta.

import { describe, expect, test } from "bun:test";
import {
	applyStateDelta,
	checkpointSnapshot,
	diffStateSnapshot,
	mergePersistedStateRecords,
	planStateRecord,
} from "../../src/core/domain/state-delta.mjs";
import { compactRule, noneRule, normalizeRelaxRules } from "../../src/core/domain/relax.mjs";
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

describe("state-delta domain functions", () => {
	test("diff/apply round-trips relax tightening, transplant appends, ledger and features", () => {
		const base = {
			version: 1,
			features: { chinese: "on", model: "inherit" },
			ledger: { version: 1, seq: 0, readySeq: 0, order: [], scopes: {}, readyQueue: [] },
			relax: { c1: noneRule() },
			transplants: [],
		};
		const batch = {
			anchorKind: "user",
			anchorText: "wake",
			anchorToolCallId: null,
			exitPromptText: "wake",
			scopes: [{ scopeId: "qa-1", role: "qa", messages: [{ role: "user", content: "hi" }] }],
		};
		const next = {
			...base,
			features: { chinese: "off", model: "smol:high" },
			ledger: { ...base.ledger, seq: 3 },
			relax: { c1: noneRule(), c2: compactRule(0.5, "summary text") },
			transplants: [batch],
		};
		const delta = diffStateSnapshot(base, next);
		expect(delta.relax).toEqual({ c2: compactRule(0.5, "summary text") });
		expect(delta.transplantAppend).toHaveLength(1);
		expect(delta.features).toEqual(next.features);
		const folded = applyStateDelta(base, delta);
		expect(folded.relax).toEqual(next.relax);
		expect(folded.transplants).toHaveLength(1);
		expect(folded.ledger.seq).toBe(3);
		expect(folded.features).toEqual(next.features);

		// A rebuilt transplant list (reset) must replace, not append.
		const rebuilt = { ...next, transplants: [] };
		const replacement = diffStateSnapshot(next, rebuilt);
		expect(replacement.transplantAppend).toBeUndefined();
		expect(applyStateDelta(next, replacement).transplants).toEqual([]);
	});

	test("merge treats full snapshots as checkpoints and ignores orphan deltas", () => {
		const legacy = {
			version: 1,
			features: { chinese: "on", model: "inherit" },
			ledger: null,
			relax: { c1: noneRule() },
			transplants: [],
		};
		expect(mergePersistedStateRecords([legacy])?.relax).toEqual({ c1: noneRule() });
		const orphan = { format: "delta", version: 2, seq: 1, delta: { relax: { c9: noneRule() } } };
		expect(mergePersistedStateRecords([orphan])).toBeNull();
		const merged = mergePersistedStateRecords([legacy, orphan]);
		expect(merged?.relax).toEqual({ c1: noneRule(), c9: noneRule() });
		expect(mergePersistedStateRecords([])).toBeNull();
		expect(mergePersistedStateRecords(null)).toBeNull();
	});

	test("checkpoint prunes delivered scope payloads but keeps restore-readable fields", () => {
		const snap = {
			features: {},
			relax: {},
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
						relaxRules: { c1: noneRule() },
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
						relaxRules: null,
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
	test("many breaks append small deltas; fold-restore equals live state; bytes stay linear", () => {
		const records = [];
		const station = new StewardStation({
			host: fakeHost(CONV),
			env: {},
			onPersist: (record) => records.push(record),
		});
		const ctx = { sessionManager: {}, agent: { id: "Main" } };
		for (let i = 0; i < 40; i += 1) {
			const out = station.commitBreak({ relax: `1. bash, compact 0.5 rule-${i}` }, ctx, { callId: `b-${i}` });
			expect(out.ok).toBe(true);
		}
		expect(records.length).toBeGreaterThan(0);
		expect(records[0].format).toBe("checkpoint");
		for (const record of records.slice(1)) {
			expect(record.format).toBe("delta");
			expect(JSON.stringify(record).length).toBeLessThan(2000); // never a full snapshot
		}
		const merged = mergePersistedStateRecords(records);
		expect(normalizeRelaxRules(merged.relax)).toEqual(station.relaxRulesSnapshot());
		expect(station.relaxRulesSnapshot().c1).toEqual(compactRule(0.5, "rule-39"));

		const totalBytes = records.reduce((sum, r) => sum + JSON.stringify(r).length, 0);
		const fullSnapBytes = JSON.stringify(station.serializeState()).length;
		// Each delta record carries fixed framing overhead plus the ADT rule
		// object (~135B), so compare against the *old* behavior: 40 full
		// snapshots. Deltas must stay well under that total, and every single
		// delta stays tiny (asserted above).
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
		const ctx = { sessionManager: {}, agent: { id: "Main" } };
		expect(station.commitBreak({ relax: "1. bash, compact 0.5 first" }, ctx, { callId: "b-1" }).ok).toBe(true);
		// No mutation since the last successful persist: empty delta, no append,
		// persist() is a successful no-op even with the sink armed to fail.
		failNext = true;
		expect(station.persist()).toBe(true);
		expect(records).toHaveLength(1);
		failNext = false;
		expect(station.commitBreak({ relax: "1. bash, compact 0.5 second" }, ctx, { callId: "b-2" }).ok).toBe(true);
		failNext = true;
		const failed = station.commitBreak({ relax: "1. bash, compact 0.5 third" }, ctx, { callId: "b-3" });
		// commitBreak reports ok based on planning; persist failure is recorded, not fatal.
		expect(failed.ok).toBe(true);
		failNext = false;
		expect(station.persist()).toBe(true); // retry flushes the missed delta
		const merged = mergePersistedStateRecords(records);
		expect(normalizeRelaxRules(merged.relax)).toEqual(station.relaxRulesSnapshot());
	});

	test("restored snapshot forces a checkpoint on first persist", () => {
		const records = [];
		const legacy = {
			version: 1,
			features: { chinese: "on", model: "inherit" },
			ledger: { version: 1, seq: 0, readySeq: 0, order: [], scopes: {}, readyQueue: [] },
			relax: { c1: noneRule() },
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
		const merged = mergePersistedStateRecords([legacy, ...records]);
		expect(normalizeRelaxRules(merged.relax)).toEqual(station.relaxRulesSnapshot());
	});
});
