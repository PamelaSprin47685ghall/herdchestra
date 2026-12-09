import { describe, expect, test } from "bun:test";
import {
	MAX_PREFIX_EVENTS,
	applyLedgerTelemetry,
	applyPrefixTelemetry,
	createTelemetryState,
	snapshotTelemetry,
} from "../../src/ui/domain/telemetry.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { wireHooks } from "../../src/ui/hooks.mjs";
import {
	TELEMETRY_PREFIX_CHANNEL,
	wireProviderObservation,
} from "../../src/host/provider-observer.mjs";
import {
	TELEMETRY_LEDGER_CHANNEL,
	createStatusRuntime,
} from "../../src/host/status.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import {
	createInitialWorkbenchState,
	deriveWorkbenchBadges,
	openTelemetryInWorkbench,
} from "../../web/src/lib/workbench";

function makeEventBus() {
	const listeners = new Map();
	return {
		on(channel, fn) {
			const set = listeners.get(channel) ?? new Set();
			set.add(fn);
			listeners.set(channel, set);
			return () => set.delete(fn);
		},
		emit(channel, payload) {
			for (const fn of listeners.get(channel) ?? []) fn(payload);
		},
		count(channel) {
			return listeners.get(channel)?.size ?? 0;
		},
	};
}

describe("Slice 5 — UI telemetry domain (pure sync)", () => {
	test("bounds prefix history to MAX_PREFIX_EVENTS, tracks preserved vs break counts, and fails closed", () => {
		let state = createTelemetryState();
		expect(applyPrefixTelemetry(state, null)).toBe(state);
		expect(applyPrefixTelemetry(state, {})).toBe(state);

		for (let i = 1; i <= MAX_PREFIX_EVENTS + 6; i += 1) {
			const classification = i === 1 ? "baseline" : i % 5 === 0 ? "prefix-changed" : "prefix-preserved";
			state = applyPrefixTelemetry(state, {
				scopeId: "main",
				role: "steward",
				provider: "anthropic",
				modelId: "claude-opus-4-6",
				sequence: i,
				classification,
				format: "anthropic-messages",
				messageCount: i + 1,
				changedFields: classification === "prefix-changed" ? ["tools"] : [],
				firstDifference:
					classification === "prefix-changed"
						? { index: 2, before: "hash-a", after: "hash-b" }
						: null,
				timestamp: 1000 + i,
			});
		}
		expect(state.prefix.history).toHaveLength(MAX_PREFIX_EVENTS);
		expect(state.prefix.latest.sequence).toBe(MAX_PREFIX_EVENTS + 6);
		expect(state.prefix.breakCount).toBe(7); // 5, 10, 15, 20, 25, 30, 35
		expect(state.prefix.preservedCount).toBe(30);
	});

	test("normalizes and deterministically sorts multi-model ledger rows (root first, then cost desc)", () => {
		let state = createTelemetryState();
		state = applyLedgerTelemetry(state, {
			updatedAt: 9999,
			total: {
				input: 12000,
				cacheRead: 9000,
				cacheWrite: 1000,
				output: 2000,
				cost: 0.42,
				cacheRate: 0.75,
				requests: 5,
			},
			buckets: [
				{
					key: "qa:openai/gpt-5-mini",
					role: "qa",
					provider: "openai",
					modelId: "gpt-5-mini",
					input: 4000,
					cacheRead: 3000,
					cacheWrite: 0,
					output: 800,
					cost: 0.02,
					cacheRate: 0.75,
					requests: 3,
				},
				{
					key: "root:anthropic/claude-opus-4-6",
					role: "root",
					provider: "anthropic",
					modelId: "claude-opus-4-6",
					input: 8000,
					cacheRead: 6000,
					cacheWrite: 1000,
					output: 1200,
					cost: 0.4,
					cacheRate: 0.75,
					requests: 2,
				},
			],
		});
		const snap = snapshotTelemetry(state);
		expect(snap.ledger.buckets.map((b) => b.role)).toEqual(["root", "qa"]);
		expect(snap.ledger.total.cost).toBe(0.42);
		expect(snap.ledger.total.requests).toBe(5);
	});
});

