import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	claimWake,
	createFlightState,
	decideStop,
} from "../../src/core/domain/flight.mjs";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import { createEngine } from "../../src/core/engine.mjs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import * as goalAdapter from "../../src/host/goal-adapter.mjs";
import { activate } from "../../src/host/main.mjs";
import * as subSession from "../../src/host/sub-session.mjs";
import { WAIT_NOOP_TEXT, prepareToolWrappers } from "../../src/host/tool-gateway.mjs";

const tempDirs = [];

function makeTempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdchestra-goal-bg-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function createDeferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	promise.catch(() => {});
	return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 8) {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

function pushWorkerProse(subSessionObj, text) {
	const state = subSessionObj?.agent?.state;
	if (!state) return;
	if (!Array.isArray(state.messages)) state.messages = [];
	state.messages.push({
		role: "assistant",
		content: [{ type: "text", text: String(text) }],
		stopReason: "stop",
	});
}

async function waitUntil(predicate, timeoutMs = 400) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return predicate();
}

/**
 * Faithful mirror of omp's `GoalRuntime` (uses real ES `#private` fields so any
 * wrapper that drops `this` binding crashes immediately with TypeError).
 */
class PrivateGoalRuntime {
	#state = null;
	#calls = 0;

	constructor(initialState = null) {
		this.#state = initialState;
	}

	get buildCalls() {
		return this.#calls;
	}

	getState() {
		return this.#state;
	}

	setState(next) {
		this.#state = next;
	}

	async createGoal({ objective }) {
		this.#state = { enabled: true, mode: "active", goal: { id: "g-1", objective, status: "active" } };
		return this.#state;
	}

