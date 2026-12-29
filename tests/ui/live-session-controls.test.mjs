import { describe, expect, test } from "bun:test";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createHostTickets } from "../../src/ui/tickets/host-tickets.mjs";
import { createSessionAdapter } from "../../src/ui/runtime/session-adapter.mjs";
import { availableEffortLevels } from "../../src/ui/runtime/effort-levels.mjs";
import { wireHooks } from "../../src/ui/hooks.mjs";
import { toServerFrame } from "../../src/ui/domain/protocol.mjs";
import { normalizeManagerInstance } from "../../web/src/lib/instance-capabilities";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { busySessions } from "../../web/src/lib/session-list";
import { resolveSidebarRowState } from "../../web/src/lib/shell-view";

describe("session activity", () => {
	test("the sidebar respects the manager while the current transcript is catching up", () => {
		expect([...busySessions(["a", "b"], ["b"], "a", true)]).toEqual(["b"]);
		expect([...busySessions(["a", "b"], ["a"], "a", false)]).toEqual(["a"]);
		expect([...busySessions([], [], "a", true)]).toEqual(["a"]);
	});

	test("late completion events cannot restart a finished reply", () => {
		let state = createInitialWebState();
		const bridge = createUiBridgeStation({ capabilities: { dispatch(event) {
			state = reduceWebState(state, toServerFrame(event));
		} } });
		bridge.onAgentEvent({ type: "agent_start" });
		bridge.onAgentEvent({ type: "message_end", message: { role: "assistant", content: "next", stopReason: "toolUse" } });
		expect(state.streaming).toBe(true);
		bridge.onAgentEvent({ type: "agent_end" });
		bridge.onAgentEvent({ type: "message_end", message: { role: "assistant", content: "done" } });
		bridge.onAgentEvent({ type: "tool_execution_end", toolName: "read", toolCallId: "late" });
		bridge.flushDeltas();
		expect(bridge.snapshot().meta.busy).toBe(false);
		expect(state.streaming).toBe(false);
		expect(state.meta.busy).toBe(false);
		bridge.onAgentEvent({ type: "agent_start" });
		expect(state.streaming).toBe(true);
	});

	test("only final visible replies mark a conversation unread, never hydration or partial work", () => {
		const frames = [];
		const station = createUiBridgeStation({ capabilities: { dispatch: event => frames.push(toServerFrame(event)) } });
		const reply = { role: "assistant", content: [{ type: "text", text: "完成" }] };
		station.onSessionHydrate({ id: "a" }, [{ id: "prior", type: "message", message: reply }]);
		const settle = (message, extra = {}) => {
			station.onAgentEvent({ type: "agent_start" });
			station.onAgentEvent({ type: "message_end", message });
			expect(frames.at(-1).replyCompleted).toBeUndefined();
			station.onAgentEvent({ type: "agent_end", ...extra });
			return frames.at(-1).replyCompleted;
		};
		for (const message of [
			{ role: "user", content: "问题" }, { ...reply, content: "  " },
			{ ...reply, stopReason: "error" }, { ...reply, stopReason: "aborted" },
			{ ...reply, stopReason: "toolUse" }, { ...reply, content: [{ type: "thinking", thinking: "..." }] },
		]) expect(settle(message)).toBeUndefined();
		expect(settle(reply, { willContinue: true })).toBeUndefined();
		expect(settle(reply, { awaitingAsyncWork: true })).toBeUndefined();
		expect(settle(reply, { messages: [{ ...reply, stopReason: "aborted" }] })).toBeUndefined();
		expect(settle(reply)).toBe(true);
		expect(settle(reply, { messages: [reply] })).toBe(true);
		expect(station.snapshot().replyCompleted).toBeUndefined();
		station.onAgentEvent({ type: "agent_end" });
		expect(frames.filter(frame => frame.replyCompleted)).toHaveLength(2);
	});

	test("selecting a connected session never starts a task and background completion is published", () => {
		const manager = createManagerStation({ send: (ws, frame) => ws.frames.push(frame) });
		const socket = id => ({ data: { id }, frames: [] });
		const bridge = createUiBridgeStation({ capabilities: { dispatch: event =>
			manager.agentFrame(manager.agentById("a"), { frame: toServerFrame(event) }),
		} });
		for (const id of ["a", "b"]) {
			manager.registerAgent(socket(id), { instanceId: id, session: { id }, snapshot: { type: "snapshot", session: { id }, streaming: false } });
		}
		bridge.onSessionHydrate({ id: "a" }, []);
		const web = socket("web");
		const client = manager.openBrowser(web);
		const activity = () => web.frames.filter(f => f.type === "manager.instances").at(-1).instances
			.map(item => normalizeManagerInstance(item).busy);
		expect(activity()).toEqual([false, false]);
		bridge.onAgentEvent({ type: "agent_start" });
		expect(activity()).toEqual([true, false]);
		manager.select(client, "b");
		expect(client.selected).toBe("b");
		bridge.onAgentEvent({ type: "message_end", message: { role: "assistant", content: "tool" } });
		expect(activity()).toEqual([true, false]);
		bridge.onAgentEvent({ type: "agent_end" });
		expect(activity()).toEqual([false, false]);
		expect(manager.list().length).toBe(2);
		manager.closeAll();
	});

	test("only real user sends and settled replies advance the live sort time", () => {
		let time = 1000;
		const manager = createManagerStation({ send() {}, now: () => time });
		manager.registerAgent({ data: {} }, { instanceId: "one", session: { id: "old", modified: new Date(500).toISOString() } });
		const agent = manager.agentById("one");
		const bridge = createUiBridgeStation({ capabilities: { dispatch: event =>
			manager.agentFrame(agent, { frame: toServerFrame(event) }),
		} });
		const modified = () => manager.list()[0].session.modified;
		const user = { role: "user", content: "hello", timestamp: 5 };
		expect(modified()).toBeUndefined();
		bridge.onSessionHydrate({ id: "old" }, [{ type: "message", id: "history", message: user }]);
		manager.agentFrame(agent, { frame: { type: "snapshot", ...bridge.snapshot() } });
		manager.agentFrame(agent, { frame: { type: "meta.update", title: "restored" } });
		bridge.onAgentEvent({ type: "agent_start" });
		bridge.onAgentEvent({ type: "message_end", message: { ...user, attribution: "agent" } });
		expect(modified()).toBeUndefined();
		bridge.onAgentEvent({ type: "message_end", message: user });
		expect(modified()).toBe(new Date(time).toISOString());
		time = 2000;
		manager.agentFrame(agent, { frame: { type: "meta.update", title: "renamed" } });
		manager.agentFrame(agent, { frame: { type: "snapshot", ...bridge.snapshot() } });
		expect(modified()).toBe(new Date(1000).toISOString());
		bridge.onAgentEvent({ type: "message_end", message: { role: "assistant", content: "answer" } });
		bridge.onAgentEvent({ type: "agent_end" });
		expect(modified()).toBe(new Date(time).toISOString());
		manager.closeAll();
	});

	test("switching snapshots never attributes the previous model to a different session", () => {
		const model = { provider: "proxy", id: "one" };
		const first = reduceWebState(createInitialWebState(), {
			type: "snapshot", session: { id: "a" }, models: [model], meta: { model },
		});
		const second = reduceWebState(first, { type: "snapshot", session: { id: "b" } });
		expect(second.meta.model).toBeNull();
		expect(second.model).toBeNull();
	});

	test("background session menus receive only display model fields and real activity times", () => {
		const manager = createManagerStation({ send() {}, now: () => 1000 });
		const model = { provider: "local", id: "one", name: "One", extra: "not for the sidebar" };
		manager.registerAgent({ data: {} }, {
			instanceId: "a", session: { id: "a" }, snapshot: { type: "snapshot", meta: { model } },
		});
		const agent = manager.agentById("a");
		const row = () => normalizeManagerInstance(manager.list()[0]).session;
		expect(row().model).toEqual({ provider: "local", id: "one", name: "One" });
		expect(row().modified).toBeUndefined();
		manager.agentFrame(agent, { frame: { type: "meta.update", model: { ...model, id: "two" }, busy: true } });
		expect(row().model.id).toBe("two");
		expect(row().modified).toBeUndefined();
		manager.agentFrame(agent, { frame: { type: "snapshot", userMessageCommitted: true } });
		expect(row().modified).toBe(new Date(1000).toISOString());
		manager.agentUpdate(agent, { session: { id: "b" } });
		expect(row().model).toBeUndefined();
		expect(row().modified).toBeUndefined();
		manager.closeAll();
	});

	test("idle, running and attention indicators are independent of selection", () => {
		const idle = { isActive: false, isBusy: false, isLive: true, connection: "connected" };
		expect(resolveSidebarRowState(idle)).toEqual({ tone: "yellow", statusTag: null });
		expect(resolveSidebarRowState({ ...idle, isActive: true })).toEqual({ tone: "yellow", statusTag: null });
		expect(resolveSidebarRowState({ ...idle, isBusy: true })).toEqual({ tone: "yellow", statusTag: "运行中" });
		expect(resolveSidebarRowState({ ...idle, isActive: true, activeHasPendingInteraction: true }).statusTag).toBe("待确认");
	});
});

