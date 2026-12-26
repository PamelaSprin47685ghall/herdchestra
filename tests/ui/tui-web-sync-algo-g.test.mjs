// QA RED — Algorithm G TUI ↔ Web state sync contract.
// Focus: TUI-originated model/thinking/session/usage/title changes must reach the
// Web store with valid state (no stale fallback, no corrupted meta.model).

import { describe, expect, test } from "bun:test";
import { normalizeMetaPatch } from "../../src/ui/domain/meta-normalize.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { wireHooks } from "../../src/ui/hooks.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";

function makePi({ thinkingLevel } = {}) {
	const handlers = new Map();
	return {
		events: undefined,
		on(event, fn) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		async emit(event, payload, ctx) {
			for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
		},
		getThinkingLevel: () => thinkingLevel,
	};
}

function createHarness({ adapter = null, thinkingLevel } = {}) {
	const pi = makePi({ thinkingLevel });
	const frames = [];
	const changes = [];
	const station = createUiBridgeStation({
		cwd: "/repo",
		capabilities: { dispatch: (event) => frames.push(event) },
	});
	wireHooks({
		pi,
		getStation: () => station,
		getAdapter: () => adapter,
		onSessionStart: () => {},
		onSessionShutdown: () => {},
		onSessionChange: (ctx) => changes.push(ctx),
	});
	return {
		pi,
		station,
		frames,
		changes,
		async fire(event, payload, ctx) {
			await pi.emit(event, payload, ctx);
		},
	};
}

function pumpWeb(state, frames, fromIndex = 0) {
	let next = state;
	for (let index = fromIndex; index < frames.length; index += 1) {
		next = reduceWebState(next, frames[index]);
	}
	return next;
}

function makeCtx(id, title, text) {
	const entries = [
		{
			type: "message",
			id: `${id}-u1`,
			message: { role: "user", attribution: "user", content: text },
		},
	];
	return {
		cwd: `/repo/${id}`,
		sessionManager: {
			getSessionId: () => id,
			getSessionFile: () => `/repo/${id}.jsonl`,
			getSessionName: () => title,
			getBranch: () => entries,
		},
	};
}

describe("Algorithm G — TUI model switch reaches Web UI", () => {
	test("empty-payload model_changed reads current model from ctx.model, ctx.models.current(), or explicit event.model", async () => {
		const cases = [
			{
				name: "ctx.model",
				payload: { type: "model_changed" },
				ctx: { model: { provider: "fixture-provider", id: "m-new" } },
			},
			{
				name: "ctx.models.current()",
				payload: { type: "model_changed" },
				ctx: { models: { current: () => ({ provider: "fixture-provider", id: "m-new" }) } },
			},
			{
				name: "explicit event.model",
				payload: { type: "model_changed", model: "fixture-provider/m-new" },
				ctx: {},
			},
		];

		for (const entry of cases) {
			const harness = createHarness();
			harness.station.onMetaUpdate({ model: { provider: "fixture-provider", id: "m-old" } });
			let web = pumpWeb(createInitialWebState(), harness.frames);
			expect(web.model).toMatchObject({ provider: "fixture-provider", id: "m-old" });
			const from = harness.frames.length;

			await harness.fire("model_changed", entry.payload, entry.ctx);

			const snapshot = harness.station.snapshot();
			expect(snapshot.meta.model, entry.name).toEqual({ provider: "fixture-provider", id: "m-new" });
			web = pumpWeb(web, harness.frames, from);
			expect(web.model, entry.name).toMatchObject({ provider: "fixture-provider", id: "m-new" });
			expect(web.meta.model, entry.name).toMatchObject({ provider: "fixture-provider", id: "m-new" });
		}
	});

	test("invalid model patch cannot corrupt station.meta.model or Web state", () => {
		const normalized = normalizeMetaPatch({ model: { type: "model_changed" } });
		expect(Object.hasOwn(normalized, "model")).toBe(false);
		expect(normalized.model).toBeUndefined();

		const harness = createHarness();
		harness.station.onMetaUpdate({ model: { provider: "fixture-provider", id: "m-old" } });
		let web = pumpWeb(createInitialWebState(), harness.frames);

		harness.station.onMetaUpdate({ model: { type: "model_changed" } });

		const snapshot = harness.station.snapshot();
		expect(snapshot.meta.model).toEqual({ provider: "fixture-provider", id: "m-old" });
		expect(snapshot.meta.model?.id).toBe("m-old");
		web = pumpWeb(web, harness.frames);
		expect(web.model).toMatchObject({ provider: "fixture-provider", id: "m-old" });
		expect(web.meta.model).toMatchObject({ provider: "fixture-provider", id: "m-old" });
	});
});

