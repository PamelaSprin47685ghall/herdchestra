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

const BACKGROUND_SYNC = Object.freeze({
	agent: "devops",
	name: "mainline",
	task: "foreground work",
	solutionSpace: "narrow",
});

function withRequiredSync(args) {
	if (Object.hasOwn(args, "sync")) return args;
	return { ...args, sync: { ...BACKGROUND_SYNC } };
}

function beginBackground(station, args, ctx = {}, options = {}) {
	const verdict = station.beginTask(withRequiredSync(args), ctx, options);
	if (verdict.kind === "mixed") station.commitYield({ data: {} }, ctx);
	return verdict;
}

async function dispatchBackground(harness, callId, args) {
	const res = await harness.tools
		.get("task")
		.execute(callId, withRequiredSync(args), undefined, undefined, harness.rootCtx);
	if (!res.isError) {
		const station = harness.engine.station(harness.rootCtx);
		if (station.stewardMode() === "sync") station.commitYield({ data: {} }, harness.rootCtx);
	}
	return res;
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
	constructor(cwd, sessionFile = null, parentSession = null) {
		this.cwd = cwd;
		this.sessionFile = sessionFile;
		this.parentSession = parentSession;
		this.sessionId = `sess-${Math.random().toString(36).slice(2, 8)}`;
		this.entries = [];
		this.leafId = null;
		this.seq = 0;
		if (sessionFile) {
			fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
			fs.writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: this.sessionId, cwd, ...(parentSession ? { parentSession } : {}) })}\n`,
				"utf8",
			);
		}
	}

	static async open(file, _a, _b, opts = {}) {
		return new FakeSessionManager(opts.initialCwd ?? process.cwd(), file, opts.parentSession ?? null);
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
		return {
			id: this.sessionId,
			cwd: this.cwd,
			...(this.parentSession ? { parentSession: this.parentSession } : {}),
		};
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
		if (this.sessionFile) {
			fs.appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
		}
		return id;
	}
	appendCustomEntry(customType, data) {
		this.seq += 1;
		const id = `c-${this.seq}`;
		const entry = { type: "custom", id, parentId: this.leafId, customType, data };
		this.entries.push(entry);
		this.leafId = id;
		if (this.sessionFile) {
			fs.appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`, "utf8");
		}
		return id;
	}
	close() {}
}