const ember = { provider: "fixture-provider", id: "muse-code/ember", reasoning: true, thinking: { efforts: ["low", "high", "max"] } };
const carbon = { provider: "fixture-provider", id: "agy-native/gemini-4-carbon", reasoning: true, thinking: { efforts: ["low", "medium", "high"] } };
const allowed = ["off", "low", "medium", "high"];

describe("per-model effort options", () => {
	test("switch and /model both publish the actual selection and the new model's levels", async () => {
		let model = ember;
		let level = "max";
		const writes = [];
		const ctx = { models: { current: () => model, list: () => [ember, carbon] } };
		const pi = {
			setModel(next) { model = next; level = "high"; return true; },
			getThinkingLevel: () => level,
			setThinkingLevel(next) { writes.push(next); level = next; },
		};
		const tickets = createHostTickets({ ctx, pi });
		expect(createSessionAdapter({ ctx, pi }).thinkingLevels()).toContain("max");
		const result = await tickets.setModelTicket({ provider: carbon.provider, modelId: carbon.id });
		expect(result.reported).toMatchObject({ thinkingLevels: allowed, thinkingLevel: "high" });
		expect(await tickets.setThinkingTicket({ level: "max" })).toEqual({ ok: false, code: "invalid_level" });
		expect((await tickets.setThinkingTicket({ level: "medium" })).reported.thinkingLevel).toBe("medium");
		expect(writes).toEqual(["medium"]);
		const switched = await tickets.submitComposerTicket({ text: "/model fixture-provider/muse-code/ember" });
		expect(switched.reported.thinkingLevels).toContain("max");
	});

	test("TUI model events refresh choices even without session selector methods", async () => {
		const hooks = new Map();
		const pi = { on: (key, callback) => hooks.set(key, callback), getThinkingLevel: () => "high" };
		const station = createUiBridgeStation({});
		wireHooks({ pi, getStation: () => station });
		for (const model of [ember, carbon, { provider: "local", id: "none", reasoning: false }]) {
			await hooks.get("model_changed")({ model }, { models: { current: () => model } });
			expect(station.snapshot().thinkingLevels).toEqual(model.reasoning ? ["off", ...model.thinking.efforts] : []);
		}
	});

	test("respect host ceilings, special selectors, and non-reasoning models", () => {
		const ctx = { session: { getAvailableEffortSelectors: () => ["off", "auto", "low", "medium", "max"] } };
		expect(availableEffortLevels(ctx, {}, carbon)).toEqual(["off", "auto", "low", "medium"]);
		expect(availableEffortLevels(ctx, {}, { reasoning: false })).toEqual([]);
		expect(availableEffortLevels({ model: carbon }, {})).toEqual(allowed);
	});
});
