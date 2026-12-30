import { describe, expect, test } from "bun:test";
import { createClientCommandHandler } from "../../src/ui/runtime/client-command.mjs";
import { availableModels, observeModels } from "../../src/ui/runtime/model-catalog.mjs";
import { createSessionAdapter } from "../../src/ui/runtime/session-adapter.mjs";
import { hydrateStation } from "../../src/ui/runtime/session-launch.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createHostTickets } from "../../src/ui/tickets/host-tickets.mjs";
import { createInitialWebState, reduceWebState, selectModelKey } from "../../web/src/protocol/store";
import { changeModelSelection, parseVisibility, selectedModelKeys, visibleModels } from "../../web/src/lib/model-visibility";
import { modelCompletion } from "../../web/src/lib/model-completion";

const ember = { provider: "p", id: "ember", name: "Ember" };
const a = { provider: "r", id: "group/model", name: "Deep Reasoner", headers: { private: "internal" } };
const b = { provider: "r", id: "r/model", name: "Deep Reasoner" };
const all = [ember, a, b];
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

describe("OMP model discovery and selection", () => {
	test("visibility follows exact providers and nested IDs without truncating the settings catalog", () => {
		const catalog = [...all, { ...a, provider: "other" }];
		const keys = ["r/group/model", "later/model"];
		expect(visibleModels(catalog, null)).toBe(catalog);
		expect(parseVisibility({ revision: 0, keys: [] })).toBeUndefined();
		const visibility = parseVisibility({ revision: 4, keys });
		const choices = visibleModels(catalog, visibility.keys);
		expect(choices).toEqual([a]);
		expect(modelCompletion("/model ", choices, true).items.map(item => item.value)).toEqual(["r/group/model"]);
		expect(modelCompletion("/model ", visibleModels([b], keys), true).open).toBe(false);
		expect(visibleModels([...catalog, { provider: "later", id: "model" }], keys)).toHaveLength(2);
		expect(catalog).toHaveLength(4);
	});

	test("show-all checks the current catalog and tracks later discoveries until customized", () => {
		const keys = all.map(selectModelKey);
		const selected = selectedModelKeys(null, keys);
		expect([...selected]).toEqual(keys);
		expect(changeModelSelection(selected, keys, "invert")).toEqual([]);
		expect(changeModelSelection(new Set(), keys, "invert")).toEqual(keys);
		const expanded = [...keys, "new/id"];
		expect([...selectedModelKeys(null, expanded)]).toEqual(expanded);
		expect([...selectedModelKeys([], expanded)]).toEqual([]);
		expect([...selected]).toEqual(keys);
	});

	test("provider changes and inversion preserve selections outside the scope", () => {
		const keys = all.map(selectModelKey);
		const provider = keys.slice(1);
		const selected = selectedModelKeys(["other/absent", keys[0], keys[1]], keys);
		expect(changeModelSelection(selected, provider, "select")).toEqual(["other/absent", ...keys]);
		expect(changeModelSelection(selected, provider, "clear")).toEqual(["other/absent", keys[0]]);
		expect(changeModelSelection(selected, keys, "invert")).toEqual(["other/absent", keys[2]]);
		expect(visibleModels(all, changeModelSelection(selected, provider, "clear"))).toEqual([ember]);
	});

	test("startup is immediate and asynchronous discovery updates the station, snapshot and browser", async () => {
		const initial = Promise.withResolvers();
		let entries = [ember];
		const ctx = {
			models: { current: () => ember, list: () => [ember] },
			modelRegistry: {
				getAvailable: () => entries,
				awaitInitialBackgroundRefresh: () => initial.promise,
			},
		};
		let web = createInitialWebState();
		const station = createUiBridgeStation({ capabilities: { dispatch(frame) { web = reduceWebState(web, frame); } } });
		const adapter = createSessionAdapter({ ctx });
		await hydrateStation(station, { ...adapter, listProjectSessions: () => [] }, ctx);
		const observer = observeModels(ctx, station, () => {});
		expect(web.models.map(selectModelKey)).toEqual(["p/ember"]);
		entries = [...all, a, { provider: "r", id: "image", kind: "image" }];
		initial.resolve();
		await tick();
		expect(web.models.map(selectModelKey)).toEqual(all.map(selectModelKey));
		expect(station.snapshot().models).toEqual(web.models);
		expect(JSON.stringify(web.models)).not.toContain("internal");
		expect(station.snapshot().meta.canRefreshModels).toBe(true);
		observer.dispose();
	});

	test("picker requests share a refresh, update a changed catalog and stop publishing on shutdown", async () => {
		const deferred = Promise.withResolvers();
		let entries = all;
		let calls = 0;
		const updates = [];
		const ctx = { modelRegistry: {
			getAvailable: () => entries,
			refreshIfStale() { calls++; return deferred.promise; },
		} };
		const observer = observeModels(ctx, { onModelsUpdate: list => updates.push(list) }, () => {});
		const replies = [];
		const handle = createClientCommandHandler({
			refreshModels: observer.refresh,
			getServer: () => ({ sendToClient: (clientId, result) => replies.push([clientId, result.requestId, result.ok]) }),
		});
		for (const requestId of ["one", "two"]) await handle({ type: "session.refresh_models", payload: { requestId } }, "client");
		expect(replies).toEqual([["client", "one", true], ["client", "two", true]]);
		expect(calls).toBe(1);
		entries = [b];
		deferred.resolve(true);
		await tick();
		expect(updates).toEqual([all, [b]]);
		observer.refresh();
		observer.dispose();
		entries = [a];
		await tick();
		expect(updates.at(-1)).toEqual([b]);
	});

	test("exact IDs survive a switch under one provider and catalog shrinkage", () => {
		let state = reduceWebState(createInitialWebState(), { type: "snapshot", models: all, meta: { model: a, canRefreshModels: true } });
		state = reduceWebState(state, { type: "meta.update", model: b });
		expect(selectModelKey(state.model)).toBe("r/r/model");
		expect(state.models.map(selectModelKey)).toEqual(all.map(selectModelKey));
		state = reduceWebState(state, { type: "meta.update", models: [b] });
		expect(state.models.map(selectModelKey)).toEqual(["r/r/model"]);
	});

	test("legacy current-only snapshots cannot truncate a previously loaded list", () => {
		let state = reduceWebState(createInitialWebState(), { type: "snapshot", models: all });
		state = reduceWebState(state, { type: "snapshot", models: [ember], meta: { model: ember } });
		expect(state.models.map(selectModelKey)).toEqual(all.map(selectModelKey));
	});

	test("facade-only hosts work and fuzzy fallback cannot pick an unrelated model", async () => {
		const ctx = { models: { list: () => all, current: () => b, resolve: () => a } };
		expect(availableModels(ctx)).toEqual(all);
		expect(createSessionAdapter({ ctx }).currentModel()).toEqual({ provider: "r", id: "r/model" });
		const tickets = createHostTickets({ ctx, pi: { setModel: () => { throw Error("unexpected switch"); } } });
		expect(await tickets.setModelTicket({ provider: "r", modelId: "other" })).toEqual({ ok: false, code: "unknown_model" });
	});

	test("both selectors send the original host object and preserve an unrelated draft", async () => {
		const calls = [];
		let draft = "/model r/group/model";
		const tickets = createHostTickets({
			ctx: { model: ember, modelRegistry: { getAvailable: () => all } },
			pi: { setModel: async model => { calls.push(model); return true; } },
			getEditor: () => ({ getText: () => draft, setText: text => { draft = text; } }),
		});
		const result = await tickets.submitComposerTicket({ text: draft, mode: "default" });
		expect(result.reported.model).toEqual({ provider: "r", id: "group/model" });
		expect(draft).toBe("");
		draft = "keep me";
		expect((await tickets.submitComposerTicket({ text: "/model r/r/model" })).ok).toBe(true);
		expect((await tickets.setModelTicket({ provider: a.provider, modelId: a.id })).ok).toBe(true);
		expect(calls).toEqual([a, b, a]);
		expect(calls[0]).toBe(a);
		expect(draft).toBe("keep me");
	});
});

describe("web model arguments", () => {
	test("all chat models are available without a native popup or 400 item cap", () => {
		const entries = Array.from({ length: 512 }, (_, n) => ({ provider: "local", id: "m" + n }));
		expect(modelCompletion("/model ", entries).items.map(i => i.value)).toEqual(entries.map(selectModelKey));
		expect(modelCompletion("/model  DEEP", all).items.map(i => i.value)).toEqual(["r/group/model", "r/r/model"]);
		expect(modelCompletion("/models group/", all).items[0].value).toBe("r/group/model");
		expect(modelCompletion("/model p/", all).items[0].value).toBe("p/ember");
		expect(modelCompletion("/model r/r/model", all).open).toBe(false);
		expect(modelCompletion("/model none", all).open).toBe(false);
	});

	test("other commands, role aliases, suffixes and multi-line drafts stay native", () => {
		for (const text of ["/model", "/model @task", "/model r/group/model:high", "/effort ", "/model a\nb", "/model a b", "hello"]) {
			expect(modelCompletion(text, all)).toBeNull();
		}
		expect(modelCompletion("/model ", [])).toBeNull();
	});
});
