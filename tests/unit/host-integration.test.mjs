import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activate } from "../../src/host/main.mjs";
import { createToolGateway } from "../../src/host/tool-gateway.mjs";

const tempDirs = [];

function makeTempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdchestra-e2e-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

/** Minimal disk-backed fake SessionManager matching omp's real surface. */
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
		return "demo 01: refactor";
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

function createFakeHost({ cwd, sessionFile = null, onQaPrompt = null } = {}) {
	const hooks = new Map();
	const tools = new Map();
	const commands = new Map();
	const emittedEvents = [];
	const steered = [];
	const widgetWrites = [];
	const notices = [];
	const spawnedSubSessions = [];

	class FakeAgentSession {
		constructor({ agentId = "Main", sessionManager, toolList, isSub = false }) {
			this.sessionManager = sessionManager;
			this.sessionId = sessionManager.getSessionId();
			this.cwd = cwd;
			this.model = { api: "openai-completions", provider: "fake", id: "fake-model", baseUrl: "http://127.0.0.1" };
			this.modelRegistry = { authStorage: {} };
			this.settings = { setOverride: () => {}, get: () => ["interactive"] };
			this.costGate = {};
			this.systemPrompt = ["System base"];
			this.preparedExtensions = [{ id: "herdchestra" }];
			this.isStreaming = false;
			this.disposed = false;
			this.beforeModelCallHooks = [];
			this.subscribers = new Set();
			this.asyncJobManager = {
				jobs: [],
				register: (type, label, run, opts) => {
					const rec = { type, label, opts, done: false };
					this.asyncJobManager.jobs.push(rec);
					Promise.resolve(run({ jobId: opts?.id ?? label })).finally(() => {
						rec.done = true;
					});
					return opts?.id ?? label;
				},
				acknowledgeDeliveries: () => {},
			};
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
				addBeforeModelCallHook: (fn) => {
					this.beforeModelCallHooks.push(fn);
					return () => {
						const idx = this.beforeModelCallHooks.indexOf(fn);
						if (idx >= 0) this.beforeModelCallHooks.splice(idx, 1);
					};
				},
				abort: () => {
					this.agent.isAborting = true;
				},
				clearAllQueues: () => {},
			};
			this.goalRuntime = {
				state: null,
				getState: () => this.goalRuntime.state,
				createGoal: async ({ objective }) => {
					this.goalRuntime.state = { enabled: true, goal: { id: "g-1", objective, status: "active" } };
				},
				completeGoalFromTool: async () => {
					this.goalRuntime.state = {
						enabled: false,
						goal: { ...(this.goalRuntime.state?.goal ?? {}), status: "complete" },
					};
					return { goal: this.goalRuntime.state.goal };
				},
				pauseGoal: async () => {
					this.goalRuntime.state.goal.status = "paused";
				},
				resumeGoal: async () => {
					this.goalRuntime.state.goal.status = "active";
				},
				dropGoal: async () => {
					this.goalRuntime.state = null;
				},
			};
			this.extensionRunner = {
				createContext: () => ({
					session: this,
					sessionManager: this.sessionManager,
					agent: { id: agentId, kind: isSub ? "sub" : "main", depth: isSub ? 1 : 0 },
					model: this.model,
					hasUI: !isSub,
					ui: {
						setWidget: (name, lines) => widgetWrites.push({ name, lines }),
						notify: (msg, level) => notices.push({ msg, level }),
					},
				}),
			};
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
			if (this.agent.kind === "sub" && typeof onQaPrompt === "function") {
				await onQaPrompt(this, text);
			} else {
				steered.push(text);
			}
		}
		sendUserMessage(text) {
			steered.push(text);
		}
		abort() {
			this.agent.isAborting = true;
		}
		async dispose() {
			this.disposed = true;
		}
	}

	const writeSpy = [];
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
			execute: async (_id, args) => {
				writeSpy.push(args);
				return { content: [{ type: "text", text: `wrote:${args?.path}` }] };
			},
		},
		{
			name: "goal",
			description: "Native goal tool",
			parameters: { type: "object" },
			execute: async (_id, args) => ({ content: [{ type: "text", text: `native-goal:${args?.op}` }] }),
		},
	];

	const rootManager = new FakeSessionManager(cwd, sessionFile);
	const rootTools = makeBaseTools();
	const rootSession = new FakeAgentSession({
		agentId: "Main",
		sessionManager: rootManager,
		toolList: rootTools,
		isSub: false,
	});

	const pi = {
		events: {
			emit: (channel, payload) => emittedEvents.push({ channel, payload }),
		},
		pi: {
			AgentSession: FakeAgentSession,
			SessionManager: FakeSessionManager,
			TASK_SUBAGENT_LIFECYCLE_CHANNEL: "task:subagent:lifecycle",
			TASK_SUBAGENT_PROGRESS_CHANNEL: "task:subagent:progress",
			createAgentSession: async (config) => {
				const childTools = [...makeBaseTools(), ...tools.values()];
				const sub = new FakeAgentSession({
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
		registerCommand: (name, def) => commands.set(name, def),
		sendUserMessage: (text) => steered.push(text),
	};

	const fire = async (eventName, eventPayload, ctx) => {
		let last;
		for (const handler of hooks.get(eventName) ?? []) {
			const res = await handler(eventPayload, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};

	const runModelCall = async (session, ctx, extraPending = []) => {
		const modelCtx = { messages: [...session.agent.state.messages, ...extraPending] };
		for (const hook of session.beforeModelCallHooks) {
			await hook(undefined, modelCtx);
		}
		const transformed = await fire("context", { messages: modelCtx.messages }, ctx);
		return transformed?.messages ?? modelCtx.messages;
	};

	return {
		pi,
		rootSession,
		rootCtx: rootSession.extensionRunner.createContext(),
		tools,
		commands,
		fire,
		runModelCall,
		writeSpy,
		steered,
		emittedEvents,
		widgetWrites,
		notices,
		spawnedSubSessions,
	};
}

describe("activate(pi) end-to-end host integration", () => {
	test("native mode is completely transparent and model self-goal keeps native mode", async () => {
		const dir = makeTempDir();
		const host = createFakeHost({ cwd: dir });
		const engine = activate(host.pi);

		await host.fire("session_start", {}, host.rootCtx);
		const station = engine.station(host.rootCtx);
		expect(station.stewardMode()).toBe("native");

		// Direct write succeeds in native mode without Steward interference.
		const writeTool = host.rootSession.agent.state.tools.find((t) => t.name === "write");
		const res = await writeTool.execute("w1", { path: "a.txt" }, undefined, undefined, host.rootCtx);
		expect(res.isError).toBeUndefined();
		expect(host.writeSpy).toHaveLength(1);

		// Model self-created goal stays native.
		const goalTool = host.rootSession.agent.state.tools.find((t) => t.name === "goal");
		await goalTool.execute("g1", { op: "create", objective: "self goal" }, undefined, undefined, host.rootCtx);
		await host.fire("goal_updated", { goal: { id: "g-self", status: "active" }, state: { enabled: true } }, host.rootCtx);
		expect(station.stewardMode()).toBe("native");
	});

	test("full waterfall: disk-backed lazy prefix isolation, zero copied parent history in child JSONL, DevOps green, QA break wake, telemetry, and status Σ", async () => {
		const dir = makeTempDir();
		const parentFile = path.join(dir, "sessions", "main.jsonl");
		let childWireMessages = null;

		const host = createFakeHost({
			cwd: dir,
			sessionFile: parentFile,
			onQaPrompt: async (subSession, birthText) => {
				const subCtx = subSession.extensionRunner.createContext();
				const userMsg = { role: "user", content: [{ type: "text", text: birthText }], timestamp: Date.now() };
				// Run QA's beforeModelCall + context hooks just like omp's agent-loop!
				childWireMessages = await host.runModelCall(subSession, subCtx, [userMsg]);
				subSession.sessionManager.appendMessage(userMsg);
				subSession.agent.state.messages.push(userMsg);

				// Child produces multi-turn prose + thinking before calling break.
				const childAssistant1 = {
					role: "assistant",
					stopReason: "toolUse",
					timestamp: 201,
					content: [
						{ type: "thinking", thinking: "CHILD-THINKING-HIDDEN" },
						{ type: "text", text: "CHILD-PROSE-TURN-1: checked boundary invariants." },
					],
				};
				const childAssistant2 = {
					role: "assistant",
					stopReason: "stop",
					timestamp: 202,
					content: [{ type: "text", text: "CHILD-PROSE-TURN-2: all edge cases verified." }],
					usage: { input: 500, cacheRead: 400, output: 100, cost: 0.05 },
				};
				subSession.sessionManager.appendMessage(childAssistant1);
				subSession.agent.state.messages.push(childAssistant1);

				// Record QA assistant usage before persisting turn 2 (matching omp's real
				// message_end -> appendMessage order so status Σ does not double-count).
				await host.fire(
					"message_end",
					{
						message: childAssistant2,
					},
					subCtx,
				);
				subSession.sessionManager.appendMessage(childAssistant2);
				subSession.agent.state.messages.push(childAssistant2);

				// QA completes by calling yield after stating its report in prose.
				const breakTool = host.tools.get("yield");
				await breakTool.execute("qa-brk", { data: null, error: null, key: null, relax: "1. read, FULL" }, undefined, undefined, subCtx);
			},
		});

		const engine = activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);

		// Seed parent conversation on disk (including parent assistant prose that must NEVER appear in QA's report!).
		const parentSeed = { role: "user", content: [{ type: "text", text: "PARENT-UNIQUE-SECRET-HISTORY" }], timestamp: 1 };
		const parentAssistant = {
			role: "assistant",
			stopReason: "stop",
			timestamp: 2,
			content: [{ type: "text", text: "PARENT-ASSISTANT-PROSE-MUST-NOT-LEAK" }],
		};
		host.rootSession.sessionManager.appendMessage(parentSeed);
		host.rootSession.agent.state.messages.push(parentSeed);
		host.rootSession.sessionManager.appendMessage(parentAssistant);
		host.rootSession.agent.state.messages.push(parentAssistant);

		// Engage Steward via user /goal update.
		await host.fire("goal_updated", { goal: { id: "g-user", status: "active" }, state: { enabled: true } }, host.rootCtx);
		expect(engine.station(host.rootCtx).stewardMode()).toBe("dispatch");

		// Outer Steward write is optimistically allowed and the result reminds the model not to repeat it.
		const writeTool = host.rootSession.agent.state.tools.find((t) => t.name === "write");
		const warnedWrite = await writeTool.execute("w-bad", { path: "x.txt" }, undefined, undefined, host.rootCtx);
		expect(warnedWrite.isError).toBeUndefined();
		expect(host.writeSpy).toHaveLength(1);
		expect(warnedWrite.content.some((b) => b.text.includes("wrote:x.txt"))).toBe(true);
		expect(warnedWrite.content.some((b) => b.text.includes("Role reminder") && b.text.includes('"write"'))).toBe(true);
		expect(warnedWrite.content.some((b) => b.text.includes("do not use") && b.text.includes("next time"))).toBe(true);

		const readTool = host.rootSession.agent.state.tools.find((t) => t.name === "read");
		const warnedRead = await readTool.execute("r-out", { path: "x.txt" }, undefined, undefined, host.rootCtx);
		expect(warnedRead.content.some((b) => b.text.includes("Outside a scope"))).toBe(true);

		// Dispatch an independent QA subscope (pure-async model).
		const taskTool = host.tools.get("task");
		const qaStart = await taskTool.execute(
			"t1",
			{ role: "qa", name: "adversarial", task: "Write failing tests" },
			undefined,
			undefined,
			host.rootCtx,
		);
		expect(qaStart.content[0].text).toContain("adversarial");

		// Parent prepares next LLM call: captures the DiskPrefixPointer BEFORE committing the parent's MAIN receipt!
		const parentStewardMessages = await host.runModelCall(host.rootSession, host.rootCtx);
		expect(parentStewardMessages.some((m) => m.content?.[0]?.text?.includes("mode: MAIN"))).toBe(true);

		// Record root assistant usage as well.
		await host.fire(
			"message_end",
			{
				message: {
					role: "assistant",
					stopReason: "stop",
					usage: { input: 1000, cacheRead: 200, output: 50, cost: 0.1 },
				},
			},
			host.rootCtx,
		);

		// Park outer Steward while QA runs.
		await host.fire("session_stop", {}, host.rootCtx);

		// Wait for async QA coroutine to finish, wake Steward, and dispose cleanly.
		await new Promise((resolve) => setTimeout(resolve, 40));

		// Verify independent child JSONL file exists and contains ZERO copied parent history!
		expect(host.spawnedSubSessions).toHaveLength(1);
		const sub = host.spawnedSubSessions[0].session;
		const subFile = sub.sessionManager.getSessionFile();
		expect(subFile).toBe(path.join(dir, "sessions", "main", "qa-adversarial.jsonl"));
		expect(fs.existsSync(subFile)).toBe(true);
		const subJsonlContent = fs.readFileSync(subFile, "utf8");
		expect(subJsonlContent).not.toContain("PARENT-UNIQUE-SECRET-HISTORY");
		expect(sub.disposed).toBe(true);

		// Verify QA's wire messages lazily prepended parent history cleanly.
		expect(childWireMessages).not.toBeNull();
		const childWireTexts = childWireMessages.map((m) => m.content?.[0]?.text ?? "");
		expect(childWireTexts[0]).toBe("PARENT-UNIQUE-SECRET-HISTORY");
		expect(childWireTexts.some((t) => t.includes("mode: QA"))).toBe(true);
		expect(childWireTexts.some((t) => t.includes("Role: QA"))).toBe(true);
		expect(childWireTexts.some((t) => t.includes("qa-adversarial"))).toBe(true);

		// Verify omp TASK_SUBAGENT_LIFECYCLE_CHANNEL started + completed events fired.
		const lifecycles = host.emittedEvents.filter((e) => e.channel === "task:subagent:lifecycle");
		expect(lifecycles.map((e) => e.payload.status)).toEqual(["started", "completed"]);
		expect(lifecycles[0].payload.detached).toBe(true);

		// Verify owner.asyncJobManager tracked and completed the companion QA job.
		expect(host.rootSession.asyncJobManager.jobs).toHaveLength(1);
		expect(host.rootSession.asyncJobManager.jobs[0].done).toBe(true);

		// Verify status widget aggregated BOTH root (0.100) + QA (0.050) = 0.150!
		const lastWidget = host.widgetWrites.at(-1)?.lines?.[0] ?? "";
		expect(lastWidget).toContain("Σ:");
		expect(lastWidget).toContain("𝟬.𝟭𝟱𝟬");

		// Wake prompt arrived and outbound onContext lazily transplants ALL child prose
		// with ZERO thinking blocks, ZERO Herd injections, and ZERO duplicated parent prose!
		expect(host.steered).toHaveLength(1);
		expect(host.steered[0]).toContain("qa-adversarial");
		const wakeMsg = { role: "user", content: [{ type: "text", text: host.steered[0] }], timestamp: 500 };
		const nextWire = await host.runModelCall(host.rootSession, host.rootCtx, [wakeMsg]);
		const wakeIdx = nextWire.indexOf(wakeMsg);
		expect(wakeIdx).toBeGreaterThan(2);
		// Outer Steward's own per-turn receipts precede the transplanted child record.
		const beforeWake = nextWire.slice(0, wakeIdx);
		const lastReceiptIdx = beforeWake.map((m) => m.herdSkill === true).lastIndexOf(true);
		expect(lastReceiptIdx).toBeGreaterThanOrEqual(2);
		const transplantedSlice = beforeWake.slice(lastReceiptIdx + 1);
		expect(transplantedSlice.length).toBeGreaterThan(0);
		const transplantedJson = JSON.stringify(transplantedSlice);
		expect(transplantedJson).toContain("CHILD-PROSE-TURN-1: checked boundary invariants.");
		expect(transplantedJson).toContain("CHILD-PROSE-TURN-2: all edge cases verified.");
		expect(transplantedJson).not.toContain("CHILD-THINKING-HIDDEN");
		expect(transplantedJson).not.toContain("PARENT-ASSISTANT-PROSE-MUST-NOT-LEAK");
		expect(transplantedSlice.some((m) => m.herdSkill === true)).toBe(false);

		// Commands `/herd chinese off` and `/herd-diag` work cleanly.
		const herdRes = host.commands.get("herd").handler("chinese off", host.rootCtx);
		expect(herdRes.ok).toBe(true);
		expect(engine.station(host.rootCtx).features.chinese).toBe("off");

		const diagRes = host.commands.get("herd-diag").handler("", host.rootCtx);
		expect(typeof diagRes).toBe("string");
	});

	test("same-turn todo(async) + goal(complete) park captures prefix and wakes Steward without deadlock", async () => {
		const dir = makeTempDir();
		const host = createFakeHost({
			cwd: dir,
			onQaPrompt: async (subSession) => {
				const subCtx = subSession.extensionRunner.createContext();
				const breakTool = host.tools.get("yield");
				subSession.agent.state.messages.push({
					role: "assistant",
					content: [{ type: "text", text: "Fast QA report" }],
					stopReason: "stop",
					timestamp: 99,
				});
				await breakTool.execute("b-fast", { data: null, error: null, key: null, relax: "1. read, FULL" }, undefined, undefined, subCtx);
			},
		});

		activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);
		await host.fire("goal_updated", { goal: { id: "g-park", status: "active" }, state: { enabled: true } }, host.rootCtx);

		const taskTool = host.tools.get("task");
		await taskTool.execute("t-park", { role: "qa", task: "Quick check" }, undefined, undefined, host.rootCtx);

		// Calling goal(complete) right away triggers stewardPark AND captures prefix immediately!
		const goalTool = host.rootSession.agent.state.tools.find((t) => t.name === "goal");
		const parkRes = await goalTool.execute("g-close", { op: "complete" }, undefined, undefined, host.rootCtx);
		expect(parkRes.details?.stewardPark).toBe(true);
		expect(parkRes.details?.stopLoop).toBe(true);

		// Wait for QA completion + microtask wake steer.
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(host.steered).toHaveLength(1);
		expect(host.steered[0]).toContain("qa-1");
		const wakeMsg = { role: "user", content: [{ type: "text", text: host.steered[0] }], timestamp: 200 };
		const nextWire = await host.runModelCall(host.rootSession, host.rootCtx, [wakeMsg]);
		expect(JSON.stringify(nextWire)).toContain("Fast QA report");
	});

	test("USER_ABORT cancels running QA workers cleanly", async () => {
		const dir = makeTempDir();
		let abortedInChild = false;
		const host = createFakeHost({
			cwd: dir,
			onQaPrompt: async (subSession) => {
				await new Promise((resolve) => {
					const origAbort = subSession.abort.bind(subSession);
					subSession.abort = () => {
						abortedInChild = true;
						origAbort();
						resolve();
					};
				});
			},
		});

		const engine = activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);
		const taskTool = host.tools.get("task");
		await taskTool.execute("t-ab", { mode: "async", role: "qa", task: "Long task" }, undefined, undefined, host.rootCtx);
		await host.runModelCall(host.rootSession, host.rootCtx);
		await new Promise((resolve) => setTimeout(resolve, 15));

		// Trigger native USER_ABORT via AgentSession.prototype.abort.
		host.rootSession.abort({ reason: "Interrupted by user" });
		await new Promise((resolve) => setTimeout(resolve, 25));

		expect(abortedInChild).toBe(true);
		expect(engine.station(host.rootCtx).stewardMode()).toBe("native");
	});

	test("async worker stops inheriting old parent prefix after native host session_compact", async () => {
		const dir = makeTempDir();
		const parentFile = path.join(dir, "sessions", "main.jsonl");
		let preCompactWire = null;
		let postCompactWire = null;

		const host = createFakeHost({
			cwd: dir,
			sessionFile: parentFile,
			onQaPrompt: async (subSession, birthText) => {
				const subCtx = subSession.extensionRunner.createContext();
				const userMsg = { role: "user", content: [{ type: "text", text: birthText }], timestamp: 100 };

				// Turn 1 (before compaction): inherits parent prefix.
				preCompactWire = await host.runModelCall(subSession, subCtx, [userMsg]);
				subSession.sessionManager.appendMessage(userMsg);
				subSession.agent.state.messages.push(userMsg);
				const turn1Assistant = {
					role: "assistant",
					stopReason: "stop",
					timestamp: 101,
					content: [{ type: "text", text: "Pre-compaction worker analysis." }],
				};
				await host.fire("message_end", { message: turn1Assistant }, subCtx);
				subSession.sessionManager.appendMessage(turn1Assistant);
				subSession.agent.state.messages.push(turn1Assistant);

				// Simulate native host compaction on the worker sub-session:
				// host replaces agent.state.messages with [compactionSummary, ...kept] and fires session_compact.
				const compactionSummary = {
					role: "compactionSummary",
					summary: "Compacted summary preserving PARENT-PRECOMPACT-FACT semantics and worker progress.",
					tokensBefore: 90000,
					timestamp: 200,
				};
				const keptMsg = {
					role: "assistant",
					stopReason: "toolUse",
					timestamp: 201,
					content: [{ type: "text", text: "Kept worker step." }],
				};
				subSession.agent.state.messages = [compactionSummary, keptMsg];
				await host.fire(
					"session_compact",
					{ compactionEntry: { type: "compaction", summary: compactionSummary.summary } },
					subCtx,
				);

				// Turn 2 (after compaction): MUST start with compactionSummary, NOT re-inject old parent prefix!
				const followUp = { role: "user", content: [{ type: "text", text: "Continue task" }], timestamp: 202 };
				postCompactWire = await host.runModelCall(subSession, subCtx, [followUp]);

				const breakTool = host.tools.get("yield");
				await breakTool.execute("qa-brk-compact", { data: null, error: null, key: null, relax: "1. read, FULL" }, undefined, undefined, subCtx);
			},
		});

		activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);

		const parentSeed = { role: "user", content: [{ type: "text", text: "PARENT-PRECOMPACT-FACT initial task" }], timestamp: 1 };
		const parentAssistant = {
			role: "assistant",
			stopReason: "stop",
			timestamp: 2,
			content: [{ type: "text", text: "PARENT-OLD-ASSISTANT-REPLY" }],
		};
		host.rootSession.sessionManager.appendMessage(parentSeed);
		host.rootSession.agent.state.messages.push(parentSeed);
		host.rootSession.sessionManager.appendMessage(parentAssistant);
		host.rootSession.agent.state.messages.push(parentAssistant);

		const taskTool = host.tools.get("task");
		await taskTool.execute(
			"t-compact",
			{ mode: "async", role: "qa", name: "compact", task: "Audit across compaction" },
			undefined,
			undefined,
			host.rootCtx,
		);
		await host.runModelCall(host.rootSession, host.rootCtx);
		await new Promise((resolve) => setTimeout(resolve, 40));

		// Pre-compaction wire context inherited the parent prefix cleanly.
		expect(preCompactWire).not.toBeNull();
		expect(preCompactWire[0].content[0].text).toBe("PARENT-PRECOMPACT-FACT initial task");
		expect(preCompactWire[1].content[0].text).toBe("PARENT-OLD-ASSISTANT-REPLY");

		// Post-compaction wire context starts directly with compactionSummary and NEVER re-injects old parent messages!
		expect(postCompactWire).not.toBeNull();
		expect(postCompactWire[0].role).toBe("compactionSummary");
		expect(postCompactWire[0].summary).toContain("PARENT-PRECOMPACT-FACT semantics");
		expect(postCompactWire.some((m) => m.content?.[0]?.text === "PARENT-PRECOMPACT-FACT initial task")).toBe(false);
		expect(postCompactWire.some((m) => m.content?.[0]?.text === "PARENT-OLD-ASSISTANT-REPLY")).toBe(false);
		// Refreshed worker receipt after compaction points cleanly to system prompt §Mode: QA.
		expect(postCompactWire.some((m) => m.herdSkill === true && m.content?.[0]?.text?.includes("§Mode: QA"))).toBe(true);
	});

	test("unregistered native subagent context (kind/depth, writable roster) can never become a dispatching root", async () => {
		const dir = makeTempDir();
		const host = createFakeHost({ cwd: dir });
		const engine = activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);

		const invokeCalls = [];
		// Unregistered omp-native subagents: own SessionManagers (no root-key
		// collision), each with a writable+readable native roster.
		const makeOrphan = ({ agentId, kind, depth }) => {
			const sessionManager = new FakeSessionManager(dir);
			const session = new host.pi.pi.AgentSession({
				agentId,
				sessionManager,
				toolList: [],
				isSub: true,
			});
			session.agent.state.tools.push(
				{ name: "read", description: "native read", parameters: { type: "object" }, execute: async () => ({ content: [{ type: "text", text: "orphan-read-ok" }] }) },
				{ name: "write", description: "native write", parameters: { type: "object" }, execute: async () => ({ content: [{ type: "text", text: "orphan-write-ok" }] }) },
			);
			const baseCtx = session.extensionRunner.createContext();
			const invokeTool = async (params, opts) => {
				invokeCalls.push({ params, opts });
				return { content: [{ type: "text", text: "native-task-spawned" }] };
			};
			return {
				session,
				ctx: { ...baseCtx, agent: { id: agentId, kind, depth }, invokeTool },
			};
		};

		// kind "sub", kind "subagent", depth-only (kind stays "main"), and a
		// same-agent-id/different-session twin for isolation.
		const orphans = [
			makeOrphan({ agentId: "native-orphan-1", kind: "sub", depth: 1 }),
			makeOrphan({ agentId: "native-orphan-2", kind: "subagent", depth: 1 }),
			makeOrphan({ agentId: "native-orphan-3", kind: "main", depth: 2 }),
			makeOrphan({ agentId: "native-orphan-1", kind: "sub", depth: 1 }),
		];
		const jobsBefore = orphans.map((o) => o.session.asyncJobManager.jobs.length);
		const spawnedBefore = host.spawnedSubSessions.length;
		const rootJobsBefore = host.rootSession.asyncJobManager.jobs.length;
		const taskTool = host.tools.get("task");

		const shapes = [
			["async-batch", { context: "ctx", tasks: [{ agent: "qa", name: "nested", task: "orphan async work", solutionSpace: "narrow" }] }],
			["sync-batch", { context: "ctx", mode: "sync", tasks: [{ agent: "devops", name: "nested-sync", task: "orphan sync work", solutionSpace: "narrow", mode: "sync" }] }],
			["flat-async", { agent: "qa", name: "flat", task: "orphan flat async", solutionSpace: "narrow" }],
			["flat-sync", { agent: "devops", name: "flat-sync", task: "orphan flat sync", solutionSpace: "narrow", mode: "sync" }],
			["native-custom", { context: "ctx", tasks: [{ agent: "custom-orphan-agent", name: "custom", task: "orphan custom work", solutionSpace: "narrow" }] }],
		];
		const expectRefused = (res, label) => {
			expect(res.isError, `${label} must be refused`).toBe(true);
			expect(res.details?.code, `${label} refusal code`).toBe("DISPATCH_OUTSIDE_ONLY");
		};

		// No station may be synthesized for an unregistered subagent: peek
		// stays null (never creates), and station() never yields root scope.
		for (const [i, orphan] of orphans.entries()) {
			expect(engine.peekStation(orphan.ctx), `orphan${i} peek`).toBeNull();
			expect(engine.hasStation(orphan.ctx), `orphan${i} hasStation`).toBe(false);
			await host.fire("session_start", {}, orphan.ctx);
			await host.fire("before_agent_start", { systemPrompt: "native" }, orphan.ctx);
			expect(engine.station(orphan.ctx)).toBeNull();
			// A second peek still creates nothing (no caching side effect).
			expect(engine.peekStation(orphan.ctx), `orphan${i} peek again`).toBeNull();
		}

		// Direct catalog path + gateway/eval path: every subagent context kind
		// refuses every task shape before raw execute or ctx.invokeTool.
		const gateway = createToolGateway(() => engine);
		for (const [i, orphan] of orphans.entries()) {
			for (const [label, args] of shapes) {
				expectRefused(
					await taskTool.execute(`orphan${i}-${label}`, args, undefined, undefined, orphan.ctx),
					`direct orphan${i}:${label}`,
				);
				expectRefused(
					await gateway.execute("task", `orphan${i}-gateway-${label}`, args, undefined, undefined, orphan.ctx),
					`gateway orphan${i}:${label}`,
				);
			}
		}

		// Zero side effects: no native forward, no Herd sub-session, no job.
		expect(invokeCalls).toHaveLength(0);
		expect(host.spawnedSubSessions).toHaveLength(spawnedBefore);
		orphans.forEach((orphan, i) => {
			expect(orphan.session.asyncJobManager.jobs, `orphan${i} jobs`).toHaveLength(jobsBefore[i]);
		});
		expect(host.rootSession.asyncJobManager.jobs).toHaveLength(rootJobsBefore);

		// Non-task native tools stay transparent on every orphan roster.
		for (const [i, orphan] of orphans.entries()) {
			for (const toolName of ["write", "read"]) {
				const tool = orphan.session.agent.state.tools.find((t) => t.name === toolName);
				const res = await tool.execute(`orphan${i}-${toolName}-1`, { path: "orphan.txt" }, undefined, undefined, orphan.ctx);
				expect(res.isError, `orphan${i}:${toolName} transparent`).toBeUndefined();
			}
		}

		// Positive control: the real root session can still dispatch async.
		const rootStart = await taskTool.execute(
			"root-after-orphan",
			{ context: "ctx", tasks: [{ agent: "qa", name: "control", task: "root control work", solutionSpace: "narrow" }] },
			undefined,
			undefined,
			host.rootCtx,
		);
		expect(rootStart.isError).toBeUndefined();
		await host.runModelCall(host.rootSession, host.rootCtx);
		expect(host.rootSession.asyncJobManager.jobs).toHaveLength(rootJobsBefore + 1);
		expect(host.spawnedSubSessions).toHaveLength(spawnedBefore + 1);
	});
});