describe("Algorithm G — model/compaction events refresh context usage", () => {
	test("getAdapter usage refresh on model_changed and compaction events", async () => {
		let calls = 0;
		const adapter = {
			contextUsage() {
				calls += 1;
				return {
					context: { tokens: 100 * calls, contextWindow: 50000, percent: calls },
				};
			},
		};
		const harness = createHarness({ adapter });
		let web = createInitialWebState();
		let cursor = 0;
		const sync = () => {
			web = pumpWeb(web, harness.frames, cursor);
			cursor = harness.frames.length;
			return web;
		};

		await harness.fire("model_changed", { type: "model_changed" }, {
			model: { provider: "fixture-provider", id: "m-new" },
		});
		expect(calls).toBe(1);
		expect(harness.station.snapshot().usage.context).toMatchObject({ tokens: 100 });
		expect(sync().usage.context).toMatchObject({ tokens: 100 });

		for (const [index, event] of [
			"session_compact",
			"auto_compaction_end",
			"manual_compaction_end",
		].entries()) {
			await harness.fire(event, { type: event }, {});
			expect(calls).toBe(index + 2);
			expect(harness.station.snapshot().usage.context).toMatchObject({
				tokens: 100 * (index + 2),
			});
			expect(sync().usage.context).toMatchObject({ tokens: 100 * (index + 2) });
		}
	});
});

describe("Algorithm G — thinking level fallback when event omits field", () => {
	test("thinking_level_changed falls back to pi.getThinkingLevel() when payload has no level", async () => {
		const harness = createHarness({ thinkingLevel: "high" });
		let web = createInitialWebState();

		await harness.fire("thinking_level_changed", { type: "thinking_level_changed" }, {});

		expect(harness.station.snapshot().thinkingLevel).toBe("high");
		web = pumpWeb(web, harness.frames);
		expect(web.thinkingLevel).toBe("high");
		expect(web.meta.thinkingLevel).toBe("high");
	});
});

describe("Algorithm G — session_tree / session_clear hydration and usage reset", () => {
	test("session_tree switches branch via ctx and triggers onSessionChange", async () => {
		const ctxA = makeCtx("sess-A", "Alpha", "from A");
		const ctxB = makeCtx("sess-B", "Beta", "from B");
		const harness = createHarness();
		harness.station.onSessionSwitch(ctxA);
		harness.station.onUsageUpdate({ context: { tokens: 999, contextWindow: 10000, percent: 9 } });
		expect(JSON.stringify(harness.station.snapshot().messages)).toContain("from A");

		await harness.fire("session_tree", { type: "session_tree" }, ctxB);

		const snapshot = harness.station.snapshot();
		expect(snapshot.session.id).toBe("sess-B");
		expect(snapshot.session.title).toBe("Beta");
		expect(JSON.stringify(snapshot.messages)).toContain("from B");
		expect(JSON.stringify(snapshot.messages)).not.toContain("from A");
		expect(harness.changes.at(-1)).toBe(ctxB);
	});

	test("session_clear triggers onSessionChange and resets prior context usage", async () => {
		const ctxA = makeCtx("sess-A", "Alpha", "from A");
		const harness = createHarness();
		harness.station.onSessionSwitch(ctxA);
		harness.station.onUsageUpdate({
			tokens: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, total: 600 },
			context: { tokens: 600, contextWindow: 10000, percent: 6 },
		});
		expect(harness.station.snapshot().usage.context.tokens).toBe(600);

		await harness.fire("session_clear", { type: "session_clear" }, ctxA);

		const snapshot = harness.station.snapshot();
		expect(harness.changes.at(-1)).toBe(ctxA);
		expect(snapshot.usage.context ?? null).toBeNull();
		expect(snapshot.usage.tokens.total ?? 0).toBe(0);
	});
});

describe("Algorithm G — TUI rename updates session title in station and Web state", () => {
	test("onSessionInfoUpdate updates title/cwd and dispatches meta.update title", () => {
		const harness = createHarness();
		const station = harness.station;
		expect(typeof station.onSessionInfoUpdate).toBe("function");
		station.onSessionSwitch(makeCtx("sess-A", "Old", "hello"));
		let web = createInitialWebState();

		const outcome = station.onSessionInfoUpdate({ title: "Renamed", cwd: "/repo/moved" });

		expect(outcome.ok).toBe(true);
		expect(station.snapshot().session.title).toBe("Renamed");
		expect(station.snapshot().session.cwd).toBe("/repo/moved");
		web = pumpWeb(web, harness.frames);
		const title = web.liveSession.session?.title ?? web.session?.title;
		expect(title).toBe("Renamed");
	});
});