	async completeGoalFromTool() {
		this.#state = {
			enabled: false,
			mode: "exiting",
			goal: { ...(this.#state?.goal ?? { id: "g-1", objective: "goal" }), status: "complete" },
		};
		return { goal: this.#state.goal };
	}

	async pauseGoal() {
		if (this.#state?.goal) {
			this.#state = { ...this.#state, enabled: false, goal: { ...this.#state.goal, status: "paused" } };
		}
		return this.#state;
	}

	async resumeGoal() {
		if (this.#state?.goal) {
			this.#state = { ...this.#state, enabled: true, goal: { ...this.#state.goal, status: "active" } };
		}
		return this.#state;
	}

	async dropGoal() {
		this.#state = null;
	}

	buildContinuationPrompt() {
		this.#calls += 1;
		const current = this.#state;
		return current?.enabled && current.goal?.status === "active"
			? `Continue active goal: ${current.goal.objective}`
			: undefined;
	}
}

/**
 * Faithful mirror of omp's `AsyncJobManager` delivery suppression, foreground
 * filtering, ID deduplication, cancellation, and `ownerWake()` visibility.
 */
class FakeAsyncJobManager {
	constructor({ throwOnRegister = null, idSuffix = "" } = {}) {
		this.throwOnRegister = throwOnRegister;
		this.idSuffix = idSuffix;
		this.jobs = new Map();
		this.records = [];
		this.suppressed = new Set();
		this.timeline = [];
		this.duplicateNativeDeliveries = [];
	}

	register(type, label, run, opts = {}) {
		if (this.throwOnRegister) throw this.throwOnRegister;
		const baseId = (opts?.id ?? label).trim();
		let effectiveId = this.idSuffix ? `${baseId}${this.idSuffix}` : baseId;
		let seq = 2;
		while (this.jobs.has(effectiveId)) {
			effectiveId = `${baseId}-${seq}`;
			seq += 1;
		}
		if (opts?.foreground === true) {
			this.suppressed.add(effectiveId);
		}
		const abortController = new AbortController();
		const rec = {
			id: effectiveId,
			type,
			label,
			opts: { ...opts },
			ownerId: opts?.ownerId,
			agentId: opts?.agentId,
			foreground: opts?.foreground === true,
			status: "running",
			abortController,
			promise: null,
		};
		this.jobs.set(effectiveId, rec);
		this.records.push(rec);
		this.timeline.push(`register:${effectiveId}:fg=${rec.foreground}`);

		// Mirror omp's real AsyncJobManager.register: invoke `run(...)` synchronously
		// up to its first `await` so abort listeners bind before register() returns.
		rec.promise = (async () => {
			try {
				await run({
					jobId: effectiveId,
					signal: abortController.signal,
					reportProgress: async () => {},
					markRunning: () => {},
				});
				this.timeline.push(`resolve:${effectiveId}`);
				if (rec.status !== "cancelled") {
					rec.status = "completed";
					if (!this.suppressed.has(effectiveId)) {
						this.duplicateNativeDeliveries.push(effectiveId);
					}
				}
			} catch {
				this.timeline.push(`reject:${effectiveId}`);
				if (rec.status !== "cancelled") {
					rec.status = "failed";
					if (!this.suppressed.has(effectiveId)) {
						this.duplicateNativeDeliveries.push(effectiveId);
					}
				}
			}
		})();
		return effectiveId;
	}

	acknowledgeDeliveries(ids) {
		for (const id of ids ?? []) {
			this.suppressed.add(id);
			this.timeline.push(`ack:${id}`);
		}
		return Array.isArray(ids) ? ids.length : 0;
	}

	cancel(id, opts = null) {
		const rec = this.jobs.get(id);
		if (!rec || rec.status !== "running") return false;
		if (opts?.ownerId !== undefined && rec.ownerId !== opts.ownerId) return false;
		rec.status = "cancelled";
		this.timeline.push(`cancel:${id}`);
		rec.abortController.abort(new Error("Cancelled from /jobs"));
		return true;
	}

	getRunningJobs(filter = null) {
		return [...this.jobs.values()].filter(
			(rec) =>
				!rec.foreground &&
				rec.status === "running" &&
				(!filter?.ownerId || rec.ownerId === filter.ownerId),
		);
	}

	getWakeableJobs(ownerId = undefined) {
		return this.getRunningJobs(ownerId ? { ownerId } : null).filter(
			(rec) => !this.suppressed.has(rec.id),
		);
	}
}

function makeFakeCoreHost(toolNames = ["read", "write", "bash", "goal"]) {
	return {
		tools: {
			listSpecs: () =>
				toolNames.map((name) => ({
					name,
					description: `${name} tool`,
					parameters: { type: "object" },
				})),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
		},
		prefix: {
			capture: (_ctx, live, parkedIds) =>
				createMemoryPointer({ messages: live ?? [], excludeToolCallIds: [...(parkedIds ?? [])] }),
			materialize: (pointer) => (pointer?.kind === "memory" ? pointer.messages : []),
		},
		report: { record: () => {} },
	};
}

class FakeSessionManager {
	constructor(cwd, sessionFile = null) {
		this.cwd = cwd;
		this.sessionFile = sessionFile;
		this.sessionId = `sess-${Math.random().toString(36).slice(2, 8)}`;
		this.entries = [];
		this.leafId = null;
		this.seq = 0;
		if (sessionFile) {
			fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
			fs.writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: this.sessionId, cwd })}\n`,
				"utf8",
			);
		}
	}

	static async open(file, _a, _b, opts = {}) {
		return new FakeSessionManager(opts.initialCwd ?? process.cwd(), file);
	}

	static inMemory(cwd) {
		return new FakeSessionManager(cwd, null);
	}

	getCwd() {
		return this.cwd;
	}
	getSessionFile() {
		return this.sessionFile;
	}
	getSessionId() {
		return this.sessionId;
	}
	getSessionName() {
		return "goal-bg-test";
	}
	getLeafId() {
		return this.leafId;
	}
	getHeader() {
		return { id: this.sessionId, cwd: this.cwd };
	}
	getBranch() {
		return this.entries.slice();
	}
	flushSync() {}
	appendMessage(message) {
		this.seq += 1;
		const id = `e-${this.seq}`;
		const entry = { type: "message", id, parentId: this.leafId, message };
		this.entries.push(entry);
		this.leafId = id;
		return id;
	}
	appendCustomEntry(customType, data) {
		this.seq += 1;
		const id = `c-${this.seq}`;
		const entry = { type: "custom", id, parentId: this.leafId, customType, data };
		this.entries.push(entry);
		this.leafId = id;
		return id;
	}
	close() {}
}

function createHostHarness({
	cwd,
	asyncJobManager = new FakeAsyncJobManager(),
	onCreateSubSession = null,
	onWorkerPrompt = null,
	onSendUserMessage = null,
} = {}) {
	const hooks = new Map();
	const tools = new Map();
	const steered = [];
	const spawnedSubSessions = [];
	const waitStats = { rawCalls: 0 };

	class HarnessAgentSession {
		constructor({ agentId = "Main", sessionManager, toolList, isSub = false }) {
			this.sessionManager = sessionManager;
			this.sessionId = sessionManager.getSessionId();
			this.cwd = cwd;
			this.model = {
				api: "openai-completions",
				provider: "fake",
				id: "fake-model",
				baseUrl: "http://127.0.0.1",
			};
			this.modelRegistry = { authStorage: {} };
			this.settings = { setOverride: () => {}, get: () => ["interactive"] };
			this.costGate = {};
			this.systemPrompt = ["System base"];
			this.preparedExtensions = [{ id: "herdchestra" }];
			this.disposed = false;
			this.sessionAborts = [];
			this.beforeModelCallHooks = [];
			this.subscribers = new Set();
			this.asyncJobManager = asyncJobManager;
			this._extraWakeSources = undefined;
			this.agent = {
				id: agentId,
				kind: isSub ? "sub" : "main",
				depth: isSub ? 1 : 0,
				state: {
					messages: [],
					tools: toolList,
					systemPrompt: this.systemPrompt,
					stopReason: "stop",
				},
				isAborting: false,
				abortReasons: [],
				queueClears: 0,
				addBeforeModelCallHook: (fn) => {
					this.beforeModelCallHooks.push(fn);
					return () => {
						const idx = this.beforeModelCallHooks.indexOf(fn);
						if (idx >= 0) this.beforeModelCallHooks.splice(idx, 1);
					};
				},
				abort: (reason) => {
					this.agent.abortReasons.push(reason);
					this.agent.isAborting = true;
				},
				clearAllQueues: () => {
					this.agent.queueClears += 1;
				},
			};
			this.goalRuntime = new PrivateGoalRuntime();
			this.extensionRunner = {
				createContext: () => ({
					session: this,
					sessionManager: this.sessionManager,
					agent: { id: agentId, kind: isSub ? "sub" : "main", depth: isSub ? 1 : 0 },
					model: this.model,
					hasUI: !isSub,
					ui: {
						setWidget: () => {},
						notify: () => {},
					},
				}),
			};
		}

		get wakeSources() {
			if (this._extraWakeSources !== undefined) return this._extraWakeSources;
			const jobs = this.asyncJobManager?.getWakeableJobs?.(this.getAgentId()) ?? [];
			return jobs.length > 0 ? { jobs: jobs.map((j) => j.id), agents: [], queued: false } : undefined;
		}

		getAgentId() {
			return this.agent.id;
		}
		getEnabledToolNames() {
			return this.agent.state.tools.map((t) => t.name);
		}
		getActiveToolNames() {
			return this.getEnabledToolNames();
		}
		getMountedToolCommandNames() {
			return [];
		}
		subscribe(fn) {
			this.subscribers.add(fn);
			return () => this.subscribers.delete(fn);
		}
		async prompt(text) {
			if (this.agent.kind === "sub" && typeof onWorkerPrompt === "function") {
				await onWorkerPrompt(this, text);
			}
		}
		sendUserMessage(text, opts) {
			steered.push({ text, opts });
			if (typeof onSendUserMessage === "function") {
				return onSendUserMessage(text, opts);
			}
			return Promise.resolve();
		}
		abort(options) {
			this.sessionAborts.push(options);
			this.agent.isAborting = true;
		}
		async dispose() {
			this.disposed = true;
		}
	}

	const makeBaseTools = () => [
		{
			name: "read",
			description: "Read file",
			parameters: { type: "object" },
			execute: async (_id, args) => ({ content: [{ type: "text", text: `read:${args?.path}` }] }),
		},
		{
			name: "write",
			description: "Write file",
			parameters: { type: "object" },
			execute: async (_id, args) => ({ content: [{ type: "text", text: `wrote:${args?.path}` }] }),
		},
		{
			name: "goal",
			description: "Native goal tool",
			parameters: { type: "object" },
			execute: async (_id, args) => ({ content: [{ type: "text", text: `native-goal:${args?.op}` }] }),
		},
		{
			name: "wait",
			description: "Native blocking wait",
			parameters: { type: "object" },
			execute: async (callId) => {
				waitStats.rawCalls += 1;
				return { content: [{ type: "text", text: `native-wait:${callId}` }], details: { native: true } };
			},
		},
	];

	const rootManager = new FakeSessionManager(cwd, null);
	const rootTools = makeBaseTools();
	const rootSession = new HarnessAgentSession({
		agentId: "Main",
		sessionManager: rootManager,
		toolList: rootTools,
		isSub: false,
	});

	const pi = {
		events: { emit: () => {} },
		pi: {
			AgentSession: HarnessAgentSession,
			SessionManager: FakeSessionManager,
			TASK_SUBAGENT_LIFECYCLE_CHANNEL: "task:subagent:lifecycle",
			TASK_SUBAGENT_PROGRESS_CHANNEL: "task:subagent:progress",
			createAgentSession: async (config) => {
				if (typeof onCreateSubSession === "function") {
					const custom = await onCreateSubSession(config);
					if (custom !== undefined) return custom;
				}
				const childTools = [...makeBaseTools(), ...tools.values()];
				const sub = new HarnessAgentSession({
					agentId: config.agentId,
					sessionManager: config.sessionManager,
					toolList: childTools,
					isSub: true,
				});
				spawnedSubSessions.push({ session: sub, config });
				return { session: sub, setToolUIContext: () => {} };
			},
		},
		on: (event, handler) => {
			if (!hooks.has(event)) hooks.set(event, []);
			hooks.get(event).push(handler);
		},
		registerTool: (tool) => {
			tools.set(tool.name, tool);
			rootTools.push(tool);
		},
		registerCommand: () => {},
		sendUserMessage: (text, opts) => rootSession.sendUserMessage(text, opts),
	};

	const fire = async (eventName, eventPayload, ctx) => {
		let last;
		for (const handler of hooks.get(eventName) ?? []) {
			const res = await handler(eventPayload, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};

	const engine = activate(pi);
	const rootCtx = rootSession.extensionRunner.createContext();

	// Run the registered before-model-call hooks then the context hook, the
	// way omp prepares a request. Used to capture fork prefixes / receipts.
	const runModelCall = async (session, ctx, extraPending = []) => {
		const modelCtx = { messages: [...session.agent.state.messages, ...extraPending] };
		for (const hook of session.beforeModelCallHooks) await hook(undefined, modelCtx);
		const transformed = await fire("context", { messages: modelCtx.messages }, ctx);
		return transformed?.messages ?? modelCtx.messages;
	};

	// Wrap the direct tool roster for a session (session_start normally does
	// this through the gateway; workers need it before first direct calls).
	const prepareFor = (session, ctx) => prepareToolWrappers(() => engine, ctx);

	return {
		pi,
		engine,
		rootSession,
		rootCtx,
		tools,
		fire,
		runModelCall,
		prepareFor,
		steered,
		asyncJobManager,
		spawnedSubSessions,
		waitStats,
	};
}

describe("R1 — flight.decideStop precedence with hostAwaitingAsyncWork", () => {
	test("table-driven truth table pins exact precedence: ready > running > completeGoal > hostAwaitingAsyncWork > goalActive > stop", () => {
		const dispatch = createFlightState();

		const cases = [
			{
				name: "dispatch + ready + hostAwaiting",
				state: dispatch,
				input: { readyCount: 1, runningCount: 1, hostAwaitingAsyncWork: true, goalActive: true },
				expectedAction: "drain",
				expectedPhase: "dispatch",
			},
			{
				name: "dispatch + running + hostAwaiting + completeGoal",
				state: dispatch,
				input: { readyCount: 0, runningCount: 1, completeGoal: true, hostAwaitingAsyncWork: true, goalActive: true },
				expectedAction: "park",
				expectedPhase: "parked",
			},
			{
				name: "dispatch + completeGoal + hostAwaiting",
				state: dispatch,
				input: { readyCount: 0, runningCount: 0, completeGoal: true, hostAwaitingAsyncWork: true, goalActive: true },
				expectedAction: "complete-goal",
				expectedPhase: "dispatch",
			},
			{
				name: "dispatch + hostAwaiting + goalActive -> await-host",
				state: dispatch,
				input: { readyCount: 0, runningCount: 0, completeGoal: false, hostAwaitingAsyncWork: true, goalActive: true },
				expectedAction: "await-host",
				expectedPhase: "dispatch",
			},
			{
				name: "dispatch + hostAwaiting + goalActive=false -> await-host",
				state: dispatch,
				input: { readyCount: 0, runningCount: 0, completeGoal: false, hostAwaitingAsyncWork: true, goalActive: false },
				expectedAction: "await-host",
				expectedPhase: "dispatch",
			},
			{
				name: "dispatch + hostAwaiting='yes' (non-boolean) + goalActive -> nudge",
				state: dispatch,
				input: { readyCount: 0, runningCount: 0, hostAwaitingAsyncWork: "yes", goalActive: true },
				expectedAction: "nudge",
				expectedPhase: "dispatch",
			},
			{
				name: "dispatch + hostAwaiting=false + goalActive -> nudge",
				state: dispatch,
				input: { readyCount: 0, runningCount: 0, hostAwaitingAsyncWork: false, goalActive: true },
				expectedAction: "nudge",
				expectedPhase: "dispatch",
			},
			{
				name: "dispatch + hostAwaiting=false + goalActive=false -> stop",
				state: dispatch,
				input: { readyCount: 0, runningCount: 0, hostAwaitingAsyncWork: false, goalActive: false },
				expectedAction: "stop",
				expectedPhase: "dispatch",
			},
		];

		for (const row of cases) {
			const res = decideStop(row.state, row.input);
			expect(res.action, row.name).toBe(row.expectedAction);
			expect(res.state.phase, row.name).toBe(row.expectedPhase);
			if (row.expectedAction === "await-host") {
				expect(res.state, `${row.name} must not mutate state`).toBe(row.state);
			}
		}
	});
});

describe("R2, R3, R4 — StewardStation suppression state, wakeInFlight, await-host, and awaitingAsyncWork parking", () => {
	test("shouldSuppressGoalContinuation covers native, engaged idle, running, ready, parked, wakePending, wakeInFlight (including underflow guard & abort/switch reset)", () => {
		const station = new StewardStation({ host: makeFakeCoreHost() });

		// Native mode (and model self-goal) NEVER suppresses.
		expect(station.shouldSuppressGoalContinuation()).toBe(false);
		const marker = station.beginNativeModelGoal();
		station.onOfficialGoalUpdated({ id: "g-self", status: "active" }, { enabled: true });
		station.endNativeModelGoalAttempt(marker, true);
		expect(station.stewardEngaged()).toBe(false);
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		// Engage via explicit user goal with zero background work -> MUST NOT suppress.
		station.noteUserGoalInput("/goal set keep working");
		expect(station.stewardEngaged()).toBe(true);
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		// Engaged outer Steward with zero background work -> break applies relax and MUST NOT suppress.
		expect(station.commitBreak({ data: null, error: null, key: null, relax: "1. read, compact 1 kept" }).ok).toBe(true);
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		// Underflow guard: extra endWakeDelivery() calls must clamp at 0 so the next beginWakeDelivery() yields > 0.
		station.endWakeDelivery();
		station.endWakeDelivery();
		expect(station.shouldSuppressGoalContinuation()).toBe(false);
		station.beginWakeDelivery();
		expect(station.shouldSuppressGoalContinuation()).toBe(true);
		station.beginWakeDelivery();
		station.endWakeDelivery();
		expect(station.shouldSuppressGoalContinuation()).toBe(true);
		station.endWakeDelivery();
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		// Running async scope suppresses immediately.
		const a1 = station.beginTask({ context: "shared", async: [{ agent: "qa", name: "one", task: "check 1", solutionSpace: "" }] }, {});
		expect(station.shouldSuppressGoalContinuation()).toBe(true);

		// Parked phase suppresses.
		station.onSessionStop({}, { officialGoalActive: true });
		expect(station.flight.phase).toBe("parked");
		expect(station.shouldSuppressGoalContinuation()).toBe(true);

		// Ready + wakePending suppresses even after runningCount hits 0.
		station.settleQaResult(a1.scopeId, { report: "ok", failed: false });
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 1 });
		expect(station.flight.wakePending).toBe(true);
		expect(station.shouldSuppressGoalContinuation()).toBe(true);

		// While wake delivery is in flight after drainReadyReports() resets flight to dispatch & empties readyQueue:
		station.beginWakeDelivery();
		expect(station.drainReadyReports()).toContain("ok");
		expect(station.flight.phase).toBe("dispatch");
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });
		expect(station.shouldSuppressGoalContinuation()).toBe(true);
		station.endWakeDelivery();
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		// onUserAbort resets wakeInFlight cleanly.
		station.beginWakeDelivery();
		expect(station.shouldSuppressGoalContinuation()).toBe(true);
		station.onUserAbort({}, { reason: "Interrupted by user" });
		station.noteUserGoalInput("/goal set after abort");
		station.onOfficialGoalUpdated({ id: "g-2", status: "active" }, { enabled: true });
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		// onSessionSwitch resets wakeInFlight cleanly.
		station.beginWakeDelivery();
		expect(station.shouldSuppressGoalContinuation()).toBe(true);
		station.onSessionSwitch({ reason: "switch" }, {});
		station.noteUserGoalInput("/goal set after switch");
		station.onOfficialGoalUpdated({ id: "g-3", status: "active" }, { enabled: true });
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		// Standalone parked / wakePending flight state also suppresses.
		station.flight = claimWake({ phase: "parked", wakePending: false }, true).state;
		expect(station.shouldSuppressGoalContinuation()).toBe(true);
	});

	test("onSessionStop returns undefined and preserves optedIn on hostAwaitingAsyncWork, while still nudging when host is idle", () => {
		const station = new StewardStation({ host: makeFakeCoreHost() });
		const started = station.beginTask({ context: "shared", async: [{ agent: "scout", name: "recon", task: "recon", solutionSpace: "" }] }, {});
		station.settleQaResult(started.scopeId, { report: "", failed: false });
		station.drainReadyReports();
		expect(station.stewardEngaged()).toBe(true);
		expect(station.optedIn).toBe(true);

		// Host has native background job (e.g. bash &) + active Goal -> no nudge AND stays engaged!
		expect(
			station.onSessionStop({}, { officialGoalActive: true, hostAwaitingAsyncWork: true }),
		).toBeUndefined();
		expect(station.stewardEngaged()).toBe(true);
		expect(station.optedIn).toBe(true);

		// Even with goalActive=false, hostAwaitingAsyncWork=true must NOT disengage Steward prematurely.
		expect(
			station.onSessionStop({}, { officialGoalActive: false, hostAwaitingAsyncWork: true }),
		).toBeUndefined();
		expect(station.optedIn).toBe(true);

		// Once host background finishes and Goal is still active -> MUST nudge normally!
		const nudged = station.onSessionStop({}, { officialGoalActive: true, hostAwaitingAsyncWork: false });
		expect(nudged?.continue).toBe(true);
		expect(nudged?.additionalContext).toContain("No subscope can wake you");

		// Once host background finishes and Goal is inactive -> stops and clears optedIn.
		expect(
			station.onSessionStop({}, { officialGoalActive: false, hostAwaitingAsyncWork: false }),
		).toBeUndefined();
		expect(station.optedIn).toBe(false);
	});

	test("onAgentEnd(awaitingAsyncWork: true) in outer dispatch/parked/native phases: re-parks running, wakes ready, and NEVER resets an already-claimed wakePending", () => {
		// Outer dispatch phase with runningCount>0 & awaitingAsyncWork=true MUST re-park.
		const dispatchWakes = [];
		const dispatchStation = new StewardStation({
			host: makeFakeCoreHost(),
			onWakeSteward: (payload) => dispatchWakes.push(payload),
		});
		const started = dispatchStation.beginTask({ context: "shared", async: [{ agent: "qa", task: "bg qa", solutionSpace: "" }] }, {});
		dispatchStation.onAgentEnd(
			{},
			{
				awaitingAsyncWork: true,
				messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "parking" }] }],
			},
		);
		expect(dispatchWakes).toHaveLength(0);
		expect(dispatchStation.flight.phase).toBe("parked");

		// Outer dispatch phase with readyCount>0 & runningCount=0 & awaitingAsyncWork=true (e.g. host-native bash & still alive)
		// MUST park + claimWake + fire onWakeSteward immediately so ready report is never starved.
		const readyWakes = [];
		const readyStation = new StewardStation({
			host: makeFakeCoreHost(),
			onWakeSteward: (payload) => readyWakes.push(payload),
		});
		const qa = readyStation.beginTask({ context: "shared", async: [{ agent: "qa", task: "fast qa", solutionSpace: "" }] }, {});
		readyStation.settleQaResult(qa.scopeId, { report: "READY_NOW", failed: false });
		expect(readyStation.flight.phase).toBe("dispatch");
		expect(readyWakes).toHaveLength(0);
		readyStation.onAgentEnd({ id: "ctx-ready" }, { awaitingAsyncWork: true, messages: [] });
		expect(readyStation.flight.phase).toBe("parked");
		expect(readyStation.flight.wakePending).toBe(true);
		expect(readyWakes).toHaveLength(1);
		expect(readyWakes[0].runningCount).toBe(0);

		// Already-parked Steward with wakePending=true (e.g. goal(complete) parked and a fast worker settled
		// BEFORE agent_end(awaitingAsyncWork: true) fires) MUST NOT reset wakePending or fire a duplicate wake!
		const dupWakes = [];
		const dupStation = new StewardStation({
			host: makeFakeCoreHost(),
			onWakeSteward: (payload) => dupWakes.push(payload),
		});
		dupStation.onOfficialGoalUpdated({ id: "g-dup", status: "active" }, { enabled: true });
		const qFast = dupStation.beginTask({ context: "shared", async: [{ agent: "qa", name: "fast", task: "fast qa", solutionSpace: "" }] }, {});
		dupStation.beginTask({ context: "shared", async: [{ agent: "qa", name: "slow", task: "slow qa", solutionSpace: "" }] }, {});
		expect(dupStation.checkGoalToolCall("complete", {})).toEqual({ allowed: false, park: true });
		expect(dupStation.flight).toEqual({ phase: "parked", wakePending: false });
		dupStation.settleQaResult(qFast.scopeId, { report: "FAST_DONE", failed: false });
		expect(dupStation.flight).toEqual({ phase: "parked", wakePending: true });
		expect(dupWakes).toHaveLength(1);
		dupStation.onAgentEnd({ id: "ctx-dup" }, { awaitingAsyncWork: true, messages: [] });
		expect(dupStation.flight).toEqual({ phase: "parked", wakePending: true });
		expect(dupWakes).toHaveLength(1);

		// Native (unengaged) station MUST be completely transparent on awaitingAsyncWork=true.
		const nativeStation = new StewardStation({ host: makeFakeCoreHost() });
		nativeStation.onAgentEnd({}, { awaitingAsyncWork: true, messages: [] });
		expect(nativeStation.flight.phase).toBe("dispatch");
		expect(nativeStation.stewardMode()).toBe("native");
		expect(started.scopeId).toBeTruthy();
	});
});

describe("R9 & R10 — goal-adapter.installGoalContinuationGuard & observeOfficialGoalForStop", () => {
	test("installGoalContinuationGuard preserves #private `this` binding, suppresses dynamically, stays idempotent on re-bind, and degrades safely", () => {
		expect(typeof goalAdapter.installGoalContinuationGuard).toBe("function");

		const runtime = new PrivateGoalRuntime({
			enabled: true,
			mode: "active",
			goal: { id: "g1", objective: "Ship feature", status: "active" },
		});
		const session = { goalRuntime: runtime };

		let suppress = true;
		goalAdapter.installGoalContinuationGuard(session, () => suppress);

		// Suppressed: returns undefined WITHOUT invoking underlying method or mutating state.
		expect(runtime.buildContinuationPrompt()).toBeUndefined();
		expect(runtime.getState().goal.status).toBe("active");

		// Unsuppressed: invokes original with genuine `this === runtime` (accesses `#state`).
		suppress = false;
		expect(runtime.buildContinuationPrompt()).toBe("Continue active goal: Ship feature");
		expect(runtime.buildCalls).toBe(1);

		// Re-binding on the SAME runtime must be idempotent (replaces predicate rather than stacking!).
		suppress = true;
		let secondSuppress = false;
		goalAdapter.installGoalContinuationGuard(session, () => secondSuppress);
		expect(runtime.buildContinuationPrompt()).toBe("Continue active goal: Ship feature");
		secondSuppress = true;
		expect(runtime.buildContinuationPrompt()).toBeUndefined();
		secondSuppress = false;
		expect(runtime.buildContinuationPrompt()).toBe("Continue active goal: Ship feature");

		// Predicate throwing must never crash host timer; degrades safely.
		goalAdapter.installGoalContinuationGuard(session, () => {
			throw new Error("boom predicate");
		});
		expect(() => runtime.buildContinuationPrompt()).not.toThrow();

		// Missing session / missing goalRuntime / frozen goalRuntime degrade cleanly without throwing.
		expect(() => goalAdapter.installGoalContinuationGuard(null, () => true)).not.toThrow();
		expect(() => goalAdapter.installGoalContinuationGuard({}, () => true)).not.toThrow();
		const frozenRuntime = Object.freeze({ buildContinuationPrompt: () => "frozen" });
		expect(() => goalAdapter.installGoalContinuationGuard({ goalRuntime: frozenRuntime }, () => true)).not.toThrow();
	});

	test("observeOfficialGoalForStop exposes hostAwaitingAsyncWork accurately across undefined, null, populated wakeSources, and missing session", () => {
		const runtime = new PrivateGoalRuntime({
			enabled: true,
			mode: "active",
			goal: { id: "g-obs", objective: "Observe", status: "active" },
		});

		const rows = [
			{
				name: "wakeSources=undefined -> false",
				ctx: { session: { goalRuntime: runtime, wakeSources: undefined, settings: { get: () => ["interactive"] } } },
				expectedActive: true,
				expectedAwaiting: false,
			},
			{
				name: "wakeSources=null -> false (null must NOT falsely suppress active Goal nudge)",
				ctx: { session: { goalRuntime: runtime, wakeSources: null, settings: { get: () => ["interactive"] } } },
				expectedActive: true,
				expectedAwaiting: false,
			},
			{
				name: "wakeSources populated -> true",
				ctx: {
					session: {
						goalRuntime: runtime,
						wakeSources: { jobs: ["bash-1"], agents: [], queued: false },
						settings: { get: () => ["interactive"] },
					},
				},
				expectedActive: true,
				expectedAwaiting: true,
			},
			{
				name: "missing session -> false",
				ctx: {},
				expectedActive: false,
				expectedAwaiting: false,
			},
		];

		for (const row of rows) {
			const obs = goalAdapter.observeOfficialGoalForStop(row.ctx);
			expect(obs.officialGoalActive, row.name).toBe(row.expectedActive);
			expect(obs.hostAwaitingAsyncWork, row.name).toBe(row.expectedAwaiting);
		}

		// Non-interactive (print) mode: guarded runtime returns null (never undefined) while suppressed,
		// and restores officialContinuationPrompt once suppression clears.
		let suppressed = true;
		const printRuntime = new PrivateGoalRuntime({
			enabled: true,
			mode: "active",
			goal: { id: "g-print", objective: "Print mode goal", status: "active" },
		});
		const printSession = {
			goalRuntime: printRuntime,
			wakeSources: undefined,
			settings: { get: () => [] },
		};
		goalAdapter.installGoalContinuationGuard(printSession, () => suppressed);

		const printSuppressed = goalAdapter.observeOfficialGoalForStop({ session: printSession, hasUI: false });
		expect(printSuppressed.officialGoalActive).toBe(true);
		expect(printSuppressed.officialContinuationPrompt).toBeNull();
		expect(printSuppressed.hostAwaitingAsyncWork).toBe(false);

		suppressed = false;
		const printActive = goalAdapter.observeOfficialGoalForStop({ session: printSession, hasUI: false });
		expect(printActive.officialContinuationPrompt).toBe("Continue active goal: Print mode goal");
	});
});

