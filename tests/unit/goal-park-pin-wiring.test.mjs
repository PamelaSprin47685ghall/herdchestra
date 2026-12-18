// Goal park pin wiring: the real `before_provider_request` handler in
// src/host/wiring.mjs must silence omp's unexpected-stop detector only
// while Steward reports an armed background wake, and must restore the
// captured user value afterwards. Native (never-engaged) sessions must
// stay transparent. This file uses the real wireExtension handler with a
// fake host session/settings surface only; there is no omp binary judge
// in-process, so the observable contract is the settings override writes
// and their timing relative to the suppression predicate.

import { describe, expect, test } from "bun:test";
import { wireExtension } from "../../src/host/wiring.mjs";

const UNEXPECTED_STOP_ID = "features.unexpectedStopDetection";

class FakeSessionManager {
	constructor(id) {
		this.sessionId = id;
		this.cwd = "/tmp/herd-goal-park-pin-test";
		this.entries = [];
		this.seq = 0;
	}

	getSessionId() {
		return this.sessionId;
	}

	getCwd() {
		return this.cwd;
	}

	getBranch() {
		return this.entries.slice();
	}

	getHeader() {
		return { id: this.sessionId, cwd: this.cwd };
	}

	appendMessage(message) {
		this.seq += 1;
		const id = `e-${this.seq}`;
		this.entries.push({ type: "message", id, message });
		return id;
	}

	appendCustomEntry(customType, data) {
		this.seq += 1;
		const id = `c-${this.seq}`;
		this.entries.push({ type: "custom", id, customType, data });
		return id;
	}
}

function makeSettings(initialValue) {
	const settings = {
		writes: [],
		stored: initialValue,
		rawValue(setting) {
			return setting?.id === UNEXPECTED_STOP_ID ? settings.stored : undefined;
		},
		writeValue(setting, value, source) {
			settings.writes.push({ id: setting?.id, value, source });
			if (setting?.id === UNEXPECTED_STOP_ID) settings.stored = value;
		},
	};
	return settings;
}

function unexpectedWrites(settings) {
	return settings.writes
		.filter((write) => String(write.id).includes("unexpectedStopDetection"))
		.map((write) => write.value);
}

function createHarness(initialValue) {
	const hooks = new Map();
	const tools = new Map();
	const commands = new Map();
	const steered = [];
	const manager = new FakeSessionManager(
		`sess-${Math.random().toString(36).slice(2, 10)}`,
	);
	// Explicit `undefined` means "user never set the value"; only an omitted
	// argument gets the harness default of "smart".
	const settings = makeSettings(arguments.length > 0 ? initialValue : "smart");

	const session = {
		sessionManager: manager,
		cwd: manager.cwd,
		model: { api: "fake", provider: "fake", id: "fake-model" },
		settings,
		_wakeSources: undefined,
		getAgentId() {
			return "Main";
		},
		getEnabledToolNames() {
			return [];
		},
		getActiveToolNames() {
			return [];
		},
		async prompt() {},
		sendUserMessage(text, opts) {
			steered.push({ text, opts });
			return Promise.resolve();
		},
		abort() {},
	};
	Object.defineProperty(session, "wakeSources", {
		get() {
			return session._wakeSources;
		},
		configurable: true,
	});
	session.agent = {
		id: "Main",
		kind: "main",
		depth: 0,
		state: { messages: [], tools: [], systemPrompt: [], stopReason: "stop" },
		abort() {},
		addBeforeModelCallHook() {
			return () => {};
		},
		clearAllQueues() {},
	};

	const ctx = {
		session,
		sessionManager: manager,
		agent: session.agent,
		model: session.model,
		hasUI: true,
		settings,
		ui: { setWidget() {}, notify() {} },
	};
	session.extensionRunner = { createContext: () => ctx };

	const pi = {
		events: { emit() {} },
		pi: {},
		on(event, handler) {
			const list = hooks.get(event) ?? [];
			list.push(handler);
			hooks.set(event, list);
		},
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name, def) {
			commands.set(name, def);
		},
		sendUserMessage(text, opts) {
			return session.sendUserMessage(text, opts);
		},
	};

	const engine = wireExtension(pi, {});
	const fire = async (event, payload = {}) => {
		let last;
		for (const handler of hooks.get(event) ?? []) {
			const res = await handler(payload, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};
	const fireBeforeProvider = () =>
		fire("before_provider_request", { payload: { messages: [], tools: [] } });

	return { ctx, session, settings, engine, fireBeforeProvider, steered, tools, commands };
}

function engageOfficialGoal(station) {
	station.onOfficialGoalUpdated(
		{ id: "g-pin", status: "active" },
		{ enabled: true, goal: { id: "g-pin", status: "active" } },
	);
}

describe("before_provider_request pins unexpectedStopDetection only while wake is armed", () => {
	test("engaged + host wake source: writes none once, restores captured smart when wake clears", async () => {
		const harness = createHarness("smart");
		const station = harness.engine.station(harness.ctx);

		// Never engaged (native): the same hook must not write anything.
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual([]);

		engageOfficialGoal(station);
		expect(station.shouldSuppressGoalContinuation(harness.ctx)).toBe(false);
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual([]);

		// Background wake armed: the next provider request silences the detector.
		harness.session._wakeSources = { jobs: ["fake-background-job"] };
		expect(station.shouldSuppressGoalContinuation(harness.ctx)).toBe(true);
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual(["none"]);
		expect(harness.settings.stored).toBe("none");

		// Idempotent while still armed.
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual(["none"]);

		// Wake cleared (no running/ready/parked work): restore the captured value.
		harness.session._wakeSources = undefined;
		expect(station.shouldSuppressGoalContinuation(harness.ctx)).toBe(false);
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual(["none", "smart"]);
		expect(harness.settings.stored).toBe("smart");

		// Still idle: no further writes.
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual(["none", "smart"]);
	});

	test("unset raw value restores as mechanical after the armed window", async () => {
		const harness = createHarness(undefined);
		const station = harness.engine.station(harness.ctx);

		engageOfficialGoal(station);
		harness.session._wakeSources = { jobs: ["fake-background-job"] };
		expect(station.shouldSuppressGoalContinuation(harness.ctx)).toBe(true);
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual(["none"]);

		harness.session._wakeSources = undefined;
		await harness.fireBeforeProvider();
		expect(unexpectedWrites(harness.settings)).toEqual(["none", "mechanical"]);
		expect(harness.settings.stored).toBe("mechanical");
	});

	test("native session that never engages never writes the override", async () => {
		const harness = createHarness("smart");
		const station = harness.engine.station(harness.ctx);

		expect(station.stewardEngaged()).toBe(false);
		expect(station.shouldSuppressGoalContinuation(harness.ctx)).toBe(false);
		await harness.fireBeforeProvider();
		await harness.fireBeforeProvider();

		expect(unexpectedWrites(harness.settings)).toEqual([]);
		expect(harness.settings.stored).toBe("smart");
	});
});
