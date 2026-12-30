import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordDiagnostic, recentDiagnostics, clearDiagnostics } from "../../src/host/diagnostics.mjs";
import {
	capturePrefixPointer,
	readPrefixSliceFromDisk,
	createPrefixMaterializer,
} from "../../src/host/prefix-store.mjs";
import {
	pinToolDescriptors,
	releaseToolDescriptors,
	hasToolDescriptorPolicy,
} from "../../src/host/tool-descriptors.mjs";
import {
	observeParentWireTools,
	parentWireToolPrefix,
	pinChildWireTools,
	applyChildWireTools,
} from "../../src/host/wire-prefix.mjs";
import {
	createScopeLedger,
	registerScope,
	attachPrefixPointer,
	serializeScopeLedger,
	restoreScopeLedger,
} from "../../src/core/scope-ledger.mjs";
import { createMemoryPointer } from "../../src/core/prefix-pointer.mjs";
import { diffStateSnapshot, applyStateDelta, mergePersistedStateRecords, checkpointSnapshot } from "../../src/core/state-delta.mjs";

describe("V9 diagnostics ring buffer", () => {
	test("caps entries at 64 and supports clearDiagnostics", () => {
		clearDiagnostics();
		for (let i = 0; i < 80; i += 1) {
			recordDiagnostic("prefix", new Error(`err-${i}`), { i });
		}
		const all = recentDiagnostics();
		expect(all.length).toBe(64);
		expect(all[0].message).toBe("err-16");
		expect(all.at(-1).message).toBe("err-79");
		clearDiagnostics();
		expect(recentDiagnostics().length).toBe(0);
	});
});