describe("Slice 5 — Orthogonal pi.events bridge: host emitters -> UI hooks -> BridgeStation -> Web store", () => {
	test("provider-observer and status runtime emit real prefix & ledger events over pi.events into UI BridgeStation and Web store", () => {
		const bus = makeEventBus();
		const piHandlers = new Map();
		const pi = {
			events: bus,
			on(event, fn) {
				const list = piHandlers.get(event) ?? [];
				list.push(fn);
				piHandlers.set(event, list);
			},
		};

		const dispatched = [];
		const bridge = createUiBridgeStation({
			cwd: "/repo",
			capabilities: { dispatch: (ev) => dispatched.push(ev) },
		});

		wireHooks({
			pi,
			getStation: () => bridge,
			onSessionStart: () => {},
			onSessionShutdown: () => {},
		});
		expect(bus.count(TELEMETRY_PREFIX_CHANNEL)).toBe(1);
		expect(bus.count(TELEMETRY_LEDGER_CHANNEL)).toBe(1);

		// Wire real provider-observer and emit two requests: baseline -> prefix-changed (tools mutated).
		const fakeStation = { scopeId: () => "main", role: () => "steward" };
		wireProviderObservation(pi, { station: () => fakeStation });

		const model = { api: "openai-completions", provider: "openai", id: "gpt-5.4" };
		const beforeHandlers = piHandlers.get("before_provider_request") ?? [];
		for (const fn of beforeHandlers) {
			fn(
				{
					payload: {
						model: "gpt-5.4",
						tools: [{ type: "function", function: { name: "read", parameters: {} } }],
						messages: [{ role: "user", content: "hello" }],
					},
				},
				{ model },
			);
			fn(
				{
					payload: {
						model: "gpt-5.4",
						tools: [{ type: "function", function: { name: "bash", parameters: {} } }],
						messages: [{ role: "user", content: "hello" }],
					},
				},
				{ model },
			);
		}

		// Wire real status runtime and record root + heterogeneous QA usage.
		const status = createStatusRuntime();
		status.install(pi);
		const rootCtx = {
			sessionManager: { getSessionId: () => "sess-1", getBranch: () => [] },
			model: { provider: "anthropic", id: "claude-opus-4-6" },
			hasUI: false,
		};
		const qaCtx = {
			sessionManager: { getSessionId: () => "sess-qa-1", getBranch: () => [] },
			agent: { kind: "subagent", parentId: "root" },
			model: { provider: "openai", id: "gpt-5-mini" },
			hasUI: false,
		};
		for (const fn of piHandlers.get("session_start") ?? []) fn({}, rootCtx);
		for (const fn of piHandlers.get("message_end") ?? []) {
			fn(
				{
					message: {
						role: "assistant",
						provider: "anthropic",
						model: "claude-opus-4-6",
						usage: {
							input: 1000,
							cacheRead: 4000,
							cacheWrite: 500,
							output: 300,
							cost: { total: 0.12 },
						},
					},
				},
				rootCtx,
			);
			fn(
				{
					message: {
						role: "assistant",
						provider: "openai",
						model: "gpt-5-mini",
						usage: {
							input: 500,
							cacheRead: 2000,
							cacheWrite: 0,
							output: 200,
							cost: { total: 0.01 },
						},
					},
				},
				qaCtx,
			);
		}

		const telemetryFrames = dispatched.filter((e) => e.type === "telemetry.update");
		expect(telemetryFrames.length).toBeGreaterThanOrEqual(4);

		const snap = bridge.snapshot();
		expect(snap.telemetry.prefix.breakCount).toBe(1);
		expect(snap.telemetry.prefix.latest.classification).toBe("prefix-changed");
		expect(snap.telemetry.prefix.latest.changedFields).toContain("tools");
		expect(snap.telemetry.ledger.buckets).toHaveLength(2);
		expect(snap.telemetry.ledger.buckets[0].role).toBe("root");
		expect(snap.telemetry.ledger.buckets[1].role).toBe("qa");
		expect(snap.telemetry.ledger.total.cost).toBeCloseTo(0.13, 6);

		// Reduce frames through browser WebState store + Workbench badge helpers.
		let web = createInitialWebState();
		web = reduceWebState(web, {
			type: "snapshot",
			session: { id: "sess-1" },
			telemetry: snap.telemetry,
		});
		expect(web.telemetry.prefix.breakCount).toBe(1);
		expect(web.telemetry.ledger.buckets).toHaveLength(2);

		// Foreign session telemetry frame is ignored.
		const ignored = reduceWebState(web, {
			type: "telemetry.update",
			sessionId: "sess-other",
			telemetry: createTelemetryState(),
		});
		expect(ignored.telemetry.prefix.breakCount).toBe(1);

		const badges = deriveWorkbenchBadges({
			artifacts: web.artifacts,
			subagents: web.subagents,
			overlays: web.overlays,
			telemetry: web.telemetry,
		});
		expect(badges.prefixBreaks).toBe(1);

		const wb = openTelemetryInWorkbench(createInitialWorkbenchState());
		expect(wb.open).toBe(true);
		expect(wb.tab).toBe("telemetry");

		// Session switch clears telemetry on BridgeStation and WebState.
		bridge.onSessionSwitch({ sessionManager: { getSessionId: () => "sess-2", getBranch: () => [] } });
		expect(bridge.snapshot().telemetry.prefix.breakCount).toBe(0);
		expect(bridge.snapshot().telemetry.ledger.buckets).toEqual([]);

		// Shutdown unsubscribes both telemetry bus listeners cleanly.
		for (const fn of piHandlers.get("session_shutdown") ?? []) fn({}, rootCtx);
		expect(bus.count(TELEMETRY_PREFIX_CHANNEL)).toBe(0);
		expect(bus.count(TELEMETRY_LEDGER_CHANNEL)).toBe(0);
	});
});