describe("R5 — sub-session.registerWorkerJob & createQaSubSession companion job deduplication", () => {
	test("registerWorkerJob registers non-foreground admitted job, acknowledges BEFORE resolving (zero duplicate native delivery), honors deduplicated jobId, and wires onCancel", async () => {
		expect(typeof subSession.registerWorkerJob).toBe("function");

		const manager = new FakeAsyncJobManager({ idSuffix: "-2" });
		const ownerSession = {
			getAgentId: () => "Main",
			asyncJobManager: manager,
		};

		const cancels = [];
		const handle = subSession.registerWorkerJob({
			ownerSession,
			scopeId: "qa-alpha",
			role: "qa",
			onCancel: (reason) => cancels.push(reason),
		});

		expect(handle).toBeTruthy();
		expect(handle.jobId).toBe("qa-alpha-2");
		expect(manager.records).toHaveLength(1);
		const rec = manager.records[0];
		expect(rec.type).toBe("task");
		expect(rec.foreground).toBe(false);
		expect(rec.opts.foreground).not.toBe(true);
		expect(rec.opts.id).toBe("qa-alpha");
		expect(rec.opts.ownerId).toBe("Main");
		expect(rec.opts.agentId).toBe("qa-alpha");
		expect(rec.opts.admitted).toBe(true);
		// Must be visible to omp's owner-wake (non-foreground and not yet suppressed).
		expect(manager.getWakeableJobs("Main").map((j) => j.id)).toEqual(["qa-alpha-2"]);

		// Release must acknowledge effective jobId BEFORE resolving the job promise, and be idempotent.
		handle.release();
		handle.release();
		await rec.promise;

		expect(manager.duplicateNativeDeliveries).toEqual([]);
		expect(cancels).toEqual([]);
		const ackIdx = manager.timeline.indexOf("ack:qa-alpha-2");
		const resIdx = manager.timeline.indexOf("resolve:qa-alpha-2");
		expect(ackIdx).toBeGreaterThan(-1);
		expect(resIdx).toBeGreaterThan(ackIdx);
		expect(manager.getWakeableJobs("Main")).toEqual([]);

		// Immediate synchronous cancellation on a deduplicated jobId (zero microtasks!)
		// acknowledges the effective deduplicated jobId and invokes onCancel once.
		const cancelManager = new FakeAsyncJobManager({ idSuffix: "-3" });
		const cancelOwner = { getAgentId: () => "Main", asyncJobManager: cancelManager };
		const cancelEvents = [];
		const h2 = subSession.registerWorkerJob({
			ownerSession: cancelOwner,
			scopeId: "devops-slice",
			role: "devops",
			onCancel: (reason) => cancelEvents.push(reason),
		});
		expect(h2.jobId).toBe("devops-slice-3");
		expect(cancelManager.cancel(h2.jobId, { ownerId: "Main" })).toBe(true);
		expect(cancelEvents).toHaveLength(1);
		expect(cancelManager.timeline).toContain("ack:devops-slice-3");
		h2.release();
		await cancelManager.records[0].promise;
		expect(cancelManager.duplicateNativeDeliveries).toEqual([]);

		// Aborting the underlying signal AFTER release() MUST NOT invoke onCancel;
		// and a throwing onCancel callback MUST still settle the companion job cleanly.
		const postReleaseMgr = new FakeAsyncJobManager();
		const postReleaseCancels = [];
		const h3 = subSession.registerWorkerJob({
			ownerSession: { getAgentId: () => "Main", asyncJobManager: postReleaseMgr },
			scopeId: "qa-post-rel",
			role: "qa",
			onCancel: (reason) => postReleaseCancels.push(reason),
		});
		h3.release();
		postReleaseMgr.records[0].abortController.abort(new Error("late signal"));
		await postReleaseMgr.records[0].promise;
		expect(postReleaseCancels).toEqual([]);
		expect(postReleaseMgr.duplicateNativeDeliveries).toEqual([]);

		const throwCancelMgr = new FakeAsyncJobManager();
		const h4 = subSession.registerWorkerJob({
			ownerSession: { getAgentId: () => "Main", asyncJobManager: throwCancelMgr },
			scopeId: "qa-throw-cancel",
			role: "qa",
			onCancel: () => {
				throw new Error("onCancel exploded");
			},
		});
		expect(throwCancelMgr.cancel(h4.jobId, { ownerId: "Main" })).toBe(true);
		await throwCancelMgr.records[0].promise;
		expect(throwCancelMgr.duplicateNativeDeliveries).toEqual([]);

		// Missing asyncJobManager or throwing register degrades safely (jobId null, idempotent noop release, no throw).
		const noMgr = subSession.registerWorkerJob({ ownerSession: {}, scopeId: "qa-no-mgr", role: "qa" });
		expect(noMgr?.jobId ?? null).toBeNull();
		expect(() => noMgr?.release?.()).not.toThrow();

		const boomManager = new FakeAsyncJobManager({ throwOnRegister: new Error("job cap full") });
		const boom = subSession.registerWorkerJob({
			ownerSession: { getAgentId: () => "Main", asyncJobManager: boomManager },
			scopeId: "qa-boom",
			role: "qa",
		});
		expect(boom?.jobId ?? null).toBeNull();
		expect(() => boom?.release?.()).not.toThrow();
	});

	test("createQaSubSession skips duplicate companion job when hasCompanionJob=true, and registers non-foreground job when false", async () => {
		const dir = makeTempDir();
		const makeOwner = (manager) => ({
			sessionId: "root-1",
			cwd: dir,
			model: { api: "openai-completions", provider: "fake", id: "m1" },
			modelRegistry: { authStorage: {} },
			settings: { get: () => undefined },
			systemPrompt: ["Sys"],
			extensionPaths: ["/ext/main.mjs"],
			sessionManager: FakeSessionManager.inMemory(dir),
			asyncJobManager: manager,
			getAgentId: () => "Main",
			getEnabledToolNames: () => ["read", "todo", "break"],
			getActiveToolNames: () => ["read", "todo", "break"],
			getMountedToolCommandNames: () => [],
		});

		const makeSubFactory = () => async (config) => ({
			session: {
				agent: {
					id: config.agentId,
					state: { messages: [], tools: [] },
					addBeforeModelCallHook: () => () => {},
					abort: () => {},
					clearAllQueues: () => {},
				},
				sessionManager: config.sessionManager,
				subscribe: () => () => {},
				dispose: async () => {},
			},
		});

		// Case 1: hasCompanionJob=true -> ZERO registrations inside createQaSubSession.
		const mgrSkipped = new FakeAsyncJobManager();
		const createdSkipped = await subSession.createQaSubSession({
			pi: { pi: { SessionManager: FakeSessionManager }, events: { emit: () => {} } },
			ownerSession: makeOwner(mgrSkipped),
			scopeId: "qa-pre-registered",
			role: "qa",
			task: "Check",
			workerStation: new WorkerStation({ scopeId: "qa-pre-registered", host: makeFakeCoreHost() }),
			hasCompanionJob: true,
			createAgentSessionOverride: makeSubFactory(),
		});
		expect(createdSkipped.ok).toBe(true);
		expect(mgrSkipped.records).toHaveLength(0);
		await subSession.disposeSubSession(createdSkipped.session);

		// Case 2: hasCompanionJob=false -> registers 1 non-foreground job & releases cleanly on dispose.
		const mgrDirect = new FakeAsyncJobManager();
		const createdDirect = await subSession.createQaSubSession({
			pi: { pi: { SessionManager: FakeSessionManager }, events: { emit: () => {} } },
			ownerSession: makeOwner(mgrDirect),
			scopeId: "qa-direct",
			role: "qa",
			task: "Check direct",
			workerStation: new WorkerStation({ scopeId: "qa-direct", host: makeFakeCoreHost() }),
			hasCompanionJob: false,
			createAgentSessionOverride: makeSubFactory(),
		});
		expect(createdDirect.ok).toBe(true);
		expect(mgrDirect.records).toHaveLength(1);
		expect(mgrDirect.records[0].foreground).toBe(false);
		expect(mgrDirect.getWakeableJobs("Main")).toHaveLength(1);
		await subSession.disposeSubSession(createdDirect.session);
		await mgrDirect.records[0].promise;
		expect(mgrDirect.duplicateNativeDeliveries).toEqual([]);
		expect(mgrDirect.getWakeableJobs("Main")).toHaveLength(0);
	});
});

