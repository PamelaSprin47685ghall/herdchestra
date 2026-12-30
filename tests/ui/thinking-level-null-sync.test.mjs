// QA RED — Algorithm G thinkingLevel null / empty-options contract.
// TUI switching to a non-reasoning model emits thinkingLevel: null and
// thinkingLevels: []; Web must clear the stale level and hide the control
// instead of resurrecting the old selector value.

import { describe, expect, test } from "bun:test";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { metaFromSnapshot } from "../../web/src/protocol/reducers/normalize";
import { resolveThinkingOptions } from "../../web/src/lib/model-display";

function stateWithOldThinking() {
	let state = createInitialWebState();
	state = reduceWebState(state, {
		type: "meta.update",
		model: { provider: "fixture-provider", id: "m-old" },
		thinkingLevel: "high",
		thinkingLevels: ["off", "high"],
	});
	expect(state.thinkingLevel).toBe("high");
	expect(state.thinkingLevels).toEqual(["off", "high"]);
	return state;
}

describe("Algorithm G — meta.update drops thinkingLevel null", () => {
	test("explicit null + empty levels clears top-level, meta, and levels while preserving model", () => {
		let state = stateWithOldThinking();

		state = reduceWebState(state, {
			type: "meta.update",
			thinkingLevel: null,
			thinkingLevels: [],
		});

		expect(state.thinkingLevel).toBeNull();
		expect(state.meta.thinkingLevel).toBeNull();
		expect(state.thinkingLevels).toEqual([]);
		expect(state.model).toMatchObject({ provider: "fixture-provider", id: "m-old" });
	});

	test("missing thinkingLevel still preserves the previous selection", () => {
		let state = stateWithOldThinking();

		state = reduceWebState(state, {
			type: "meta.update",
			modes: { plan: { status: "active" } },
		});

		expect(state.thinkingLevel).toBe("high");
		expect(state.meta.thinkingLevel).toBe("high");
		expect(state.thinkingLevels).toEqual(["off", "high"]);
	});

	test("non-empty thinkingLevels still updates and replaces old options", () => {
		let state = stateWithOldThinking();

		state = reduceWebState(state, {
			type: "meta.update",
			thinkingLevel: "low",
			thinkingLevels: ["off", "low", "medium"],
		});

		expect(state.thinkingLevel).toBe("low");
		expect(state.meta.thinkingLevel).toBe("low");
		expect(state.thinkingLevels).toEqual(["off", "low", "medium"]);
	});
});

describe("Algorithm G — snapshot drops thinkingLevel null", () => {
	test("snapshot with explicit null/empty in both meta and top-level clears stale state", () => {
		let state = stateWithOldThinking();

		state = reduceWebState(state, {
			type: "snapshot",
			session: { id: "sess-null" },
			thinkingLevel: null,
			thinkingLevels: [],
			meta: { thinkingLevel: null, thinkingLevels: [] },
			messages: [],
		});

		expect(state.thinkingLevel).toBeNull();
		expect(state.meta.thinkingLevel).toBeNull();
		expect(state.thinkingLevels).toEqual([]);
	});

	test("snapshot meta-only explicit null clears thinkingLevel", () => {
		let state = stateWithOldThinking();

		state = reduceWebState(state, {
			type: "snapshot",
			session: { id: "sess-meta-null" },
			meta: { thinkingLevel: null },
			messages: [],
		});

		expect(state.thinkingLevel).toBeNull();
		expect(state.meta.thinkingLevel).toBeNull();
	});

	test("snapshot top-level-only explicit null clears thinkingLevel", () => {
		let state = stateWithOldThinking();

		state = reduceWebState(state, {
			type: "snapshot",
			session: { id: "sess-top-null" },
			thinkingLevel: null,
			messages: [],
		});

		expect(state.thinkingLevel).toBeNull();
		expect(state.meta.thinkingLevel).toBeNull();
	});
});

describe("Algorithm G — metaFromSnapshot null contract", () => {
	test("explicit null and empty array return null/[] instead of previous", () => {
		const previous = {
			thinkingLevel: "high",
			thinkingLevels: ["off", "high"],
		};

		const fromTop = metaFromSnapshot(
			{ type: "snapshot", thinkingLevel: null, thinkingLevels: [] },
			previous,
		);
		expect(fromTop.thinkingLevel).toBeNull();
		expect(fromTop.thinkingLevels).toEqual([]);

		const fromMeta = metaFromSnapshot(
			{ type: "snapshot", meta: { thinkingLevel: null, thinkingLevels: [] }, thinkingLevel: null },
			previous,
		);
		expect(fromMeta.thinkingLevel).toBeNull();
		expect(fromMeta.thinkingLevels).toEqual([]);
	});
});

describe("Algorithm G — resolveThinkingOptions never resurrects stale level", () => {
	test("empty thinkingLevels returns empty options regardless of stale thinkingLevel", () => {
		expect(resolveThinkingOptions("high", [])).toEqual([]);
		expect(resolveThinkingOptions(null, [])).toEqual([]);
	});

	test("switching models cannot restore the previous model's effort", () => {
		expect(resolveThinkingOptions("max", ["off", "low", "medium", "high"])).toEqual(["off", "low", "medium", "high"]);
		expect(resolveThinkingOptions("high", ["off", "high"])).toEqual(["off", "high"]);
		for (const type of ["meta.update", "snapshot"]) {
			const state = reduceWebState(stateWithOldThinking(), {
				type, model: { provider: "fixture-provider", id: "new" },
			});
			expect(state.thinkingLevels).toEqual([]);
			expect(state.thinkingLevel).toBeNull();
		}
	});
});