function createHostHarness({
	cwd,
	sessionFile = null,
	asyncJobManager = new FakeAsyncJobManager(),
	onWorkerPrompt = null,
	onSendUserMessage = null,
} = {}) {
	const hooks = new Map();
	const tools = new Map();
	const steered = [];
	const spawnedSubSessions = [];
	const activeChildAborts = new Set();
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
			this.settings = { setOverride: () => {}, get: () => ["interactive"], writeValue: () => {} };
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
				promptCacheKey: undefined,
				wireTools: undefined,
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
				setWireTools: (wire) => {
					this.agent.wireTools = wire;
				},
				abort: (reason) => {
					this.agent.abortReasons.push(reason);
					this.agent.isAborting = true;
				},
				clearAllQueues: () => {
					this.agent.queueClears += 1;
				},
			};
			this.adoptWireTools = (wire) => {
				this.agent.wireTools = wire;
			};
			this.goalRuntime = new PrivateGoalRuntime();
			this.extensionRunner = {
				createContext: (extra = {}) => ({
					session: this,
					sessionManager: this.sessionManager,
					agent: { id: agentId, kind: isSub ? "sub" : "main", depth: isSub ? 1 : 0 },
					model: this.model,
					hasUI: !isSub,
					ui: {
						setWidget: () => {},
						notify: () => {},
					},
					...extra,
				}),
			};
		}

		get wakeSources() {
			if (this._extraWakeSources !== undefined) return this._extraWakeSources;
			const jobs = this.asyncJobManager?.getRunningJobs?.({ ownerId: this.getAgentId() }) ?? [];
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
			this.onAbortChildren?.();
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

	const rootManager = new FakeSessionManager(cwd, sessionFile);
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

	const invokeOfficialTask = async (params) => {
		const items = Array.isArray(params?.tasks) ? params.tasks : [params];
		const spawned = [];
		for (const item of items) {
			const agentId = item.name;
			const parentFile = rootManager.getSessionFile();
			const subFile = parentFile
				? path.join(path.dirname(parentFile), path.basename(parentFile, ".jsonl"), `${agentId}.jsonl`)
				: null;
			const subManager = subFile
				? await FakeSessionManager.open(subFile, undefined, undefined, { parentSession: parentFile })
				: FakeSessionManager.inMemory(cwd);
			const childTools = [...makeBaseTools().filter((t) => t.name !== "todo"), ...tools.values()];
			const sub = new HarnessAgentSession({
				agentId,
				sessionManager: subManager,
				toolList: childTools,
				isSub: true,
			});
			spawned.push(agentId);
			spawnedSubSessions.push({ session: sub, config: { agentId, sessionManager: subManager } });
			asyncJobManager?.register?.(
				"task",
				agentId,
				async ({ signal }) => {
					const cancel = () => {
						sub.cancelled = true;
						sub.agent.isAborting = true;
						sub.onCancelTest?.();
					};
					activeChildAborts.add(cancel);
					signal?.addEventListener?.("abort", cancel, { once: true });
					try {
						const subCtx = {
							...sub.extensionRunner.createContext(),
							invokeTool: async (yieldParams) => ({
								content: [{ type: "text", text: "Yielded" }],
								details: {
									status: yieldParams?.error ? "aborted" : "success",
									...(yieldParams?.data !== undefined ? { data: yieldParams.data } : {}),
									...(yieldParams?.error !== undefined ? { error: yieldParams.error } : {}),
								},
							}),
						};
						sub._testCtx = subCtx;
						await fire("session_start", {}, subCtx);
						const beforeRes = await fire("before_agent_start", { systemPrompt: [...sub.systemPrompt] }, subCtx);
						if (Array.isArray(beforeRes?.systemPrompt)) {
							sub.systemPrompt = beforeRes.systemPrompt;
							sub.agent.state.systemPrompt = beforeRes.systemPrompt;
						}
						if (typeof onWorkerPrompt === "function") {
							await onWorkerPrompt(sub, item.task, subCtx);
						}
						await fire("session_shutdown", {}, subCtx);
					} finally {
						activeChildAborts.delete(cancel);
						await sub.dispose();
					}
				},
				{ id: agentId, ownerId: "Main", agentId },
			);
		}
		return {
			content: [{ type: "text", text: `Spawned ${spawned.length} background task(s).` }],
			details: { async: { state: "running", jobId: spawned[0], type: "task" } },
		};
	};

	const rootCtx = {
		...rootSession.extensionRunner.createContext(),
		invokeTool: invokeOfficialTask,
	};
	rootSession.onAbortChildren = () => {
		for (const cancel of activeChildAborts) cancel();
	};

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
				expectedAction: "park",
				expectedPhase: "parked",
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

		// Engaged outer Steward with zero background work -> yield outside sync is a local no-op and MUST NOT suppress.
		const noScope = station.commitBreak({});
		expect(noScope.ok).toBe(true);
		expect(noScope.exitedScope).toBe(false);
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
		// The required sync role yields back to MAIN immediately; the background worker keeps running.
		const a1 = beginBackground(station, { context: "shared", async: [{ agent: "qa", name: "one", task: "check 1", solutionSpace: "" }] });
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
		const started = beginBackground(station, { context: "shared", async: [{ agent: "scout", name: "recon", task: "recon", solutionSpace: "" }] });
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
		const started = beginBackground(dispatchStation, { context: "shared", async: [{ agent: "qa", task: "bg qa", solutionSpace: "" }] });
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
		const qa = beginBackground(readyStation, { context: "shared", async: [{ agent: "qa", task: "fast qa", solutionSpace: "" }] });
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
		const qFast = beginBackground(dupStation, { context: "shared", async: [{ agent: "qa", name: "fast", task: "fast qa", solutionSpace: "" }] });
		beginBackground(dupStation, { context: "shared", async: [{ agent: "qa", name: "slow", task: "slow qa", solutionSpace: "" }] });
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

describe("R5–R8 — Official TaskTool delegation & Goal suppression matrix", () => {
	test("official TaskTool async job suppresses goal continuation while running, parks goal(complete), and restores continuation once settled", async () => {
		const dir = makeTempDir();
		const sessionFile = path.join(dir, "sessions", "main.jsonl");
		const workerFinishGate = createDeferred();

		const harness = createHostHarness({
			cwd: dir,
			sessionFile,
			onWorkerPrompt: async (subSessionObj, _task, subCtx) => {
				await workerFinishGate.promise;
				pushWorkerProse(subSessionObj, "QA_ADVERSARIAL_REPORT");
				await harness.tools
					.get("yield")
					.execute("qa-brk-1", { data: { ok: true } }, undefined, undefined, subCtx);
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		harness.prepareFor(harness.rootSession, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Verify background goal suppression" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Verify background goal suppression");

		const startRes = await dispatchBackground(harness, "t-gap", {
			context: "shared",
			async: [{ agent: "qa", name: "slow", task: "Run adversarial checks", solutionSpace: "" }],
		});
		expect(startRes.isError).toBeUndefined();
		expect(harness.asyncJobManager.records).toHaveLength(1);
		expect(harness.rootSession.wakeSources?.jobs).toEqual(["qa-slow"]);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// Capture fork prefix for the delegated child via the parent's before-model-call hook.
		await harness.runModelCall(harness.rootSession, harness.rootCtx);

		// Host awaits official async work: session_stop must not trigger a continuation nudge.
		const stopRes = await harness.fire("session_stop", { hostAwaitingAsyncWork: true }, harness.rootCtx);
		expect(stopRes).toBeUndefined();
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		// goal(complete) parks instead of closing the Goal while official background work runs.
		const goalTool = harness.rootSession.agent.state.tools.find((t) => t.name === "goal");
		const parkRes = await goalTool.execute("g-park", { op: "complete" }, undefined, undefined, harness.rootCtx);
		expect(parkRes.details?.stewardPark).toBe(true);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		workerFinishGate.resolve();
		await harness.asyncJobManager.records[0].promise;
		await flushMicrotasks();

		expect(harness.asyncJobManager.records[0].status).toBe("completed");
		expect(harness.rootSession.wakeSources).toBeUndefined();
		// Simulate the host wake turn (async-result follow-up) starting a new Steward turn.
		await harness.fire("before_agent_start", { systemPrompt: [...harness.rootSession.systemPrompt] }, harness.rootCtx);
		expect(harness.engine.station(harness.rootCtx).shouldSuppressGoalContinuation()).toBe(false);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Verify background goal suppression");
	});

	test("USER_ABORT aborts running official child jobs and restores Goal continuation", async () => {
		const dir = makeTempDir();
		const workerGate = createDeferred();
		let abortedInChild = false;
		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				if (subSessionObj.cancelled || subSessionObj.agent.isAborting) {
					abortedInChild = true;
					return;
				}
				await new Promise((resolve) => {
					subSessionObj.onCancelTest = () => {
						abortedInChild = true;
						resolve();
					};
				});
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "Abort test" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		await dispatchBackground(harness, "ua-1", {
			context: "shared",
			async: [{ agent: "qa", name: "one", task: "bg 1", solutionSpace: "" }],
		});
		await harness.runModelCall(harness.rootSession, harness.rootCtx);
		expect(await waitUntil(() => harness.spawnedSubSessions.length === 1)).toBe(true);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		harness.rootSession.abort({ reason: "Interrupted by user" });
		await harness.asyncJobManager.records[0].promise;
		await flushMicrotasks();
		expect(abortedInChild).toBe(true);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Abort test");
	});

	test("session_clear resets station and restores fresh Goal continuation", async () => {
		const dir = makeTempDir();
		const gate = createDeferred();
		const harness = createHostHarness({
			cwd: dir,
			onWorkerPrompt: async (subSessionObj) => {
				if (subSessionObj.cancelled || subSessionObj.agent.isAborting) return;
				await new Promise((resolve) => {
					subSessionObj.onCancelTest = () => resolve();
				});
			},
		});

		await harness.fire("session_start", {}, harness.rootCtx);
		await harness.rootSession.goalRuntime.createGoal({ objective: "First session goal" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);

		await dispatchBackground(harness, "sw-1", {
			context: "shared",
			async: [{ agent: "qa", name: "old", task: "old task", solutionSpace: "" }],
		});
		await harness.runModelCall(harness.rootSession, harness.rootCtx);
		expect(await waitUntil(() => harness.spawnedSubSessions.length === 1)).toBe(true);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toBeUndefined();

		await harness.fire("session_clear", { reason: "clear" }, harness.rootCtx);
		harness.asyncJobManager.cancel("qa-old", { ownerId: "Main" });
		await harness.asyncJobManager.records[0].promise;
		await flushMicrotasks();

		await harness.rootSession.goalRuntime.createGoal({ objective: "Fresh goal after clear" });
		await harness.fire(
			"goal_updated",
			{ goal: harness.rootSession.goalRuntime.getState().goal, state: harness.rootSession.goalRuntime.getState() },
			harness.rootCtx,
		);
		expect(harness.rootSession.goalRuntime.buildContinuationPrompt()).toContain("Fresh goal after clear");
	});
});

describe("sync overlay + sole wait (shared host harness)", () => {
	const TERMINAL_RESULT = Symbol.for("pi-agent-core.terminal-tool-result");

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

	function gatedHarness() {
		const gates = new Map();
		let harness;
		harness = createHostHarness({
			cwd: makeTempDir(),
			onWorkerPrompt: async (subSessionObj, _task, subCtx) => {
				const id = subSessionObj.getAgentId();
				const gate = createDeferred();
				gates.set(id, gate);
				const report = await gate.promise;
				pushWorkerProse(subSessionObj, report);
				await harness.tools
					.get("yield")
					.execute(`brk-${id}`, { data: { report }, error: null }, undefined, undefined, subCtx);
			},
		});
		return { harness, gates };
	}

	async function startGatedWorker(harness, gates, name) {
		const id = `qa-${name}`;
		const res = await dispatchBackground(harness, `t-${name}`, {
			context: "shared",
			async: [{ agent: "qa", name, task: `gated ${name}`, solutionSpace: "narrow" }],
		});
		expect(res.isError).toBeUndefined();
		await harness.runModelCall(harness.rootSession, harness.rootCtx);
		expect(await waitUntil(() => gates.has(id))).toBe(true);
		return id;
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

	test("same-call sync+async: background worker settles via official TaskTool while sync overlay stays open", async () => {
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
		expect(station.workSummary()).toEqual({ runningCount: 0, readyCount: 0 });

		await harness.runModelCall(harness.rootSession, harness.rootCtx);
		expect(await waitUntil(() => gates.has(scopeId))).toBe(true);
		expect(harness.spawnedSubSessions).toHaveLength(spawnedBefore + 1);

		gates.get(scopeId).resolve("MIXED_WAKE_REPORT");
		await harness.asyncJobManager.records[0].promise;
		await flushMicrotasks();
		expect(station.stewardMode()).toBe("sync");
		expect(station.projectionFor(harness.rootCtx).state.role).toBe("devops");
		expect(harness.spawnedSubSessions).toHaveLength(spawnedBefore + 1);
	});

	test("user steer during sync does not exit or reset the overlay; goal complete is refused in sync", async () => {
		const harness = createHostHarness({ cwd: makeTempDir() });
		await boot(harness);
		await engageGoal(harness, "sync steer goal");
		const station = harness.engine.station(harness.rootCtx);
		await harness.tools.get("task").execute(
			"t-sync-user",
			{ context: "shared", sync: { agent: "qa", task: "verify inline", solutionSpace: "narrow" }, async: [] },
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

	test("sync yield contract: invalid yield input keeps sync open; valid yield is local and non-terminal", async () => {
		const harness = createHostHarness({ cwd: makeTempDir() });
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		await harness.tools.get("task").execute(
			"t-sync-yield",
			{ context: "shared", sync: { agent: "devops", task: "yield contract", solutionSpace: "narrow" }, async: [] },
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
			{ error: 42 },
			undefined,
			undefined,
			ctxWithNative,
		);
		expect(badExit.isError).toBe(true);
		expect(badExit.details?.code).toBe("INVALID_YIELD");
		expect(station.stewardMode()).toBe("sync");

		const exit = await harness.tools.get("yield").execute(
			"y-good",
			{ data: { done: true }, error: null },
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

	test("only root may dispatch: official TaskTool child context task refused, root still works afterwards", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		await startGatedWorker(harness, gates, "host");
		const sub = harness.spawnedSubSessions[0].session;
		const subCtx = sub._testCtx ?? sub.extensionRunner.createContext();
		harness.prepareFor(sub, subCtx);
		const workerStation = harness.engine.peekStation(subCtx);
		expect(workerStation).toBeTruthy();
		expect(workerStation.stewardMode()).toBe("worker");
		const spawnedBefore = harness.spawnedSubSessions.length;

		const asyncAttempt = await harness.tools.get("task").execute(
			"t-worker-async",
			{ context: "shared", sync: { ...BACKGROUND_SYNC }, async: [{ agent: "qa", name: "nested", task: "worker must not dispatch", solutionSpace: "narrow" }] },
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
		await harness.asyncJobManager.records[0].promise;

		const afterId = await startGatedWorker(harness, gates, "after");
		gates.get(afterId).resolve("AFTER_REPORT");
		await harness.asyncJobManager.records[1].promise;
	});

	test("user abort clears the sync overlay without a terminal abort on the owner agent", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const station = harness.engine.station(harness.rootCtx);
		await startGatedWorker(harness, gates, "victim");
		await harness.tools.get("task").execute(
			"t-sync-abort",
			{ context: "shared", sync: { agent: "devops", task: "abort me", solutionSpace: "narrow" }, async: [] },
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

	test("sole wait with running official async work: terminal abort once without clearing queues", async () => {
		const { harness, gates } = gatedHarness();
		await boot(harness);
		const scopeId = await startGatedWorker(harness, gates, "sole");

		const rawBefore = harness.waitStats.rawCalls;
		const { results } = await executeWaitBatch(harness, harness.rootSession, harness.rootCtx, [
			{ id: "w-sole", name: "wait", arguments: {} },
		]);
		const waitRes = results.get("w-sole");
		expect(waitRes.isError).toBeUndefined();
		expect(waitRes.details?.noOp).toBe(true);
		expect(waitRes.details?.tool).toBe("wait");
		expect(waitRes.details?.stopLoop).not.toBe(true);
		expect(waitRes.content?.[0]?.text).toBe(WAIT_NOOP_TEXT);
		expect(harness.waitStats.rawCalls).toBe(rawBefore);
		expect(harness.rootSession.agent.abortReasons).toEqual([TERMINAL_RESULT]);
		expect(harness.rootSession.agent.queueClears).toBe(0);
		expect(harness.rootSession.sessionAborts).toHaveLength(0);

		gates.get(scopeId).resolve("SOLE_REPORT");
		await harness.asyncJobManager.records[0].promise;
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
		await harness.asyncJobManager.records[0].promise;
	});

	test("sync sole wait: reply ends naturally but the sync overlay survives (wait is not yield)", async () => {
		const harness = createHostHarness({ cwd: makeTempDir() });
		await boot(harness);
		await engageGoal(harness, "sync wait goal");
		const station = harness.engine.station(harness.rootCtx);
		await harness.tools.get("task").execute(
			"t-sync-wait",
			{ context: "shared", sync: { agent: "devops", task: "wait inside sync", solutionSpace: "narrow" }, async: [] },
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