describe("R6, R7, R8 — End-to-end host & engine adversarial scenarios (Algorithm G matrix)", () => {
	test("startup gap + slow async steer window + idle recovery: zero premature goal-continuation, zero duplicate native delivery, restores continuation once all work finishes", async () => {
		const dir = makeTempDir();
		const createSubGate = createDeferred();
		const workerFinishGate = createDeferred();
		const steerGate = createDeferred();

		const harness = createHostHarness({
			cwd: dir,
			onCreateSubSession: async () => {
				await createSubGate.promise;
				return undefined;
			},
			onWorkerPrompt: async (subSessionObj) => {
				await workerFinishGate.promise;
				pushWorkerProse(subSessionObj, "QA_ADVERSARIAL_REPORT");
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harness.tools
					.get("yield")
					.execute("qa-brk-1", { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
			},
			onSendUserMessage: () => steerGate.promise,
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Verify background goal suppression" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		// Baseline with Goal active and NO background work -> continuation MUST be active.
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Verify background goal suppression");

		// 1. Startup gap: todo(async) returns BEFORE prefix capture and BEFORE createAgentSession resolves!
		const taskTool = harness.tools.get("task");
		const startRes = await taskTool.execute(
			"t-gap",
			{ context: "shared", async: [{ agent: "qa", name: "slow", task: "Run adversarial checks", solutionSpace: "" }] },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(startRes.isError).toBeUndefined();

		// SYNCHRONOUSLY right after todo(async) returns:
		// - non-foreground companion job MUST ALREADY exist in asyncJobManager (kills startup gap!)
		// - wakeSources MUST be defined (keeps omp isRunActive=true)
		// - goalRuntime.buildContinuationPrompt() MUST return undefined
		expect(harness.asyncJobManager.records).toHaveLength(1);
		expect(harness.asyncJobManager.records[0].foreground).toBe(false);
		expect(harness.rootSession.wakeSources?.jobs).toEqual(["qa-slow"]);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// 2. Main stops naturally during startup gap -> omp emits awaitingAsyncWork agent_end (or session_stop).
		await harness.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harness.rootCtx);
		expect(harness.engine.station(harness.rootCtx).flight.phase).toBe("parked");
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Allow sub-session creation; verify NO second companion job was registered!
		createSubGate.resolve();
		expect(await waitUntil(() => harness.spawnedSubSessions.length === 1)).toBe(true);
		expect(harness.asyncJobManager.records).toHaveLength(1);

		// 3. Last worker settles, triggering wake -> sendUserMessage(steer) starts, but its Promise is still pending!
		workerFinishGate.resolve();
		expect(await waitUntil(() => harness.steered.length === 1)).toBe(true);
		expect(harness.steered[0].text).toContain("qa-slow");
		// Wake delivery MUST be immediate steer semantics, never followUp queueing.
		expect(harness.steered[0].opts?.deliverAs).toBe("steer");
		expect(harness.steered[0].opts?.triggerTurn).toBe(true);
		const wakeMsg = { role: "user", content: [{ type: "text", text: harness.steered[0].text }], timestamp: 1150 };
		expect(JSON.stringify(harness.engine.station(harness.rootCtx).onContext([wakeMsg], harness.rootCtx).messages)).toContain(
			"QA_ADVERSARIAL_REPORT",
		);

		// CRITICAL RACE CHECK during slow async steer delivery window:
		// - Companion job MUST STILL BE RUNNING (not prematurely released before steer settles!)
		// - goalRuntime.buildContinuationPrompt() MUST STILL BE undefined (wakeInFlight > 0)
		expect(harness.asyncJobManager.records[0].status).toBe("running");
		expect(harness.rootSession.wakeSources?.jobs).toEqual(["qa-slow"]);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// 4. Steer Promise finally settles -> companion job releases cleanly (ack before resolve) AND continuation resumes!
		steerGate.resolve();
		await harness.asyncJobManager.records[0].promise;
		await flushMicrotasks();

		expect(harness.asyncJobManager.records[0].status).toBe("completed");
		expect(harness.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harness.rootSession.wakeSources).toBeUndefined();
		expect(harness.engine.station(harness.rootCtx).shouldSuppressGoalContinuation()).toBe(false);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Verify background goal suppression");
	});

	test("same-turn todo + goal(complete) stewardPark + outer break + sequential wakes never allow continuation to leak between wakes", async () => {
		const dir = makeTempDir();
		const gates = new Map();

		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				const id = subSessionObj.getAgentId();
				const gate = createDeferred();
				gates.set(id, gate);
				const report = await gate.promise;
				pushWorkerProse(subSessionObj, report);
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harness.tools.get("yield").execute(`brk-${id}`, { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Sequential wakes under Goal" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		const taskTool = harness.tools.get("task");
		const breakTool = harness.tools.get("yield");
		const goalTool = harness.rootSession.agent.state.tools.find((t) => t.name === "goal");

		// Fan out 2 async QA workers in same turn.
		await taskTool.execute("t1", { context: "shared", async: [{ agent: "qa", name: "alpha", task: "check alpha", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		await taskTool.execute("t2", { context: "shared", async: [{ agent: "qa", name: "beta", task: "check beta", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);

		// Outer break applies relax while both workers still run -> Goal continuation stays suppressed.
		await breakTool.execute("b-dev", { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, harness.rootCtx);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Calling goal(complete) parks Steward -> captures prefixes -> still suppressed.
		const parkRes = await goalTool.execute("g-park", { op: "complete" }, undefined, undefined, harness.rootCtx);
		expect(parkRes.details?.stewardPark).toBe(true);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		expect(await waitUntil(() => gates.has("qa-alpha") && gates.has("qa-beta"))).toBe(true);

		// Finish ONLY qa-alpha while qa-beta still runs -> stays suppressed throughout coalesce window.
		gates.get("qa-alpha").resolve("REPORT_ALPHA");
		expect(await waitUntil(() => harness.engine.station(harness.rootCtx).workSummary().readyCount === 1)).toBe(true);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		expect(harness.rootSession.wakeSources?.jobs).toContain("qa-beta");

		// Simulate woken Steward draining qa-alpha and finishing its turn with awaitingAsyncWork=true while qa-beta still runs:
		const station = harness.engine.station(harness.rootCtx);
		const drainedWake = station.drainReadyReports();
		expect(drainedWake).toContain("qa-alpha");
		const drainedAnchor = { role: "user", content: [{ type: "text", text: drainedWake }], timestamp: 1225 };
		expect(JSON.stringify(station.onContext([drainedAnchor], harness.rootCtx).messages)).toContain("REPORT_ALPHA");
		await harness.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harness.rootCtx);
		expect(station.flight.phase).toBe("parked");
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Now qa-beta finishes (last running worker -> immediate microtask flush wake!).
		gates.get("qa-beta").resolve("REPORT_BETA");
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		expect(harness.steered[0].text).toContain("qa-beta");
		const wakeBeta = { role: "user", content: [{ type: "text", text: harness.steered[0].text }], timestamp: 1240 };
		expect(JSON.stringify(harness.engine.station(harness.rootCtx).onContext([wakeBeta], harness.rootCtx).messages)).toContain(
			"REPORT_BETA",
		);
		await Promise.all(harness.asyncJobManager.records.map((r) => r.promise));
		await flushMicrotasks();

		expect(harness.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harness.rootSession.wakeSources).toBeUndefined();
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Sequential wakes under Goal");
	});

	test("/jobs single-worker cancellation aborts only that worker, settles it as failed, preserves sibling, and wakes parked Steward when last worker cancels", async () => {
		const dir = makeTempDir();
		const abortedWorkers = [];
		const workerGates = new Map();

		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				const id = subSessionObj.getAgentId();
				const gate = createDeferred();
				workerGates.set(id, gate);
				const origAbort = subSessionObj.abort.bind(subSessionObj);
				subSessionObj.abort = (...args) => {
					abortedWorkers.push(id);
					origAbort(...args);
					gate.resolve("ABORTED");
				};
				const res = await gate.promise;
				if (res !== "ABORTED") {
					pushWorkerProse(subSessionObj, res);
					const subCtx = subSessionObj.extensionRunner.createContext();
					await harness.tools.get("yield").execute(`brk-${id}`, { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
				}
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Handle /jobs cancel" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		const taskTool = harness.tools.get("task");
		await taskTool.execute("c1", { context: "shared", async: [{ agent: "qa", name: "victim", task: "task victim", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		await taskTool.execute("c2", { context: "shared", async: [{ agent: "qa", name: "survivor", task: "task survivor", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		await harness.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harness.rootCtx);
		expect(await waitUntil(() => workerGates.has("qa-victim") && workerGates.has("qa-survivor"))).toBe(true);

		// Cancel ONLY qa-victim via /jobs -> victim aborts & settles as failed, survivor keeps running,
		// AND Steward stays engaged & parked (MUST NOT cascade into full ownerStation.onUserAbort)!
		const station = harness.engine.station(harness.rootCtx);
		expect(harness.asyncJobManager.cancel("qa-victim", { ownerId: "Main" })).toBe(true);
		await flushMicrotasks();

		expect(station.stewardEngaged(), "single-worker /jobs cancel must NOT disengage Steward").toBe(true);
		expect(station.flight.phase, "single-worker /jobs cancel must NOT reset parked flight").toBe("parked");
		expect(abortedWorkers, "single-worker /jobs cancel must NOT cascade-abort sibling workers").toEqual(["qa-victim"]);
		expect(station.workSummary()).toEqual({ runningCount: 1, readyCount: 1 });
		expect(station.ledger.scopes["qa-victim"].status).toBe("ready");
		expect(station.ledger.scopes["qa-victim"].failed).toBe(true);
		expect(station.ledger.scopes["qa-survivor"].status).toBe("running");
		// Survivor still running -> Goal continuation stays suppressed!
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Now cancel qa-survivor (the last running worker) -> parked Steward MUST wake and release all jobs cleanly!
		expect(harness.asyncJobManager.cancel("qa-survivor", { ownerId: "Main" })).toBe(true);
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		await Promise.all(harness.asyncJobManager.records.map((r) => r.promise));
		await flushMicrotasks();

		expect(abortedWorkers).toEqual(["qa-victim", "qa-survivor"]);
		expect(harness.steered[0].text).toContain("qa-victim");
		expect(harness.steered[0].text).toContain("qa-survivor");
		expect(harness.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harness.rootSession.wakeSources).toBeUndefined();
		expect(station.shouldSuppressGoalContinuation()).toBe(false);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Handle /jobs cancel");
	});

	test("/jobs cancel during startup gap (before prefix capture) & late cancel during slow steer preserve isolation and never clobber succeeded report", async () => {
		// Witness A: cancel single worker BEFORE prefix capture while sibling stays intact.
		const dirA = makeTempDir();
		const gatesA = new Map();
		const harnessA = createHostHarness({
			cwd: dirA,
			onWorkerPrompt: async (subSessionObj) => {
				const id = subSessionObj.getAgentId();
				const gate = createDeferred();
				gatesA.set(id, gate);
				const report = await gate.promise;
				pushWorkerProse(subSessionObj, report);
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harnessA.tools.get("yield").execute(`brk-${id}`, { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
			},
		});
		await harnessA.fire("session_start", {}, harnessA.rootCtx);
		await harnessA.rootSession.goalRuntime.createGoal({ objective: "Startup gap cancel" });
		await harnessA.fire(
			"goal_updated",
			{ goal: harnessA.rootSession.goalRuntime.getState().goal, state: harnessA.rootSession.goalRuntime.getState() },
			harnessA.rootCtx,
		);

		const taskA = harnessA.tools.get("task");
		await taskA.execute("sg-1", { context: "shared", async: [{ agent: "qa", name: "early", task: "cancelled early", solutionSpace: "" }] }, undefined, undefined, harnessA.rootCtx);
		await taskA.execute("sg-2", { context: "shared", async: [{ agent: "qa", name: "keep", task: "runs to completion", solutionSpace: "" }] }, undefined, undefined, harnessA.rootCtx);
		// Cancel qa-early BEFORE any context/agent_end captures prefix!
		expect(harnessA.asyncJobManager.cancel("qa-early", { ownerId: "Main" })).toBe(true);
		const stationA = harnessA.engine.station(harnessA.rootCtx);
		expect(stationA.ledger.scopes["qa-early"].status).toBe("ready");
		expect(stationA.ledger.scopes["qa-early"].failed).toBe(true);
		expect(stationA.ledger.scopes["qa-keep"].status).toBe("running");

		// Now park and let qa-keep finish normally.
		await harnessA.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harnessA.rootCtx);
		expect(await waitUntil(() => gatesA.has("qa-keep"))).toBe(true);
		gatesA.get("qa-keep").resolve("KEEP_OK");
		expect(await waitUntil(() => harnessA.steered.length >= 1)).toBe(true);
		const wakeA = { role: "user", content: [{ type: "text", text: harnessA.steered[0].text }], timestamp: 1355 };
		expect(JSON.stringify(harnessA.engine.station(harnessA.rootCtx).onContext([wakeA], harnessA.rootCtx).messages)).toContain(
			"KEEP_OK",
		);
		await Promise.all(harnessA.asyncJobManager.records.map((r) => r.promise));
		await flushMicrotasks();
		expect(harnessA.steered[0].text).toContain("qa-early");
		expect(harnessA.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harnessA.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Startup gap cancel");

		// Witness B: late /jobs cancel during slow async steer window MUST NOT clobber succeeded report.
		const dirB = makeTempDir();
		const steerGate = createDeferred();
		const workerGate = createDeferred();
		const harnessB = createHostHarness({
			cwd: dirB,
			onWorkerPrompt: async (subSessionObj) => {
				await workerGate.promise;
				pushWorkerProse(subSessionObj, "REAL_SUCCESS_REPORT");
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harnessB.tools.get("yield").execute("brk-ok", { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
			},
			onSendUserMessage: () => steerGate.promise,
		});
		await harnessB.fire("session_start", {}, harnessB.rootCtx);
		await harnessB.rootSession.goalRuntime.createGoal({ objective: "Late cancel safety" });
		await harnessB.fire(
			"goal_updated",
			{ goal: harnessB.rootSession.goalRuntime.getState().goal, state: harnessB.rootSession.goalRuntime.getState() },
			harnessB.rootCtx,
		);
		await harnessB.tools
			.get("task")
			.execute("lc-1", { context: "shared", async: [{ agent: "qa", name: "late", task: "succeed then slow steer", solutionSpace: "" }] }, undefined, undefined, harnessB.rootCtx);
		await harnessB.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harnessB.rootCtx);
		workerGate.resolve();
		expect(await waitUntil(() => harnessB.steered.length === 1)).toBe(true);
		expect(harnessB.steered[0].text).toContain("qa-late");
		const wakeB = { role: "user", content: [{ type: "text", text: harnessB.steered[0].text }], timestamp: 1400 };
		expect(JSON.stringify(harnessB.engine.station(harnessB.rootCtx).onContext([wakeB], harnessB.rootCtx).messages)).toContain(
			"REAL_SUCCESS_REPORT",
		);

		// While steer is still pending, companion job is still held open -> user cancels it in /jobs.
		expect(harnessB.asyncJobManager.cancel("qa-late", { ownerId: "Main" })).toBe(true);
		// Suppression stays active until steer settles (wakeInFlight > 0).
		expect(harnessB.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		steerGate.resolve();
		await harnessB.asyncJobManager.records[0].promise;
		await flushMicrotasks();
		expect(harnessB.engine.station(harnessB.rootCtx).ledger.scopes["qa-late"].failed).toBe(false);
		expect(harnessB.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harnessB.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Late cancel safety");
	});

	test("contrast with /jobs cancel: real owner USER_ABORT (Escape) still aborts ALL workers, releases all jobs, and restores Goal continuation", async () => {
		const dir = makeTempDir();
		const abortedWorkers = [];
		const workerGates = new Map();

		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				const id = subSessionObj.getAgentId();
				const gate = createDeferred();
				workerGates.set(id, gate);
				const origAbort = subSessionObj.abort.bind(subSessionObj);
				subSessionObj.abort = (...args) => {
					abortedWorkers.push(id);
					origAbort(...args);
					gate.resolve("ABORTED");
				};
				await gate.promise;
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Owner escape abort" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		const taskTool = harness.tools.get("task");
		await taskTool.execute("ua-1", { context: "shared", async: [{ agent: "qa", name: "one", task: "bg 1", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		await taskTool.execute("ua-2", { context: "shared", async: [{ agent: "qa", name: "two", task: "bg 2", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		await harness.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harness.rootCtx);
		expect(await waitUntil(() => workerGates.has("qa-one") && workerGates.has("qa-two"))).toBe(true);

		// Genuine owner USER_ABORT via AgentSession.prototype.abort({ reason: "Interrupted by user" }).
		harness.rootSession.abort({ reason: "Interrupted by user" });
		await Promise.all(harness.asyncJobManager.records.map((r) => r.promise));
		await flushMicrotasks();

		expect(abortedWorkers.sort()).toEqual(["qa-one", "qa-two"]);
		expect(harness.asyncJobManager.getWakeableJobs("Main")).toEqual([]);
		expect(harness.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harness.engine.station(harness.rootCtx).shouldSuppressGoalContinuation()).toBe(false);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Owner escape abort");
	});

	test("session_clear / resetSession reusing the same AgentSession swaps guard dynamically to the fresh station and releases stale jobs", async () => {
		const dir = makeTempDir();
		const workerGate = createDeferred();

		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				await workerGate.promise;
				pushWorkerProse(subSessionObj, "late");
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harness.tools.get("yield").execute("brk-late", { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Session switch freshness" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		const taskTool = harness.tools.get("task");
		await taskTool.execute("sw-1", { context: "shared", async: [{ agent: "qa", name: "old", task: "old task", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		expect(harness.asyncJobManager.getWakeableJobs("Main")).toHaveLength(1);

		// Reset session via session_clear (reusing the EXACT same AgentSession & goalRuntime instance!).
		await harness.fire("session_clear", { reason: "clear" }, harness.rootCtx);
		await harness.asyncJobManager.records[0].promise;
		await flushMicrotasks();

		// Stale companion job MUST be released; new station has no bg -> continuation MUST immediately return prompt!
		expect(harness.asyncJobManager.getWakeableJobs("Main")).toHaveLength(0);
		expect(harness.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Session switch freshness");

		// New station dispatches a new async worker -> guard dynamically tracks the NEW station and suppresses again!
		await taskTool.execute("sw-2", { context: "shared", async: [{ agent: "qa", name: "fresh", task: "new task", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Cleanup via userAbort.
		harness.engine.userAbort(harness.rootCtx, { reason: "Interrupted by user" });
		workerGate.resolve();
		await Promise.all(harness.asyncJobManager.records.map((r) => r.promise));
		await flushMicrotasks();
		expect(harness.asyncJobManager.getWakeableJobs("Main")).toHaveLength(0);
	});

	test("degrades cleanly without asyncJobManager or when register throws: goalRuntime guard still suppresses and restores", async () => {
		for (const label of ["no-manager", "throwing-manager"]) {
			const dir = makeTempDir();
			const finishGate = createDeferred();
			const mgr =
				label === "no-manager"
					? null
					: new FakeAsyncJobManager({ throwOnRegister: new Error("Background job limit reached (100)") });

			const harness = createHostHarness({
				cwd: dir,
				asyncJobManager: mgr,
				onWorkerPrompt: async (subSessionObj) => {
					await finishGate.promise;
					pushWorkerProse(subSessionObj, `OK_${label}`);
					const subCtx = subSessionObj.extensionRunner.createContext();
					await harness.tools.get("yield").execute("brk-deg", { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
				},
			});

			await harness.fire("session_start", {}, harness.rootCtx);
			await harness.rootSession.goalRuntime.createGoal({ objective: `Degrade ${label}` });
			await harness.fire(
				"goal_updated",
				{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
				harness.rootCtx,
			);

			const res = await harness.tools
				.get("task")
				.execute("t-deg", { context: "shared", async: [{ agent: "qa", name: "deg", task: "check", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
			expect(res.isError, label).toBeUndefined();
			// Even without asyncJobManager support, layer-2 guard suppresses Goal continuation immediately!
			expect(harness.rootSession.goalRuntime.buildContinuationPrompt(), label).toBeUndefined();

			// Park via session_stop (since host has no wakeSources without asyncJobManager).
			const stopFeedback = await harness.fire("session_stop", {}, harness.rootCtx);
			expect(stopFeedback, label).toBeUndefined();
			expect(harness.rootSession.goalRuntime.buildContinuationPrompt(), label).toBeUndefined();

			finishGate.resolve();
			expect(await waitUntil(() => harness.steered.length >= 1), label).toBe(true);
			const wakeMsg = { role: "user", content: [{ type: "text", text: harness.steered[0].text }], timestamp: 1540 };
			expect(
				JSON.stringify(harness.engine.station(harness.rootCtx).onContext([wakeMsg], harness.rootCtx).messages),
				label,
			).toContain(`OK_${label}`);
			await flushMicrotasks();

			expect(harness.engine.station(harness.rootCtx).shouldSuppressGoalContinuation(), label).toBe(false);
			expect(harness.rootSession.goalRuntime.buildContinuationPrompt(), label).toContain(`Degrade ${label}`);
		}
	});

	test("failure & cleanup matrix in createEngine: createSubSession fail, prefixReady reject, steer=false, steer sync throw, steer async reject never leak jobs or stuck suppression", async () => {
		const failureModes = [
			"createSubSession-fail",
			"prefixReady-reject",
			"steer-returns-false",
			"steer-throws-sync",
			"steer-rejects-async",
		];

		for (const mode of failureModes) {
			const jobState = { registered: 0, released: 0 };
			const steered = [];
			const host = makeFakeCoreHost();
			if (mode === "prefixReady-reject") {
				host.prefix = {
					capture: () => null,
					materialize: () => [],
				};
			}

			const engine = createEngine({
				host,
				wakeCoalesceMs: 0,
				tickets: {
					canSteer: true,
					registerWorkerJob: ({ scopeId }) => {
						jobState.registered += 1;
						let done = false;
						return {
							jobId: scopeId,
							release: () => {
								if (done) return;
								done = true;
								jobState.released += 1;
							},
						};
					},
					steer: (text) => {
						steered.push(text);
						if (mode === "steer-returns-false") return false;
						if (mode === "steer-throws-sync") throw new Error("sync steer boom");
						if (mode === "steer-rejects-async") return Promise.reject(new Error("async steer boom"));
						return Promise.resolve(true);
					},
					createWorkerSubSession: async ({ scopeId }) => {
						if (mode === "createSubSession-fail") {
							return { ok: false, reason: "boom creating sub-session" };
						}
						const session = {
							agent: { state: { stopReason: "stop", messages: [] } },
							prompt: async () => {
								session.agent.state.messages.push({
									role: "assistant",
									content: [{ type: "text", text: `report-${mode}` }],
									stopReason: "stop",
								});
								const brk = engine.tools.find((t) => t.name === "break");
								await brk.execute("call-brk", { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, {
									agent: { id: scopeId },
								});
							},
						};
						return { ok: true, session };
					},
					disposeSubSession: async () => {},
				},
			});

			const ctx = { sessionManager: { id: `sm-${mode}` }, agent: { id: "Main" } };
			const station = engine.station(ctx);
			station.onOfficialGoalUpdated({ id: `g-${mode}`, status: "active" }, { enabled: true });

			const taskTool = engine.tools.find((t) => t.name === "task");
			const res = await taskTool.execute(
				`t-${mode}`,
				{ context: "shared", async: [{ agent: "qa", name: "case", task: `run ${mode}`, solutionSpace: "" }] },
				undefined,
				undefined,
				ctx,
			);
			expect(res.isError, mode).toBeUndefined();
			expect(jobState.registered, mode).toBe(1);
			expect(station.shouldSuppressGoalContinuation(), mode).toBe(true);

			// Park outer Steward.
			station.onSessionStop(ctx, { officialGoalActive: true });

			if (mode === "prefixReady-reject") {
				engine.rejectPrefix(res.details.result.scope, new Error("prefix failed"));
			}

			expect(await waitUntil(() => jobState.released === 1), `${mode}: companion job leaked`).toBe(true);
			await flushMicrotasks();

			if (mode === "createSubSession-fail" || mode === "prefixReady-reject") {
				expect(steered, mode).toHaveLength(1);
				expect(station.workSummary(), mode).toEqual({ runningCount: 0, readyCount: 0 });
				expect(station.shouldSuppressGoalContinuation(), mode).toBe(false);
			} else {
				expect(station.flight.phase, mode).toBe("dispatch");
				expect(station.flight.wakePending, mode).toBe(false);
				station.drainReadyReports();
				expect(station.shouldSuppressGoalContinuation(), mode).toBe(false);
			}
		}
	});

	test("host-native background work (session.wakeSources without Herdchestra workers) suppresses onSessionStop without disengaging Steward", async () => {
		const dir = makeTempDir();
		const harness = createHostHarness({ cwd: dir });
		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Coexist with native bash &" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		// Simulate native omp `bash &` job visible on session.wakeSources.
		harness.rootSession._extraWakeSources = { jobs: ["bash-build"], agents: [], queued: false };
		const stopWhileNativeBg = await harness.fire("session_stop", {}, harness.rootCtx);
		expect(stopWhileNativeBg).toBeUndefined();
		expect(harness.engine.station(harness.rootCtx).stewardEngaged()).toBe(true);

		// Once native bash job finishes, session_stop resumes normal active-Goal nudge.
		harness.rootSession._extraWakeSources = undefined;
		const stopWhenIdle = await harness.fire("session_stop", {}, harness.rootCtx);
		expect(stopWhenIdle?.continue).toBe(true);
		expect(stopWhenIdle?.additionalContext).toContain("No subscope can wake you");
	});

	test("native mode with model self-created goal stays 100% transparent to goalRuntime.buildContinuationPrompt()", async () => {
		const dir = makeTempDir();
		const harness = createHostHarness({ cwd: dir });
		await harness.fire("session_start", {}, harness.rootCtx);

		const goalTool = harness.rootSession.agent.state.tools.find((t) => t.name === "goal");
		await goalTool.execute("g-self", { op: "create", objective: "Model self goal" }, undefined, undefined, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Model self goal" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		expect(harness.engine.station(harness.rootCtx).stewardMode()).toBe("native");
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBe("Continue active goal: Model self goal");
	});

	test("switching AgentSession to a fresh SessionManager never leaks suppression from the previous session's station", async () => {
		const dir = makeTempDir();
		const workerGate = createDeferred();
		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async () => {
				await workerGate.promise;
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Fresh switched session" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		await harness.tools
			.get("task")
			.execute("sm-1", { context: "shared", async: [{ agent: "qa", name: "old-sm", task: "old session work", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Swap session.sessionManager to a brand-new SessionManager BEFORE the new station has been created!
		const freshManager = new FakeSessionManager(dir, null);
		harness.rootSession.sessionManager = freshManager;

		// Guard MUST observe the new sessionManager (no station yet -> NOT suppressed) rather than falling back to old ctx!
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Fresh switched session");

		// Clean up old worker.
		harness.engine.userAbort(harness.rootCtx, { reason: "cleanup" });
		workerGate.resolve();
		await Promise.all(harness.asyncJobManager.records.map((r) => r.promise));
	});

	test("mixed herd-async + host-native background + goal pause/resume + overlapping wake waves keep pendingJobReleases isolated", async () => {
		const dir = makeTempDir();
		const workerGates = new Map();
		const steerGates = [];

		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				const id = subSessionObj.getAgentId();
				const gate = createDeferred();
				workerGates.set(id, gate);
				const report = await gate.promise;
				pushWorkerProse(subSessionObj, report);
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harness.tools.get("yield").execute(`brk-${id}`, { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
			},
			onSendUserMessage: () => {
				const g = createDeferred();
				steerGates.push(g);
				return g.promise;
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Overlapping waves & pause/resume" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		const taskTool = harness.tools.get("task");
		await taskTool.execute("w1", { context: "shared", async: [{ agent: "qa", name: "wave1", task: "wave 1", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Pause & resume Goal while wave1 is still running -> continuation stays suppressed after resume!
		await harness.rootSession.goalRuntime.pauseGoal();
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
		await harness.rootSession.goalRuntime.resumeGoal();
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Park and settle wave1 -> slow steer1 starts, wave1's companion job is held in pendingJobReleases.
		await harness.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harness.rootCtx);
		expect(await waitUntil(() => workerGates.has("qa-wave1"))).toBe(true);
		workerGates.get("qa-wave1").resolve("WAVE1_DONE");
		expect(await waitUntil(() => steerGates.length === 1)).toBe(true);
		expect(harness.asyncJobManager.jobs.get("qa-wave1").status).toBe("running");

		// While steer1 is STILL in flight, Steward starts wave2!
		await taskTool.execute("w2", { context: "shared", async: [{ agent: "qa", name: "wave2", task: "wave 2", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		expect(harness.asyncJobManager.jobs.get("qa-wave2").status).toBe("running");

		// Now steer1 finishes -> releases wave1's job ONLY; wave2 MUST stay running and Goal MUST stay suppressed!
		steerGates[0].resolve();
		await harness.asyncJobManager.jobs.get("qa-wave1").promise;
		await flushMicrotasks();

		expect(harness.asyncJobManager.jobs.get("qa-wave1").status).toBe("completed");
		expect(harness.asyncJobManager.jobs.get("qa-wave2").status).toBe("running");
		expect(harness.rootSession.wakeSources?.jobs).toEqual(["qa-wave2"]);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Now host-native bash & also coexists while wave2 finishes BEFORE Steward parks:
		harness.rootSession._extraWakeSources = { jobs: ["qa-wave2", "bash-native"], agents: [], queued: false };
		await harness.fire("context", { messages: [] }, harness.rootCtx);
		expect(await waitUntil(() => workerGates.has("qa-wave2"))).toBe(true);
		workerGates.get("qa-wave2").resolve("WAVE2_DONE");
		expect(await waitUntil(() => harness.engine.station(harness.rootCtx).workSummary().readyCount === 1)).toBe(true);

		// Steward stops with awaitingAsyncWork=true (because bash-native is still active) -> MUST wake immediately for wave2!
		await harness.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harness.rootCtx);
		expect(await waitUntil(() => steerGates.length === 2)).toBe(true);
		expect(harness.steered[1].text).toContain("qa-wave2");
		const wake2 = { role: "user", content: [{ type: "text", text: harness.steered[1].text }], timestamp: 1815 };
		expect(JSON.stringify(harness.engine.station(harness.rootCtx).onContext([wake2], harness.rootCtx).messages)).toContain(
			"WAVE2_DONE",
		);
		steerGates[1].resolve();
		await harness.asyncJobManager.jobs.get("qa-wave2").promise;
		await flushMicrotasks();

		// Still has native bash job -> session_stop returns undefined without disengaging Steward.
		harness.rootSession._extraWakeSources = { jobs: ["bash-native"], agents: [], queued: false };
		expect(await harness.fire("session_stop", {}, harness.rootCtx)).toBeUndefined();
		expect(harness.engine.station(harness.rootCtx).stewardEngaged()).toBe(true);

		// Native bash finishes -> everything idle, zero duplicate deliveries, Goal continuation restored!
		harness.rootSession._extraWakeSources = undefined;
		expect(harness.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Overlapping waves & pause/resume");
	});
});

describe("steer wake delivery — termination content must use steer semantics, never followUp", () => {
	test("worker settle wakes owner via sendUserMessage opts {deliverAs:steer, triggerTurn:true, attribution:agent} and no steered entry is followUp", async () => {
		const dir = makeTempDir();
		const workerGate = createDeferred();
		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				await workerGate.promise;
				pushWorkerProse(subSessionObj, "STEER_OPTS_REPORT");
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harness.tools
					.get("yield")
					.execute("brk-steer-opts", { data: null, error: null, key: null, relax: "1. read, compact 1 kept" }, undefined, undefined, subCtx);
			},
		});
		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Steer opts wake" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);
		await harness.tools
			.get("task")
			.execute("t-steer-opts", { context: "shared", async: [{ agent: "qa", name: "opts", task: "settle and wake via steer", solutionSpace: "" }] }, undefined, undefined, harness.rootCtx);
		await harness.fire("agent_end", { awaitingAsyncWork: true, messages: [] }, harness.rootCtx);
		workerGate.resolve();
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		expect(harness.steered[0].text).toContain("qa-opts");
		// Seam: createHostHarness -> activate(wiring) -> sendSteerMessage -> HarnessAgentSession.sendUserMessage records {text, opts}.
		expect(harness.steered[0].opts).toEqual({ deliverAs: "steer", triggerTurn: true, attribution: "agent" });
		for (const entry of harness.steered) {
			expect(entry.opts?.deliverAs).toBe("steer");
			expect(entry.opts?.deliverAs).not.toBe("followUp");
		}
		await harness.asyncJobManager.records[0].promise;
		await flushMicrotasks();
		expect(harness.asyncJobManager.duplicateNativeDeliveries).toEqual([]);
	});

	test("companion job callback returns empty string, release acks before callback resolves, cancel acks before onCancel; no deliveryGroup/holdsRun delay variants", async () => {
		const manager = new FakeAsyncJobManager();
		let callbackResult = "__unset__";
		const origRegister = manager.register.bind(manager);
		manager.register = (type, label, run, opts) =>
			origRegister(type, label, async (...args) => {
				const value = await run(...args);
				callbackResult = value;
				return value;
			}, opts);
		const owner = { getAgentId: () => "Main", asyncJobManager: manager };
		const handle = subSession.registerWorkerJob({ ownerSession: owner, scopeId: "qa-steer-inv", role: "qa" });
		expect(handle.jobId).toBe("qa-steer-inv");
		const rec = manager.records[0];
		// Delay/passive variants that would reintroduce lazy followUp delivery MUST stay absent.
		expect(rec.opts.deliveryGroup).toBeUndefined();
		expect(rec.opts.holdsRun).toBeUndefined();
		expect(rec.opts.foreground).not.toBe(true);
		handle.release();
		await rec.promise;
		await flushMicrotasks();
		expect(callbackResult).toBe("");
		expect(manager.suppressed.has(handle.jobId)).toBe(true);
		const ackIdx = manager.timeline.indexOf(`ack:${handle.jobId}`);
		const resIdx = manager.timeline.indexOf(`resolve:${handle.jobId}`);
		expect(ackIdx).toBeGreaterThan(-1);
		expect(resIdx).toBeGreaterThan(ackIdx);
		expect(manager.duplicateNativeDeliveries).toEqual([]);

		// Cancel path: acknowledgeDeliveries MUST run before onCancel.
		const order = [];
		const cancelManager = new FakeAsyncJobManager();
		const origAck = cancelManager.acknowledgeDeliveries.bind(cancelManager);
		cancelManager.acknowledgeDeliveries = (ids) => {
			order.push("ack");
			return origAck(ids);
		};
		const h2 = subSession.registerWorkerJob({
			ownerSession: { getAgentId: () => "Main", asyncJobManager: cancelManager },
			scopeId: "qa-steer-cancel",
			role: "qa",
			onCancel: () => order.push("onCancel"),
		});
		expect(cancelManager.cancel(h2.jobId, { ownerId: "Main" })).toBe(true);
		expect(order.indexOf("ack")).toBeGreaterThan(-1);
		expect(order.indexOf("ack")).toBeLessThan(order.indexOf("onCancel"));
		h2.release();
		await cancelManager.records[0].promise;
		expect(cancelManager.duplicateNativeDeliveries).toEqual([]);
	});
});

describe("sync overlay + sole wait (shared host harness)", () => {
	const TERMINAL_RESULT = Symbol.for("pi-agent-core.terminal-tool-result");
	const WAKE_PAYLOAD = "SYNC_STEER_PAYLOAD_ONLY_IN_WAKE";
	const RELAX_KEEP = "1. read, compact 1 kept";

	async function boot(harness) {
		await harness.fire("session_start", {}, harness.rootCtx);
		harness.prepareFor(harness.rootSession, harness.rootCtx);
	}

	async function engageGoal(harness, objective) {
		await harness.rootSession.goalRuntime.createGoal({ objective });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);
	}

	function gatedHarness({ onSendUserMessage = null } = {}) {
		const gates = new Map();
		let harness;
		harness = createHostHarness({
			cwd: makeTempDir(),
			onWorkerPrompt: async (subSessionObj) => {
				const id = subSessionObj.getAgentId();
				const gate = createDeferred();
				gates.set(id, gate);
				const report = await gate.promise;
				pushWorkerProse(subSessionObj, report);
				const subCtx = subSessionObj.extensionRunner.createContext();
				await harness.tools.get("yield").execute(
					`brk-${id}`,
					{ data: { marker: WAKE_PAYLOAD, report }, error: null, key: `k-${id}`, relax: RELAX_KEEP },
					undefined,
					undefined,
					subCtx,
				);
			},
			onSendUserMessage,
		});
		return { harness, gates };
	}

	async function startGatedWorker(harness, gates, name) {
		const id = `qa-${name}`;
		const res = await harness.tools.get("task").execute(
			`t-${name}`,
			{ context: "shared", async: [{ agent: "qa", name, task: `gated ${name}`, solutionSpace: "narrow" }] },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(res.isError).toBeUndefined();
		await harness.runModelCall(harness.rootSession, harness.rootCtx);
		expect(await waitUntil(() => gates.has(id))).toBe(true);
		return id;
	}

	function steersFor(harness, id) {
		return harness.steered.filter((entry) => entry.text.includes(id));
	}

	async function executeWaitBatch(harness, session, ctx, calls) {
		harness.prepareFor(session, ctx);
		const results = new Map();
		const assistantMessage = {
			role: "assistant",
			stopReason: "toolUse",
			timestamp: Date.now(),
			content: [
				{ type: "thinking", thinking: "private reasoning stays out of the count" },
				{ type: "text", text: "holding for settled work" },
				...calls.map((call) => ({ type: "toolCall", ...call })),
			],
		};
		for (const call of calls) {
			const tool = session.agent.state.tools.find((t) => t.name === call.name);
			expect(tool).toBeTruthy();
			const res = await tool.execute(call.id, call.arguments ?? {}, undefined, undefined, ctx);
			results.set(call.id, res);
			await session.agent.afterToolCall?.(
				{
					assistantMessage,
					toolCall: { id: call.id, name: call.name },
					args: call.arguments ?? {},
					result: res,
					isError: res?.isError === true,
					context: ctx,
				},
				undefined,
			);
		}
		return { results, assistantMessage };
	}

	for (const sync of [false, true]) {
		test(`Goal natural stop in ${sync ? "sync" : "MAIN"}: park, wake once, then nudge only when idle`, async () => {
			const { harness, gates } = gatedHarness();
			await boot(harness);
			await engageGoal(harness, "resume after background work");
			const ctx = harness.rootCtx;
			const station = harness.engine.station(ctx);
			const id = await startGatedWorker(harness, gates, "park");
			if (sync) expect(station.beginTask({ context: "shared", sync: { agent: "qa", task: "review", solutionSpace: "" } }, ctx).kind).toBe("sync");
			const receipt = station.projectionFor(ctx).state;
			expect(receipt).toMatchObject({ running: 1, ready: 0 });
			expect(receipt.scheduling).toContain("end your reply normally");
			expect(await harness.fire("session_stop", {}, ctx)).toBeUndefined();
			expect(station.flight.phase).toBe("parked");
			expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
			gates.get(id).resolve("PARK_REPORT");
			expect(await waitUntil(() => harness.steered.length === 1)).toBe(true);
			await harness.asyncJobManager.records[0].promise;
			expect(harness.steered[0].text).toContain("PARK_REPORT");
			expect(station.stewardMode()).toBe(sync ? "sync" : "dispatch");
			harness.rootSession._extraWakeSources = { jobs: ["native-build"] };
			expect(station.prepareReceipt(ctx).content[0].text).toContain("Background wake is armed");
			expect(await harness.fire("session_stop", {}, ctx)).toBeUndefined();
			expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
			harness.rootSession._extraWakeSources = undefined;
			const idle = await harness.fire("session_stop", {}, ctx);
			expect(idle.continue).toBe(true);
			expect(idle.additionalContext).toContain(sync ? "yield to MAIN" : "complete the Goal");
			expect(station.prepareReceipt(ctx).content[0].text).toContain(idle.additionalContext);
			expect(harness.steered).toHaveLength(1);
		});
	}

	test("ready takes priority over parking in sync even when the total count is unchanged", () => {
		const station = new StewardStation({ host: makeFakeCoreHost() });
		const first = station.beginTask({ context: "shared", async: [{ agent: "qa", task: "first", solutionSpace: "" }] });
		station.beginTask({ context: "shared", async: [{ agent: "qa", task: "second", solutionSpace: "" }] });
		station.beginTask({ context: "shared", sync: { agent: "devops", task: "apply", solutionSpace: "" } });
		const running = station.prepareReceipt({});
		expect(running.content[0].text).toContain("running: 2");
		station.settleQaResult(first.scopeId, { report: "FIRST_REPORT" });
		const ready = station.prepareReceipt({}, running).content[0].text;
		expect(ready).toContain("running: 1");
		expect(ready).toContain("ready: 1");
		expect(ready).toContain("Receive ready reports");
		expect(ready).not.toContain("Background wake is armed");
		const stop = () => station.onSessionStop({}, { officialGoalActive: true, hostAwaitingAsyncWork: true });
		expect(stop().additionalContext).toContain("FIRST_REPORT");
		expect(stop()).toBeUndefined();
		expect(station.stewardMode()).toBe("sync");
	});

	test("same-call sync+async: background report steers into sync before yield, with exactly one worker session", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		const spawnedBefore = harness.spawnedSubSessions.length;

		const res = await harness.tools.get("task").execute(
			"t-mixed-wake",
			{
				context: "shared",
				sync: { agent: "devops", name: "front", task: "foreground work", solutionSpace: "narrow" },
				async: [{ agent: "qa", name: "mixedback", task: "background work", solutionSpace: "narrow" }],
			},
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(res.isError).toBeUndefined();
		const scopeId = res.details?.result?.async?.[0]?.scope;
		expect(scopeId).toBe("qa-mixedback");
		expect(res.details?.result?.sync).toEqual({ role: "devops", sameSession: true, scope: "main" });
		expect(station.stewardMode()).toBe("sync");
		expect(station.workSummary()).toEqual({ runningCount: 1, readyCount: 0 });

		await harness.runModelCall(harness.rootSession, harness.rootCtx);
		expect(await waitUntil(() => gates.has(scopeId))).toBe(true);
		expect(harness.spawnedSubSessions).toHaveLength(spawnedBefore + 1);

		gates.get(scopeId).resolve("MIXED_WAKE_REPORT");
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		expect(steersFor(harness, scopeId)).toHaveLength(1);
		expect(harness.steered[0].opts).toEqual({ deliverAs: "steer", triggerTurn: true, attribution: "agent" });
		expect(harness.steered[0].text).toContain(scopeId);
		expect(harness.steered[0].text).toContain("MIXED_WAKE_REPORT");
		expect(harness.steered[0].text).toContain(WAKE_PAYLOAD);
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(harness.rootCtx).state.role).toBe("devops");
		expect(await waitUntil(() => station.workSummary().readyCount === 0)).toBe(true);
		await flushMicrotasks();
		expect(steersFor(harness, scopeId)).toHaveLength(1);
		expect(harness.spawnedSubSessions).toHaveLength(spawnedBefore + 1);

		const wakeMsg = { role: "user", content: [{ type: "text", text: harness.steered[0].text }], timestamp: Date.now() };
		const wire = await harness.runModelCall(harness.rootSession, harness.rootCtx, [wakeMsg]);
		const wakeIdx = wire.indexOf(wakeMsg);
		expect(wakeIdx).toBeGreaterThan(0);
		const beforeWake = wire.slice(0, wakeIdx);
		const lastReceiptIdx = beforeWake.map((m) => m.herdSkill === true).lastIndexOf(true);
		const slice = beforeWake.slice(lastReceiptIdx + 1);
		const sliceJson = JSON.stringify(slice);
		expect(sliceJson).toContain("MIXED_WAKE_REPORT");
		expect(sliceJson).not.toContain(WAKE_PAYLOAD);
		const sliceYieldCalls = slice.flatMap((m) =>
			Array.isArray(m.content) ? m.content.filter((b) => b?.type === "toolCall" && b.name === "yield") : [],
		);
		expect(sliceYieldCalls).toHaveLength(0);
		expect(station.stewardMode()).toBe("sync");
	});

	test("async settle inside sync: steer arrives before yield, role survives, delivered once, transplant has no yield call or payload duplicate", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		const scopeId = await startGatedWorker(harness, gates, "slow");
		const spawnedBefore = harness.spawnedSubSessions.length;
		const ledgerBefore = Object.keys(station.ledger.scopes).length;

		const enter = await harness.tools.get("task").execute(
			"t-sync",
			{
				context: "shared",
				sync: { agent: "devops", name: "mainline", task: "critical path edits", solutionSpace: "narrow" },
			},
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(enter.isError).toBeUndefined();
		expect(station.stewardMode()).toBe("sync");
		const projection = station.projectionFor(harness.rootCtx);
		expect(projection.state).toMatchObject({ stewardMode: "sync", role: "devops", scope: "main" });
		expect(projection.mode).toBe("DEVOPS");
		expect(projection.tools).not.toContain("task");
		expect(projection.tools).toContain("yield");
		expect(harness.spawnedSubSessions).toHaveLength(spawnedBefore);
		expect(Object.keys(station.ledger.scopes)).toHaveLength(ledgerBefore);

		gates.get(scopeId).resolve("WORKER_REPORT_MARKER");
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		expect(steersFor(harness, scopeId)).toHaveLength(1);
		expect(harness.steered[0].opts).toEqual({ deliverAs: "steer", triggerTurn: true, attribution: "agent" });
		expect(harness.steered[0].text).toContain(WAKE_PAYLOAD);
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(harness.rootCtx).state.role).toBe("devops");
		expect(await waitUntil(() => station.workSummary().readyCount === 0)).toBe(true);
		await flushMicrotasks();
		expect(steersFor(harness, scopeId)).toHaveLength(1);

		const wakeMsg = { role: "user", content: [{ type: "text", text: harness.steered[0].text }], timestamp: Date.now() };
		const wire = await harness.runModelCall(harness.rootSession, harness.rootCtx, [wakeMsg]);
		const wakeIdx = wire.indexOf(wakeMsg);
		expect(wakeIdx).toBeGreaterThan(0);
		const beforeWake = wire.slice(0, wakeIdx);
		const lastReceiptIdx = beforeWake.map((m) => m.herdSkill === true).lastIndexOf(true);
		const slice = beforeWake.slice(lastReceiptIdx + 1);
		const sliceJson = JSON.stringify(slice);
		expect(sliceJson).toContain("WORKER_REPORT_MARKER");
		expect(sliceJson).not.toContain(WAKE_PAYLOAD);
		const sliceYieldCalls = slice.flatMap((m) =>
			Array.isArray(m.content) ? m.content.filter((b) => b?.type === "toolCall" && b.name === "yield") : [],
		);
		expect(sliceYieldCalls).toHaveLength(0);
		expect(station.stewardMode()).toBe("sync");
	});

	test("coalesce race: alpha ready inside sync, sync yields, beta settles; alpha still delivered exactly once", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		await startGatedWorker(harness, gates, "alpha");
		await startGatedWorker(harness, gates, "beta");

		await harness.tools.get("task").execute(
			"t-sync-race",
			{ context: "shared", sync: { agent: "devops", task: "race critical path", solutionSpace: "narrow" } },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(station.stewardMode()).toBe("sync");

		gates.get("qa-alpha").resolve("ALPHA_REPORT");
		expect(await waitUntil(() => station.workSummary().readyCount === 1)).toBe(true);
		// Beta is still running, so the coalesce window holds the wake.
		expect(steersFor(harness, "qa-alpha")).toHaveLength(0);
		expect(station.stewardMode()).toBe("sync");

		const exit = await harness.tools.get("yield").execute(
			"y-race",
			{ data: { note: "race exit" }, error: null, key: "race", relax: RELAX_KEEP },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(exit.isError).toBeUndefined();
		expect(station.stewardMode()).toBe("dispatch");

		gates.get("qa-beta").resolve("BETA_REPORT");
		expect(await waitUntil(() => steersFor(harness, "qa-beta").length === 1)).toBe(true);
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		expect(steersFor(harness, "qa-alpha")).toHaveLength(1);
		expect(harness.steered.filter((e) => e.text.includes("ALPHA_REPORT"))).toHaveLength(1);
		expect(await waitUntil(() => station.workSummary().readyCount === 0)).toBe(true);
	});

	test("user steer during sync does not exit or reset the overlay; goal complete is refused in sync", async () => {
		const harness = createHostHarness({ cwd: makeTempDir() });
		await boot(harness);
		await engageGoal(harness, "sync steer goal");
		const station = harness.engine.station(harness.rootCtx);
		await harness.tools.get("task").execute(
			"t-sync-user",
			{ context: "shared", sync: { agent: "qa", task: "verify inline", solutionSpace: "narrow" } },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(station.stewardMode()).toBe("sync");

		await harness.fire("input", { text: "user steering: change direction", source: "user" }, harness.rootCtx);
		const userMsg = { role: "user", content: [{ type: "text", text: "user steering: change direction" }], timestamp: Date.now() };
		const wire = await harness.runModelCall(harness.rootSession, harness.rootCtx, [userMsg]);
		expect(wire.some((m) => JSON.stringify(m).includes("user steering: change direction"))).toBe(true);
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(harness.rootCtx).state.role).toBe("qa");

		const goalTool = harness.rootSession.agent.state.tools.find((t) => t.name === "goal");
		const complete = await goalTool.execute("g-complete-sync", { op: "complete" }, undefined, undefined, harness.rootCtx);
		const completeText = (complete.content ?? []).map((b) => b.text ?? "").join("\n");
		expect(complete.details?.blocked === true || /yield/i.test(completeText)).toBe(true);
		expect(harness.rootSession.goalRuntime.getState()?.goal?.status).toBe("active");
		expect(station.stewardMode()).toBe("sync");
	});

	test("sync yield contract: invalid relax keeps sync open; valid yield is local and non-terminal", async () => {
		const harness = createHostHarness({ cwd: makeTempDir() });
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		await harness.tools.get("task").execute(
			"t-sync-yield",
			{ context: "shared", sync: { agent: "devops", task: "yield contract", solutionSpace: "narrow" } },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(station.stewardMode()).toBe("sync");

		const nativeCalls = [];
		const ctxWithNative = {
			...harness.rootCtx,
			invokeTool: async (params) => {
				nativeCalls.push(params);
				return { content: [{ type: "text", text: "native yield must not run" }], isError: true };
			},
		};
		const badExit = await harness.tools.get("yield").execute(
			"y-bad",
			{ data: null, error: null, key: null, relax: "this is not a numbered entry" },
			undefined,
			undefined,
			ctxWithNative,
		);
		expect(badExit.isError).toBe(true);
		expect(station.stewardMode()).toBe("sync");

		const exit = await harness.tools.get("yield").execute(
			"y-good",
			{ data: { done: true }, error: null, key: "sync-exit", relax: RELAX_KEEP },
			undefined,
			undefined,
			ctxWithNative,
		);
		expect(exit.isError).toBeUndefined();
		expect(exit.details?.status).toBe("success");
		expect(Array.isArray(exit.details?.type) && exit.details.type.length > 0).toBe(true);
		expect(exit.details?.complete).not.toBe(true);
		expect(exit.details?.stopLoop).not.toBe(true);
		expect(exit.details?.result?.sameSession).toBe(true);
		expect(exit.details?.result?.exitedScope).toBe(true);
		expect(nativeCalls).toHaveLength(0);
		expect(station.stewardMode()).toBe("dispatch");

		const abortCount = harness.rootSession.agent.abortReasons.length;
		await harness.rootSession.agent.afterToolCall?.(
			{
				assistantMessage: {
					role: "assistant",
					content: [{ type: "toolCall", id: "y-good", name: "yield", arguments: {} }],
				},
				toolCall: { id: "y-good", name: "yield" },
				result: exit,
				isError: false,
				context: ctxWithNative,
			},
			undefined,
		);
		expect(harness.rootSession.agent.abortReasons).toHaveLength(abortCount);
		expect(harness.rootSession.agent.queueClears).toBe(0);
	});

	test("only root may dispatch: worker async/sync task refused with no spawn, root still works afterwards", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		await startGatedWorker(harness, gates, "host");
		const sub = harness.spawnedSubSessions[0].session;
		const subCtx = sub.extensionRunner.createContext();
		harness.prepareFor(sub, subCtx);
		const workerStation = harness.engine.peekStation(subCtx);
		expect(workerStation).toBeTruthy();
		expect(workerStation.stewardMode()).toBe("worker");
		const spawnedBefore = harness.spawnedSubSessions.length;

		const asyncAttempt = await harness.tools.get("task").execute(
			"t-worker-async",
			{ context: "shared", async: [{ agent: "qa", name: "nested", task: "worker must not dispatch", solutionSpace: "narrow" }] },
			undefined,
			undefined,
			subCtx,
		);
		expect(asyncAttempt.isError).toBe(true);
		const syncAttempt = await harness.tools.get("task").execute(
			"t-worker-sync",
			{ context: "shared", sync: { agent: "devops", task: "worker must not enter sync dispatch", solutionSpace: "narrow" } },
			undefined,
			undefined,
			subCtx,
		);
		expect(syncAttempt.isError).toBe(true);
		expect(harness.spawnedSubSessions).toHaveLength(spawnedBefore);
		expect(workerStation.stewardMode()).toBe("worker");
		expect(workerStation.hasDelivered()).toBe(false);

		gates.get("qa-host").resolve("HOST_REPORT");
		expect(await waitUntil(() => workerStation.hasDelivered())).toBe(true);

		expect(await waitUntil(() => station.workSummary().readyCount === 1)).toBe(true);
		expect(station.drainReadyReports()).toContain("HOST_REPORT");
		const afterId = await startGatedWorker(harness, gates, "after");
		gates.get(afterId).resolve("AFTER_REPORT");
		expect(await waitUntil(() => station.workSummary().runningCount === 0)).toBe(true);
	});

	test("user abort clears the sync overlay without a terminal abort on the owner agent", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		await startGatedWorker(harness, gates, "victim");
		await harness.tools.get("task").execute(
			"t-sync-abort",
			{ context: "shared", sync: { agent: "devops", task: "abort me", solutionSpace: "narrow" } },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(station.stewardMode()).toBe("sync");

		harness.engine.userAbort(harness.rootCtx, { reason: "Interrupted by user" });
		expect(station.stewardMode()).not.toBe("sync");
		expect(station.projectionFor(harness.rootCtx).state.stewardMode).not.toBe("sync");
		expect(harness.rootSession.agent.abortReasons).toHaveLength(0);

		gates.get("qa-victim").resolve("never");
		await flushMicrotasks(12);
	});

	test("sole wait with running work: terminal abort once, agent_end (no session_stop) parks, settle wakes once", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		const scopeId = await startGatedWorker(harness, gates, "sole");

		const rawBefore = harness.waitStats.rawCalls;
		const { results, assistantMessage } = await executeWaitBatch(harness, harness.rootSession, harness.rootCtx, [
			{ id: "w-sole", name: "wait", arguments: {} },
		]);
		const waitRes = results.get("w-sole");
		expect(waitRes.isError).toBeUndefined();
		expect(waitRes.details?.noOp).toBe(true);
		expect(waitRes.details?.tool).toBe("wait");
		expect(waitRes.details?.stopLoop).not.toBe(true);
		expect((waitRes.content ?? []).map((b) => b.text ?? "").join("\n")).toBe(WAIT_NOOP_TEXT);
		expect(harness.waitStats.rawCalls).toBe(rawBefore);
		expect(harness.rootSession.agent.abortReasons).toEqual([TERMINAL_RESULT]);
		expect(harness.rootSession.agent.queueClears).toBe(0);
		expect(harness.rootSession.sessionAborts).toHaveLength(0);
		expect(station.workSummary()).toEqual({ runningCount: 1, readyCount: 0 });

		await harness.fire("agent_end", { messages: [assistantMessage] }, harness.rootCtx);
		expect(station.flight.phase).toBe("parked");
		expect(station.workSummary().runningCount).toBe(1);

		gates.get(scopeId).resolve("SOLE_REPORT");
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		expect(steersFor(harness, scopeId)).toHaveLength(1);
		expect(harness.rootSession.agent.abortReasons).toEqual([TERMINAL_RESULT]);
	});

	test("sole wait with a ready report: agent_end wakes and drains it exactly once (no stranded ready)", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		const scopeId = await startGatedWorker(harness, gates, "ready");
		gates.get(scopeId).resolve("READY_REPORT");
		expect(await waitUntil(() => station.workSummary().readyCount === 1)).toBe(true);
		expect(harness.steered).toHaveLength(0);

		const { assistantMessage } = await executeWaitBatch(harness, harness.rootSession, harness.rootCtx, [
			{ id: "w-ready", name: "wait", arguments: {} },
		]);
		expect(harness.rootSession.agent.abortReasons).toEqual([TERMINAL_RESULT]);
		await harness.fire("agent_end", { messages: [assistantMessage] }, harness.rootCtx);
		expect(await waitUntil(() => harness.steered.length >= 1)).toBe(true);
		expect(steersFor(harness, scopeId)).toHaveLength(1);
		expect(await waitUntil(() => station.workSummary().readyCount === 0)).toBe(true);
	});

	test("sole wait with active goal and no background work: continuation guard stays open", async () => {
		const harness = createHostHarness({ cwd: makeTempDir() });
		await boot(harness);
		await engageGoal(harness, "keep working please");
		const station = harness.engine.station(harness.rootCtx);
		expect(station.shouldSuppressGoalContinuation()).toBe(false);

		const { assistantMessage } = await executeWaitBatch(harness, harness.rootSession, harness.rootCtx, [
			{ id: "w-goal", name: "wait", arguments: {} },
		]);
		expect(harness.rootSession.agent.abortReasons).toEqual([TERMINAL_RESULT]);
		await harness.fire("agent_end", { messages: [assistantMessage] }, harness.rootCtx);
		expect(station.flight.phase).not.toBe("parked");
		expect(station.shouldSuppressGoalContinuation()).toBe(false);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("keep working please");
	});

	test("mixed wait+read batch: no terminal abort and no premature park", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		const scopeId = await startGatedWorker(harness, gates, "mixed");

		const { results } = await executeWaitBatch(harness, harness.rootSession, harness.rootCtx, [
			{ id: "w-mixed", name: "wait", arguments: {} },
			{ id: "r-mixed", name: "read", arguments: { path: "x.txt" } },
		]);
		expect(results.get("w-mixed")?.details?.noOp).toBe(true);
		expect(results.get("w-mixed")?.details?.stopLoop).not.toBe(true);
		expect(harness.rootSession.agent.abortReasons).toHaveLength(0);
		expect(station.flight.phase).not.toBe("parked");

		gates.get(scopeId).resolve("MIXED_REPORT");
		expect(await waitUntil(() => station.workSummary().runningCount === 0, 900)).toBe(true);
	});

	test("worker sole wait: terminal result on the worker only; wait is not a delivery and does not touch the owner", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		await startGatedWorker(harness, gates, "wsole");
		const sub = harness.spawnedSubSessions[0].session;
		const subCtx = sub.extensionRunner.createContext();
		harness.prepareFor(sub, subCtx);
		const workerStation = harness.engine.peekStation(subCtx);

		const rawBefore = harness.waitStats.rawCalls;
		const { results, assistantMessage } = await executeWaitBatch(harness, sub, subCtx, [
			{ id: "w-worker-sole", name: "wait", arguments: {} },
		]);
		expect(results.get("w-worker-sole")?.details?.noOp).toBe(true);
		expect(harness.waitStats.rawCalls).toBe(rawBefore);
		expect(sub.agent.abortReasons).toEqual([TERMINAL_RESULT]);
		expect(harness.rootSession.agent.abortReasons).toHaveLength(0);
		expect(workerStation.hasDelivered()).toBe(false);
		await harness.fire("agent_end", { messages: [assistantMessage] }, subCtx);
		expect(workerStation.hasDelivered()).toBe(false);

		gates.get("qa-wsole").resolve("WSOLE_REPORT");
		expect(await waitUntil(() => workerStation.hasDelivered())).toBe(true);
	});

	test("sync sole wait: reply ends naturally but the sync overlay survives (wait is not yield)", async () => {
		const harness = createHostHarness({ cwd: makeTempDir() });
		await boot(harness);
		await engageGoal(harness, "sync wait goal");
		const station = harness.engine.station(harness.rootCtx);
		await harness.tools.get("task").execute(
			"t-sync-wait",
			{ context: "shared", sync: { agent: "devops", task: "wait inside sync", solutionSpace: "narrow" } },
			undefined,
			undefined,
			harness.rootCtx,
		);
		expect(station.stewardMode()).toBe("sync");

		const { assistantMessage } = await executeWaitBatch(harness, harness.rootSession, harness.rootCtx, [
			{ id: "w-sync", name: "wait", arguments: {} },
		]);
		expect(harness.rootSession.agent.abortReasons).toEqual([TERMINAL_RESULT]);
		await harness.fire("agent_end", { messages: [assistantMessage] }, harness.rootCtx);
		expect(station.stewardMode()).toBe("sync");
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();
	});
});