describe("V9 prefix-store disk byte-slice pointers", () => {
	test("captures byteOffset before subsequent appends and materializes lazily", () => {
		const dir = mkdtempSync(join(tmpdir(), "herd-v9-prefix-"));
		const file = join(dir, "parent.jsonl");
		try {
			const line1 = JSON.stringify({ type: "message", id: "m1", message: { role: "user", timestamp: 1, content: "root" } }) + "\n";
			const line2 = JSON.stringify({ type: "message", id: "m2", parentId: "m1", message: { role: "toolResult", toolCallId: "tc-goal", timestamp: 2, content: "park" } }) + "\n";
			writeFileSync(file, line1 + line2, "utf8");

			const manager = {
				flushSync() {},
				getSessionFile: () => file,
				getLeafId: () => "m2",
			};
			const ptr = capturePrefixPointer(manager, null, ["tc-goal"]);
			expect(ptr.kind).toBe("disk");
			expect(ptr.byteOffset).toBe(Buffer.byteLength(line1 + line2, "utf8"));

			// Parent appends after fork boundary; child must never see line3.
			const line3 = JSON.stringify({ type: "message", id: "m3", parentId: "m2", message: { role: "user", timestamp: 3, content: "after-fork" } }) + "\n";
			appendFileSync(file, line3, "utf8");
			expect(readPrefixSliceFromDisk(file, ptr.byteOffset)).toBe(line1 + line2);

			const mat = createPrefixMaterializer();
			const first = mat.materialize(ptr);
			const second = mat.materialize(ptr);
			expect(second).toBe(first);
			expect(first.map((m) => m.content)).toEqual(["root"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("falls back to memory pointer when session manager has no file", () => {
		const ptr = capturePrefixPointer({}, [{ role: "user", timestamp: 1, content: "mem" }]);
		expect(ptr.kind).toBe("memory");
		expect(ptr.messages.length).toBe(1);
	});

	test("materializes only the latest compaction summary and preserves branch_summary across multiple compactions", () => {
		const dir = mkdtempSync(join(tmpdir(), "herd-v9-multicompact-"));
		const file = join(dir, "parent.jsonl");
		try {
			const lines = [
				{ type: "message", id: "m1", message: { role: "user", timestamp: 1, content: "old-1" } },
				{ type: "compaction", id: "c1", parentId: "m1", summary: "summary-1", firstKeptEntryId: "", timestamp: 2 },
				{ type: "message", id: "m2", parentId: "c1", message: { role: "user", timestamp: 3, content: "old-2" } },
				{ type: "compaction", id: "c2", parentId: "m2", summary: "summary-2", firstKeptEntryId: "", timestamp: 4 },
				{ type: "message", id: "m3", parentId: "c2", message: { role: "user", timestamp: 5, content: "kept-after-c2" } },
				{ type: "compaction", id: "c3", parentId: "m3", summary: "summary-3", firstKeptEntryId: "m3", timestamp: 6 },
				{ type: "message", id: "m4", parentId: "c3", message: { role: "user", timestamp: 7, content: "latest-user" } },
				{ type: "branch_summary", id: "b1", parentId: "m4", summary: "branch-after-c3", timestamp: 8 },
			].map((e) => JSON.stringify(e)).join("\n") + "\n";
			writeFileSync(file, lines, "utf8");

			const ptr = capturePrefixPointer({ flushSync() {}, getSessionFile: () => file, getLeafId: () => "b1" }, []);
			const msgs = createPrefixMaterializer().materialize(ptr);
			expect(msgs.map((m) => m.role === "compactionSummary" || m.role === "branchSummary" ? `${m.role}:${m.summary}` : m.content)).toEqual([
				"compactionSummary:summary-3",
				"kept-after-c2",
				"latest-user",
				"branchSummary:branch-after-c3",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("memory fallback ignores empty liveMessages array and reads buildSessionContext", () => {
		const latest = [{ role: "compactionSummary", summary: "latest", timestamp: 10 }, { role: "user", timestamp: 11, content: "after" }];
		const ptr = capturePrefixPointer({ buildSessionContext: () => ({ messages: latest }) }, []);
		expect(ptr.kind).toBe("memory");
		expect(ptr.messages).toEqual(latest);
	});
});

describe("V9 disk-safe scope-ledger serialization & per-scope state-delta", () => {
	test("strips memory pointer messages from serialized ledger and emits compact scopeLedgerPatch", () => {
		let ledger = createScopeLedger();
		const r1 = registerScope(ledger, { task: "first", name: "alpha", role: "scout", now: 1 });
		const memPtr = createMemoryPointer({ messages: [{ role: "user", content: "x".repeat(2000) }] });
		ledger = attachPrefixPointer(r1.ledger, r1.scopeId, memPtr);

		const ser1 = serializeScopeLedger(ledger);
		expect(ser1.scopes.alpha.prefixPointer).toBeNull();

		const r2 = registerScope(ledger, { task: "second", name: "beta", role: "qa", now: 2 });
		const ser2 = serializeScopeLedger(r2.ledger);

		const delta = diffStateSnapshot({ scopeLedger: ser1, flight: { phase: "dispatch", wakePending: false } }, { scopeLedger: ser2, flight: { phase: "dispatch", wakePending: false } });
		expect(delta.scopeLedger).toBeUndefined();
		expect(delta.scopeLedgerPatch).toBeDefined();
		expect(Object.keys(delta.scopeLedgerPatch.upsert)).toEqual(["beta"]);

		const merged = mergePersistedStateRecords([
			checkpointSnapshot({ scopeLedger: ser1, flight: { phase: "dispatch", wakePending: false } }),
			{ format: "delta", delta },
		]);
		const restored = restoreScopeLedger(merged.scopeLedger);
		expect(restored.order).toEqual(["alpha", "beta"]);

		// Legacy full-scopeLedger delta still applies.
		const legacy = applyStateDelta(merged, { scopeLedger: ser1 });
		expect(legacy.scopeLedger.order).toEqual(["alpha"]);

		// Transition from null to full ledger must emit full scopeLedger, not scopeLedgerPatch.
		const initialDelta = diffStateSnapshot({ scopeLedger: null, flight: null }, { scopeLedger: ser1, flight: null });
		expect(initialDelta.scopeLedgerPatch).toBeUndefined();
		expect(initialDelta.scopeLedger).toBeDefined();
		const replayed = applyStateDelta({ scopeLedger: null, flight: null }, initialDelta);
		expect(Object.keys(replayed.scopeLedger.scopes)).toEqual(["alpha"]);
	});
});

describe("V9 tool-descriptors pinning", () => {
	test("pins inlineToolDescriptors off and restores prior override on release", () => {
		const vals = new Map([["inlineToolDescriptors", "auto"]]);
		const listeners = new Set();
		const settings = {
			rawValue: (s) => vals.get(s.id),
			underlyingValue: () => "auto",
			writeValue: (s, v) => vals.set(s.id, v),
			clearOverrideValue: (s) => vals.delete(s.id),
			onAnyEffectiveChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
		};
		const agent = { pruneToolDescriptions: true, commits: 0, commitWireTools() { this.commits += 1; } };
		const session = { agent };

		pinToolDescriptors(session, settings, true);
		expect(hasToolDescriptorPolicy(session)).toBe(true);
		expect(vals.get("inlineToolDescriptors")).toBe("off");
		expect(agent.pruneToolDescriptions).toBe(false);

		// Simulate host resetting setting back to auto -> listener re-pins to off.
		vals.set("inlineToolDescriptors", "auto");
		for (const fn of listeners) fn();
		expect(vals.get("inlineToolDescriptors")).toBe("off");

		releaseToolDescriptors(session);
		expect(hasToolDescriptorPolicy(session)).toBe(false);
		expect(vals.get("inlineToolDescriptors")).toBeUndefined();
		expect(agent.pruneToolDescriptions).toBe(true);
		expect(listeners.size).toBe(0);
	});
});

describe("V9 wire-prefix parity", () => {
	const model = { api: "anthropic-messages", provider: "anthropic", id: "claude", baseUrl: "https://api.example" };
	const parentTools = [
		{ name: "task", description: "parent task desc", input_schema: { type: "object" } },
		{ name: "yield", description: "parent yield desc", input_schema: { type: "object" } },
		{ name: "goal", description: "goal desc", input_schema: { type: "object" } },
		{ name: "todo", description: "todo desc", input_schema: { type: "object" } },
		{ name: "ask", description: "ask desc", input_schema: { type: "object" } },
	];
	function setup() {
		const parent = {};
		const child = {};
		observeParentWireTools(
			parent,
			{ model: "claude", messages: [{ role: "user", content: "hi" }], tools: parentTools },
			model,
		);
		const frame = parentWireToolPrefix(parent);
		expect(frame).not.toBeNull();
		pinChildWireTools(child, frame);
		return child;
	}

	test("overwrites any child wire tool roster with the exact parent frame", () => {
		const child = setup();
		const childPayload = {
			model: "claude",
			messages: [{ role: "user", content: "sub" }],
			tools: [
				{ name: "task", description: "different child desc", input_schema: { type: "object", required: ["x"] } },
				{ name: "yield", description: "different yield desc", input_schema: { type: "object" } },
				{ name: "child_only", description: "extra child tool", input_schema: { type: "object" } },
			],
		};
		const rewritten = applyChildWireTools(child, childPayload, model);
		expect(rewritten).toBeDefined();
		expect(rewritten.tools).toEqual(parentTools);
		expect(rewritten.messages).toEqual(childPayload.messages);

		const alreadyAligned = applyChildWireTools(
			child,
			{ model: "claude", messages: [{ role: "user", content: "sub" }], tools: parentTools },
			model,
		);
		expect(alreadyAligned).toBeUndefined();
	});

	test("injects parent tools when child payload lacks a tools array", () => {
		const child = setup();
		const rewritten = applyChildWireTools(
			child,
			{ model: "claude", messages: [{ role: "user", content: "sub" }] },
			model,
		);
		expect(rewritten).toBeDefined();
		expect(rewritten.tools).toEqual(parentTools);
	});

	test("respects the route boundary for models and prompt cache keys", () => {
		const child = setup();
		const payload = { model: "claude", messages: [{ role: "user", content: "sub" }], tools: [] };
		expect(applyChildWireTools(child, payload, { ...model, id: "other" })).toBeUndefined();
		expect(applyChildWireTools(child, { ...payload, model: "claude-other" }, model)).toBeUndefined();
		expect(
			applyChildWireTools(child, { ...payload, prompt_cache_key: "other-key" }, model),
		).toBeUndefined();
	});
});
