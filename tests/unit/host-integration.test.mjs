import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activate } from "../../src/host/main.mjs";
import { createToolGateway } from "../../src/host/tool-gateway.mjs";
import { wireRouteKey } from "../../src/host/qa-cache-prefix.mjs";
import { installTodoPresentationPatch } from "../../src/host/todo-presentation.mjs";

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
		return "demo 01: refactor";
	}
	getLeafId() {
		return this.leafId;
	}
	getHeader() {
		return { id: this.sessionId, cwd: this.cwd, ...(this.parentSession ? { parentSession: this.parentSession } : {}) };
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
	const deliveredAsyncResults = [];
	const widgetWrites = [];
	const notices = [];
	const spawnedSubSessions = [];
	const activeChildAborts = new Set();

	class FakeAgentSession {
		constructor({ agentId = "Main", sessionManager, toolList, isSub = false }) {
			this.sessionManager = sessionManager;
			this.sessionId = sessionManager.getSessionId();
			this.cwd = cwd;
			this.model = { api: "openai-completions", provider: "fake", id: "fake-model", baseUrl: "http://127.0.0.1" };
			this.modelRegistry = { authStorage: {} };
			this.settings = { setOverride: () => {}, get: () => ["interactive"], writeValue: () => {} };
			this.costGate = {};
			this.systemPrompt = ["System base"];
			this.preparedExtensions = [{ id: "herdchestra" }];
			this.isStreaming = false;
			this.disposed = false;
			this.beforeModelCallHooks = [];
			this.subscribers = new Set();
			this.builtInToolNames = new Set();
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
				promptCacheKey: undefined,
				wireTools: undefined,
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
				setWireTools: (wire) => {
					this.agent.wireTools = wire;
				},
				abort: () => {
					this.agent.isAborting = true;
				},
				clearAllQueues: () => {},
			};
			this.adoptWireTools = (wire) => {
				this.agent.wireTools = wire;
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
				createContext: (extra = {}) => ({
					session: this,
					sessionManager: this.sessionManager,
					agent: { id: agentId, kind: isSub ? "sub" : "main", depth: isSub ? 1 : 0 },
					model: this.model,
					hasUI: !isSub,
					ui: {
						setWidget: (name, lines) => widgetWrites.push({ name, lines }),
						notify: (msg, level) => notices.push({ msg, level }),
					},
					...extra,
				}),
			};
		}

		get wakeSources() {
			const pending = this.asyncJobManager.jobs.filter((j) => !j.done);
			return pending.length > 0 ? { jobs: pending.map((j) => j.label), agents: [], queued: false } : undefined;
		}
		getAgentId() {
			return this.agent.id;
		}
		getEnabledToolNames() {
			return this.agent.state.tools.map((t) => t.name);
		}
		getAllToolNames() {
			return this.agent.state.tools.map((t) => t.name);
		}
		getActiveToolNames() {
			return this.getEnabledToolNames();
		}
		getMountedToolCommandNames() {
			return [];
		}
		hasBuiltInTool(name) {
			return this.builtInToolNames.has(name);
		}
		setToolBuiltIn(name, builtIn) {
			if (builtIn) this.builtInToolNames.add(name);
			else this.builtInToolNames.delete(name);
		}
		subscribe(fn) {
			this.subscribers.add(fn);
			return () => this.subscribers.delete(fn);
		}
		async prompt(text) {
			if (this.agent.kind === "sub" && typeof onQaPrompt === "function") {
				await onQaPrompt(this, text);
			}
		}
		sendUserMessage() {}
		abort() {
			this.agent.isAborting = true;
			this.onAbortChildren?.();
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
		events: { emit: () => {} },
		pi: {
			AgentSession: FakeAgentSession,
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
		registerCommand: (name, def) => commands.set(name, def),
		sendUserMessage: () => {},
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

	// Simulate official TaskTool invoked via rootCtx.invokeTool.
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
			const subSession = new FakeAgentSession({
				agentId,
				sessionManager: subManager,
				toolList: childTools,
				isSub: true,
			});
			spawned.push({ item, subSession });
			spawnedSubSessions.push({ session: subSession, config: { agentId, sessionManager: subManager } });
			rootSession.asyncJobManager.register(
				"task",
				agentId,
				async () => {
					const cancel = () => { subSession.agent.isAborting = true; subSession.onCancelTest?.(); };
					activeChildAborts.add(cancel);
					try {
						const subCtx = subSession.extensionRunner.createContext({
							invokeTool: async (yieldParams) => ({
								content: [{ type: "text", text: "Yielded" }],
								details: {
									status: yieldParams.error ? "aborted" : "success",
									...(yieldParams.data !== undefined ? { data: yieldParams.data } : {}),
									...(yieldParams.error !== undefined ? { error: yieldParams.error } : {}),
								},
							}),
						});
						await fire("session_start", {}, subCtx);
						const beforeRes = await fire("before_agent_start", { systemPrompt: [...subSession.systemPrompt] }, subCtx);
						if (Array.isArray(beforeRes?.systemPrompt)) {
							subSession.systemPrompt = beforeRes.systemPrompt;
							subSession.agent.state.systemPrompt = beforeRes.systemPrompt;
						}
						if (typeof onQaPrompt === "function") {
							await onQaPrompt(subSession, item.task, subCtx);
						}
						await fire("session_shutdown", {}, subCtx);
						deliveredAsyncResults.push({ id: agentId, status: subSession.agent.isAborting ? "aborted" : "completed" });
					} finally {
						activeChildAborts.delete(cancel);
						await subSession.dispose();
					}
				},
				{ id: agentId },
			);
		}
		return {
			content: [{ type: "text", text: `Spawned ${spawned.length} background agent(s).` }],
			details: { async: { state: "running", jobId: spawned[0]?.item.name, type: "task" } },
		};
	};

	const rootCtx = rootSession.extensionRunner.createContext({
		invokeTool: invokeOfficialTask,
	});
	rootSession.onAbortChildren = () => {
		for (const cancel of activeChildAborts) cancel();
	};

	return {
		pi,
		rootSession,
		rootCtx,
		tools,
		commands,
		fire,
		runModelCall,
		writeSpy,
		deliveredAsyncResults,
		widgetWrites,
		notices,
		spawnedSubSessions,
	};
}

describe("activate(pi) end-to-end host integration", () => {
	test("plain ls enforces for without any Goal or task dispatch", async () => {
		const host = createFakeHost({ cwd: makeTempDir() });
		const seen = [];
		const bash = {
			name: "bash",
			parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
			execute: async (_id, args) => {
				seen.push(args);
				return { content: [{ type: "text", text: "README.md" }] };
			},
		};
		host.rootSession.agent.state.tools.push(bash);
		const engine = activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);
		const station = engine.station(host.rootCtx);
		expect(station.stewardMode()).toBe("native");
		expect(bash.parameters.required).toEqual(["command", "for"]);

		const ls = (id, args) => bash.execute(id, { command: "ls", ...args }, undefined, undefined, host.rootCtx);
		expect((await ls("missing")).details.code).toBe("TODO_ATTRIBUTION_REQUIRED");
		expect((await ls("none", { for: "none" })).details.code).toBe("INVALID_TODO_TARGET");
		expect(seen).toEqual([]);

		const content = "Run ls and return its exact output";
		const setup = await host.tools.get("todo").execute("init", {
			op: "init",
			list: [{ phase: "Listing", items: [{ content, budget: 1 }] }],
			blogHindsight: { keep: [], append: [] },
		}, undefined, undefined, {
			...host.rootCtx,
			invokeTool: async () => ({
				content: [{ type: "text", text: "Todo initialized" }],
				details: { phases: [{ name: "Listing", tasks: [{ content, status: "pending" }] }] },
			}),
		});
		expect(setup.isError).not.toBe(true);
		expect(setup.content.at(-1).text).toContain("T1 pending 1/1");
		expect((await ls("wrong", { for: "T9" })).details.code).toBe("INVALID_TODO_TARGET");
		expect(seen).toEqual([]);
		expect((await ls("correct", { for: "T1" })).content[0].text).toBe("README.md");
		expect(seen).toEqual([{ command: "ls" }]);
		expect(station.todoBudgetSnapshot().items[0]).toMatchObject({ id: "T1", spent: 1, remaining: 0 });

		// Goal lifecycle remains unchanged; only the attribution exemption is removed.
		const goalTool = host.rootSession.agent.state.tools.find((t) => t.name === "goal");
		await goalTool.execute("g1", { op: "create", objective: "self goal" }, undefined, undefined, host.rootCtx);
		await host.fire("goal_updated", { goal: { id: "g-self", status: "active" }, state: { enabled: true } }, host.rootCtx);
		expect(station.stewardMode()).toBe("native");
	});

	test("keeps the native todo presenter while the todo tool stays custom", async () => {
		const host = createFakeHost({ cwd: makeTempDir() });
		activate(host.pi);
		// omp clears built-in provenance when an extension registers `todo`; the
		// custom schema/execute must stay while the native presenter returns.
		host.rootSession.setToolBuiltIn("todo", false);
		expect(host.rootSession.hasBuiltInTool("todo")).toBe(true);
		expect(host.rootSession.hasBuiltInTool("read")).toBe(false);
		expect(host.rootSession.builtInToolNames.has("todo")).toBe(true);

		// A later extension-registry refresh clears it again; the next hook restores provenance
		// for consumers that read the flag directly.
		host.rootSession.setToolBuiltIn("todo", false);
		await host.fire("context", { messages: [] }, host.rootCtx);
		expect(host.rootSession.builtInToolNames.has("todo")).toBe(true);
	});

	test("installTodoPresentationPatch only promotes a registered todo and is idempotent", () => {
		class SessionProto {
			constructor(names) {
				this.names = names;
				this.builtIn = new Set();
			}
			getAllToolNames() {
				return this.names;
			}
			hasBuiltInTool(name) {
				return this.builtIn.has(name);
			}
			setToolBuiltIn(name, builtIn) {
				if (builtIn) this.builtIn.add(name);
				else this.builtIn.delete(name);
			}
		}
		expect(installTodoPresentationPatch(SessionProto)).toBe(true);
		expect(installTodoPresentationPatch(SessionProto)).toBe(true);
		const withoutTodo = new SessionProto(["bash"]);
		expect(withoutTodo.hasBuiltInTool("todo")).toBe(false);
		const withTodo = new SessionProto(["todo", "bash"]);
		expect(withTodo.hasBuiltInTool("todo")).toBe(true);
		expect(withTodo.builtIn.has("todo")).toBe(true);
		expect(withTodo.hasBuiltInTool("bash")).toBe(false);
	});

	test("full waterfall: disk-backed lazy prefix isolation, zero copied parent history in child JSONL, DevOps green, QA break wake, telemetry, and status Σ", async () => {
		const dir = makeTempDir();
		const parentFile = path.join(dir, "sessions", "main.jsonl");
		let childWireMessages = null;

		const host = createFakeHost({
			cwd: dir,
			sessionFile: parentFile,
			onQaPrompt: async (subSession, birthText, subCtx) => {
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
				await breakTool.execute("qa-brk", {}, undefined, undefined, subCtx);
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

		// Open a budget before issuing chargeable tools.
		const root = engine.station(host.rootCtx);
		const content = "Edit x.txt";
		const setup = root.prepareTodoCall({
			op: "init", list: [{ phase: "test", items: [{ content, budget: 4 }] }],
			blogHindsight: { keep: [], append: [] },
		});
		expect(setup.ok).toBe(true);
		expect(root.commitTodoCall(setup.prepared, [{ name: "test", tasks: [{ content, status: "pending" }] }]).ok)
			.toBe(true);

		// Outer Steward write is optimistically allowed and the result reminds the model not to repeat it.
		const writeTool = host.rootSession.agent.state.tools.find((t) => t.name === "write");
		const warnedWrite = await writeTool.execute("w-bad", { path: "x.txt", for: "T1" }, undefined, undefined, host.rootCtx);
		expect(warnedWrite.isError).toBeUndefined();
		expect(host.writeSpy).toHaveLength(1);
		expect(warnedWrite.content.some((b) => b.text.includes("wrote:x.txt"))).toBe(true);
		expect(warnedWrite.content.some((b) => b.text.includes("Role reminder") && b.text.includes('"write"'))).toBe(true);
		expect(warnedWrite.content.some((b) => b.text.includes("do not use") && b.text.includes("next time"))).toBe(true);

		const readTool = host.rootSession.agent.state.tools.find((t) => t.name === "read");
		const warnedRead = await readTool.execute("r-out", { path: "x.txt", for: "T1" }, undefined, undefined, host.rootCtx);
		expect(warnedRead.content.some((b) => b.text.includes("Outside a scope"))).toBe(true);

		// Dispatch an independent QA subscope alongside the required sync foreground.
		const taskTool = host.tools.get("task");
		const qaStart = await taskTool.execute(
			"t1",
			{
				context: "mixed QA",
				sync: { agent: "devops", name: "foreground", task: "Foreground step", solutionSpace: "" },
				async: [{ agent: "qa", name: "adversarial", task: "Write failing tests", solutionSpace: "" }],
			},
			undefined,
			undefined,
			host.rootCtx,
		);
		expect(qaStart.content[0].text).toContain("adversarial");
		const syncExit = engine.station(host.rootCtx).commitYield({ data: { done: true } });
		expect(syncExit.exitedScope).toBe(true);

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
		const stopRes = await host.fire("session_stop", { hostAwaitingAsyncWork: true }, host.rootCtx);
		expect(stopRes).toBeUndefined();

		// Wait for async QA coroutine to finish, wake Steward, and dispose cleanly.
		await new Promise((resolve) => setTimeout(resolve, 60));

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

		// Verify owner.asyncJobManager tracked and completed the official TaskTool QA job.
		expect(host.rootSession.asyncJobManager.jobs).toHaveLength(1);
		expect(host.rootSession.asyncJobManager.jobs[0].done).toBe(true);

		// Verify status widget aggregated BOTH root (0.100) + QA (0.050) = 0.150!
		const lastWidget = host.widgetWrites.at(-1)?.lines?.[0] ?? "";
		expect(lastWidget).toContain("Σ:");
		expect(lastWidget).toContain("𝟬.𝟭𝟱𝟬");

		expect(host.deliveredAsyncResults).toEqual([{ id: "qa-adversarial", status: "completed" }]);

		// Commands `/herd chinese off` and `/herd-diag` work cleanly.
		const herdRes = host.commands.get("herd").handler("chinese off", host.rootCtx);
		expect(herdRes.ok).toBe(true);
		expect(engine.station(host.rootCtx).features.chinese).toBe("off");

		const diagRes = host.commands.get("herd-diag").handler("", host.rootCtx);
		expect(typeof diagRes).toBe("string");
	});

	test("same-turn todo(async) + goal(complete) park captures prefix and wakes Steward without deadlock", async () => {
		const dir = makeTempDir();
		let releaseChild;
		const childGate = new Promise((r) => { releaseChild = r; });
		const host = createFakeHost({
			cwd: dir,
			onQaPrompt: async (subSession, _taskText, subCtx) => {
				await childGate;
				const breakTool = host.tools.get("yield");
				subSession.agent.state.messages.push({
					role: "assistant",
					content: [{ type: "text", text: "Fast QA report" }],
					stopReason: "stop",
					timestamp: 99,
				});
				await breakTool.execute("b-fast", { data: { report: "Fast QA report" } }, undefined, undefined, subCtx);
			},
		});

		const engine = activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);
		await host.fire("goal_updated", { goal: { id: "g-park", status: "active" }, state: { enabled: true } }, host.rootCtx);

		const taskTool = host.tools.get("task");
		await taskTool.execute(
			"t-park",
			{
				context: "shared",
				sync: { agent: "side", name: "foreground", task: "Foreground step", solutionSpace: "" },
				async: [{ agent: "qa", task: "Quick check", solutionSpace: "" }],
			},
			undefined,
			undefined,
			host.rootCtx,
		);
		const parkSyncExit = engine.station(host.rootCtx).commitYield({ data: { done: true } });
		expect(parkSyncExit.exitedScope).toBe(true);

		// Flush parent prefix before park.
		await host.runModelCall(host.rootSession, host.rootCtx);

		// Calling goal(complete) right away triggers stewardPark AND captures prefix immediately!
		const goalTool = host.rootSession.agent.state.tools.find((t) => t.name === "goal");
		const parkRes = await goalTool.execute("g-close", { op: "complete" }, undefined, undefined, host.rootCtx);
		expect(parkRes.details?.stewardPark).toBe(true);
		expect(parkRes.details?.stopLoop).toBe(true);

		releaseChild();
		// Wait for QA completion via official AsyncJobManager.
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(host.deliveredAsyncResults).toEqual([{ id: "qa-1", status: "completed" }]);
	});

	test("USER_ABORT cancels running QA workers cleanly", async () => {
		const dir = makeTempDir();
		let abortedInChild = false;
		const host = createFakeHost({
			cwd: dir,
			onQaPrompt: async (subSession) => {
				await new Promise((resolve) => {
					subSession.onCancelTest = () => {
						abortedInChild = true;
						resolve();
					};
				});
			},
		});

		const engine = activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);
		const taskTool = host.tools.get("task");
		await taskTool.execute(
			"t-ab",
			{
				context: "shared",
				sync: { agent: "side", name: "foreground", task: "Foreground step", solutionSpace: "" },
				async: [{ agent: "qa", task: "Long task", solutionSpace: "" }],
			},
			undefined,
			undefined,
			host.rootCtx,
		);
		const abortSyncExit = engine.station(host.rootCtx).commitYield({ data: { done: true } });
		expect(abortSyncExit.exitedScope).toBe(true);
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
			onQaPrompt: async (subSession, birthText, subCtx) => {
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
				await breakTool.execute("qa-brk-compact", { data: { done: true } }, undefined, undefined, subCtx);
			},
		});

		const engine = activate(host.pi);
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
			{
				context: "shared",
				sync: { agent: "side", name: "foreground", task: "Foreground step", solutionSpace: "" },
				async: [{ agent: "qa", name: "compact", task: "Audit across compaction", solutionSpace: "" }],
			},
			undefined,
			undefined,
			host.rootCtx,
		);
		const compactSyncExit = engine.station(host.rootCtx).commitYield({ data: { done: true } });
		expect(compactSyncExit.exitedScope).toBe(true);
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
			["async-batch", { context: "ctx", async: [{ agent: "qa", name: "nested", task: "orphan async work", solutionSpace: "narrow" }] }],
			["sync-batch", { context: "ctx", sync: { agent: "devops", name: "nested-sync", task: "orphan sync work", solutionSpace: "narrow" } }],
			["mixed-batch", { context: "ctx", sync: { agent: "devops", name: "front", task: "orphan front work", solutionSpace: "narrow" }, async: [{ agent: "qa", name: "back", task: "orphan back work", solutionSpace: "narrow" }] }],
			["native-custom", { context: "ctx", async: [{ agent: "custom-orphan-agent", name: "custom", task: "orphan custom work", solutionSpace: "narrow" }] }],
			["legacy-flat", { agent: "qa", name: "flat", task: "orphan flat async", solutionSpace: "narrow" }],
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

		// Positive control: the real root session can still dispatch mixed work.
		const rootStart = await taskTool.execute(
			"root-after-orphan",
			{
				context: "ctx",
				sync: { agent: "side", name: "root-foreground", task: "root foreground work", solutionSpace: "narrow" },
				async: [{ agent: "qa", name: "control", task: "root control work", solutionSpace: "narrow" }],
			},
			undefined,
			undefined,
			host.rootCtx,
		);
		expect(rootStart.isError).toBeUndefined();
		const rootSyncExit = engine.station(host.rootCtx).commitYield({ data: { done: true } });
		expect(rootSyncExit.exitedScope).toBe(true);
		await host.runModelCall(host.rootSession, host.rootCtx);
		expect(host.rootSession.asyncJobManager.jobs).toHaveLength(rootJobsBefore + 1);
		expect(host.spawnedSubSessions).toHaveLength(spawnedBefore + 1);
	});
});


describe("wire prefix parity & zero-copy isolation", () => {
	const textMessage = (role, text, timestamp) => ({
		role,
		content: [{ type: "text", text }],
		timestamp,
	});
	const toolCallMessage = (id, name, args, timestamp) => ({
		role: "assistant",
		stopReason: "toolUse",
		timestamp,
		content: [{ type: "toolCall", id, name, arguments: args }],
	});
	const toolResultMessage = (id, name, result, timestamp) => ({
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		timestamp,
		...(result?.details !== undefined ? { details: result.details } : {}),
		content: result?.content ?? [{ type: "text", text: String(result ?? "") }],
	});
	const wireTools = (session) =>
		session.agent.state.tools.map((tool) => ({
			type: "function",
			function: {
				name: tool.name,
				description: typeof tool.description === "string" ? tool.description : "",
				parameters:
					tool.parameters && typeof tool.parameters === "object"
						? tool.parameters
						: { type: "object" },
			},
		}));

	async function runWireScenario(cacheKeyEnabled) {
		const dir = makeTempDir();
		const parentFile = path.join(dir, "sessions", "main.jsonl");
		let childWireRequest = null;
		let childCtx = null;
		let childBudgetWitness = null;
		let releaseChild;
		const childGate = new Promise((resolve) => {
			releaseChild = resolve;
		});
		let markChildDone;
		const childDone = new Promise((resolve) => {
			markChildDone = resolve;
		});

		const host = createFakeHost({
			cwd: dir,
			sessionFile: parentFile,
			onQaPrompt: async (subSession, birthText, subCtx) => {
				await childGate;
				const worker = engine.peekStation(subCtx);
				const initial = worker.todoBudgetSnapshot().items[0].spent;
				const read = subSession.agent.state.tools.find((t) => t.name === "read");
				const first = await read.execute("child-budget-1", { path: "x", for: "T1" }, undefined, undefined, subCtx);
				const second = await read.execute("child-budget-2", { path: "x", for: "T1" }, undefined, undefined, subCtx);
				const view = await host.tools.get("todo").execute("child-budget-view", {
					op: "view", blogHindsight: { keep: [], append: [] },
				}, undefined, undefined, subCtx);
				childBudgetWitness = {
					initial, spent: worker.todoBudgetSnapshot().items[0].spent,
					errors: [first.isError, second.isError, view.isError].filter(Boolean),
					viewSpent: view.details?.todoBudget?.items[0]?.spent,
				};
				const userMsg = textMessage("user", birthText, 300);
				const messages = await host.runModelCall(subSession, subCtx, [userMsg]);
				const config = host.spawnedSubSessions.find((entry) => entry.session === subSession)?.config;
				childCtx = subCtx;
				childWireRequest = await providerRequest({
					session: subSession,
					ctx: subCtx,
					messages,
					cacheKeyEnabled,
					sessionId: subSession.sessionId,
					promptCacheKey: subSession.agent.promptCacheKey,
				});

				subSession.sessionManager.appendMessage(userMsg);
				subSession.agent.state.messages.push(userMsg);
				const yieldArgs = {
					data: { report: "QA-WITNESS-REPORT" },
					error: null,
				};
				const assistant = toolCallMessage("qa-yield", "yield", yieldArgs, 301);
				subSession.sessionManager.appendMessage(assistant);
				subSession.agent.state.messages.push(assistant);
				const yieldResult = await host.tools
					.get("yield")
					.execute("qa-yield", yieldArgs, undefined, undefined, subCtx);
				const resultMsg = toolResultMessage("qa-yield", "yield", yieldResult, 302);
				subSession.sessionManager.appendMessage(resultMsg);
				subSession.agent.state.messages.push(resultMsg);
				markChildDone();
			},
		});

		const providerRequest = async ({
			session,
			ctx,
			messages,
			cacheKeyEnabled: enabled,
			sessionId,
			promptCacheKey,
		}) => {
			const payload = {
				model: ctx.model.id,
				stream: true,
				max_tokens: 4096,
				session_id: sessionId,
				...(enabled ? { prompt_cache_key: promptCacheKey } : {}),
				messages,
				tools: wireTools(session),
			};
			const rewritten = await host.fire("before_provider_request", { payload }, ctx);
			return rewritten ?? payload;
		};

		const engine = activate(host.pi);
		await host.fire("session_start", {}, host.rootCtx);

		const root = host.rootSession;
		root.agent.promptCacheKey = "wire-cache-key";
		if (cacheKeyEnabled) {
			const origGetHeader = root.sessionManager.getHeader.bind(root.sessionManager);
			root.sessionManager.getHeader = () => ({
				...origGetHeader(),
				providerPromptCacheKey: "wire-cache-key",
			});
			fs.writeFileSync(
				parentFile,
				`${JSON.stringify({ type: "session", version: 3, id: root.sessionId, cwd: dir, providerPromptCacheKey: "wire-cache-key" })}\n`,
				"utf8",
			);
		}
		const appendParent = (message) => {
			root.sessionManager.appendMessage(message);
			root.agent.state.messages.push(message);
		};
		const parentSessionId = root.sessionId;
		const parentPromptCacheKey = cacheKeyEnabled ? "wire-cache-key" : undefined;
		const parentRequest = (messages) =>
			providerRequest({
				session: root,
				ctx: host.rootCtx,
				messages,
				cacheKeyEnabled,
				sessionId: parentSessionId,
				promptCacheKey: parentPromptCacheKey,
			});

		// Parent-only history, including the exact read output the old smoke
		// checked must never leak into the child JSONL.
		appendParent(textMessage("user", "Exercise QA prefix parity offline.", 1));
		appendParent(toolCallMessage("parent-read", "read", { path: "AGENTS.md" }, 2));
		appendParent({
			role: "toolResult",
			toolCallId: "parent-read",
			toolName: "read",
			timestamp: 3,
			content: [{ type: "text", text: "Ticket Station Method (工单服务站方法)\nParent-only read output." }],
		});
		appendParent(textMessage("assistant", "Parent seeded analysis.", 4));

		const goal = {
			id: "g-wire",
			objective: "Verify QA and sync break preserve the wire prefix.",
			status: "active",
		};
		root.goalRuntime.state = { enabled: true, goal };
		await host.fire("goal_updated", { goal, state: { enabled: true, goal } }, host.rootCtx);

		const taskTool = host.tools.get("task");
		const yieldTool = host.tools.get("yield");
		const goalTool = root.agent.state.tools.find((tool) => tool.name === "goal");

		const rootStation = engine.station(host.rootCtx);
		const content = "Edit x; verify output";
		const setup = rootStation.prepareTodoCall({
			op: "init", list: [{ phase: "test", items: [{ content, budget: 10 }] }],
			blogHindsight: { keep: [], append: [] },
		});
		expect(setup.ok).toBe(true);
		expect(rootStation.commitTodoCall(setup.prepared, [{ name: "test", tasks: [{ content, status: "pending" }] }]).ok).toBe(true);
		expect(rootStation.admitToolAction({ callId: "before-fork", toolName: "read", args: { for: "T1" }, shareCp: 100 }).charged).toBe(true);

		// R1: active Goal, outer MAIN turn.
		const r1 = await parentRequest(await host.runModelCall(root, host.rootCtx));

		// Same-session sync DevOps task -> yield back to MAIN.
		const syncArgs = {
			context: "shared wire context",
			sync: {
				agent: "devops",
				name: "wire",
				task: "Exercise the sync scope.",
				solutionSpace: "single sync step",
			},
			async: [],
		};
		appendParent(toolCallMessage("sync-task", "task", syncArgs, 10));
		const syncResult = await taskTool.execute("sync-task", syncArgs, undefined, undefined, host.rootCtx);
		expect(syncResult.isError).toBeUndefined();
		expect(syncResult.content[0].text).toContain("Entered sync devops");
		appendParent(toolResultMessage("sync-task", "task", syncResult, 11));
		const r2 = await parentRequest(await host.runModelCall(root, host.rootCtx));

		const syncYieldArgs = {
			data: { marker: "SYNC_YIELD_OK" },
			error: null,
		};
		appendParent(toolCallMessage("sync-yield", "yield", syncYieldArgs, 12));
		const syncYield = await yieldTool.execute(
			"sync-yield",
			syncYieldArgs,
			undefined,
			undefined,
			host.rootCtx,
		);
		expect(syncYield.isError).toBeUndefined();
		expect(syncYield.content[0].text).toContain("Exited sync devops");
		appendParent(toolResultMessage("sync-yield", "yield", syncYield, 13));
		// R3 is the parent frame immediately before the QA fork; its messages
		// must be the exact prefix of the QA child's first wire request.
		const p = await parentRequest(await host.runModelCall(root, host.rootCtx));
		const forkTools = wireTools(root);
		// Simulate the host committing the frame it just used for the parent request.
		root.sessionManager.appendCustomEntry("committed-head", {
			version: "19.8.2",
			modelKey: "fake\u0000fake-model\u0000",
			systemPrompt: [...root.systemPrompt],
			wire: {
				modelKey: "fake\u0000fake-model\u0000",
				tools: forkTools,
				standby: [],
				dialect: undefined,
				intentTracing: false,
				pruned: false,
			},
		});

		// Dispatch async QA; R4 captures the fork pointer before its own receipt.
		const qaArgs = {
			context: "wire QA fork",
			sync: {
				agent: "devops",
				name: "wire-front",
				task: "Exercise the sync foreground before QA fork.",
				solutionSpace: "single sync step",
			},
			async: [
				{
					agent: "qa",
					name: "wire",
					task: "QA-WITNESS-FORK",
					solutionSpace: "verify wire prefix parity",
				},
			],
		};
		appendParent(toolCallMessage("qa-task", "task", qaArgs, 14));
		const qaStart = await taskTool.execute("qa-task", qaArgs, undefined, undefined, host.rootCtx);
		expect(qaStart.isError).toBeUndefined();
		appendParent(toolResultMessage("qa-task", "task", qaStart, 15));
		const qaSyncExit = await yieldTool.execute(
			"qa-sync-exit",
			{ data: { done: true }, error: null },
			undefined,
			undefined,
			host.rootCtx,
		);
		expect(qaSyncExit.isError).toBeUndefined();
		const r4 = await parentRequest(await host.runModelCall(root, host.rootCtx));

		// Natural idle stop parks the parent while QA is still running.
		appendParent(textMessage("assistant", "Waiting for QA.", 16));
		await host.fire("session_stop", { hostAwaitingAsyncWork: true }, host.rootCtx);
		expect(rootStation.admitToolAction({ callId: "after-fork", toolName: "read", args: { for: "T1" }, shareCp: 100 }).charged).toBe(true);
		releaseChild();
		await childDone;
		expect(childBudgetWitness).toEqual({ initial: 2, spent: 4, errors: [], viewSpent: 4 });
		expect(rootStation.todoBudgetSnapshot().items[0].spent).toBe(4);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(host.deliveredAsyncResults).toEqual([{ id: "qa-wire", status: "completed" }]);

		// R5: official async-result wake arrives; parent history stays append-only.
		const wakeMsg = textMessage("user", "<system-notice>qa-wire completed</system-notice>", 17);
		const r5 = await parentRequest(await host.runModelCall(root, host.rootCtx, [wakeMsg]));
		appendParent(wakeMsg);

		// Goal completion through the wrapped native goal tool.
		const completeArgs = { op: "complete" };
		appendParent(toolCallMessage("goal-complete", "goal", completeArgs, 18));
		const completeResult = await goalTool.execute(
			"goal-complete",
			completeArgs,
			undefined,
			undefined,
			host.rootCtx,
		);
		expect(completeResult.isError).toBeUndefined();
		expect(completeResult.content[0].text).toContain("Status: complete");
		appendParent(toolResultMessage("goal-complete", "goal", completeResult, 19));
		const r6 = await parentRequest(await host.runModelCall(root, host.rootCtx));

		expect(childWireRequest).not.toBeNull();
		expect(childCtx).not.toBeNull();
		expect(root.goalRuntime.state?.goal?.status).toBe("complete");

		// Parent history is append-only with stable tools and route fields across
		// DevOps sync exit, QA fork/wake, and Goal completion.
		const parentFrames = [r1, r2, p, r4, r5, r6];
		const strip = ({ messages, tools, ...rest }) => rest;
		const routeKeys = [];
		for (let index = 0; index < parentFrames.length; index += 1) {
			const frame = parentFrames[index];
			routeKeys.push(wireRouteKey(frame, host.rootCtx.model));
			if (index === 0) continue;
			const before = parentFrames[index - 1];
			expect(frame.messages.length).toBeGreaterThanOrEqual(before.messages.length);
			expect(frame.messages.slice(0, before.messages.length)).toEqual(before.messages);
			expect(frame.tools).toEqual(before.tools);
			expect(strip(frame)).toEqual(strip(before));
		}
		expect(new Set(routeKeys).size).toBe(1);
		expect(routeKeys[0]).not.toBeNull();
		expect(JSON.stringify(p.messages)).toContain("Exited sync devops");
		expect(JSON.stringify(p.messages)).not.toContain("QA-WITNESS-FORK");

		// QA child wire request has the exact parent prefix, tools, and request
		// configuration, including inherited prompt_cache_key route behavior.
		expect(childWireRequest.messages.slice(0, p.messages.length)).toEqual(p.messages);
		expect(childWireRequest.tools).toEqual(p.tools);
		if (cacheKeyEnabled) {
			expect(childWireRequest.prompt_cache_key).toBe("wire-cache-key");
		} else {
			expect(childWireRequest.prompt_cache_key).toBeUndefined();
			expect(host.spawnedSubSessions[0].session.agent.promptCacheKey).toBe(root.sessionId);
		}
		expect(JSON.parse(wireRouteKey(childWireRequest, childCtx.model)).slice(0, 6)).toEqual(
			JSON.parse(routeKeys[0]).slice(0, 6),
		);
		expect(JSON.stringify(childWireRequest.messages)).toContain("Exercise QA prefix parity offline.");
		expect(JSON.stringify(childWireRequest.messages)).toContain("Ticket Station Method");

		// Exactly one independent child JSONL exists on disk and holds ZERO
		// copied parent history.
		const subDir = path.join(dir, "sessions", "main");
		const subFiles = fs.readdirSync(subDir);
		expect(subFiles).toEqual(["qa-wire.jsonl"]);
		const childDisk = fs.readFileSync(path.join(subDir, subFiles[0]), "utf8");
		expect(childDisk).not.toContain("Exercise QA prefix parity offline.");
		expect(childDisk).not.toContain("Ticket Station Method");
		expect(childDisk).not.toContain("herdchestra.worker-todo");
		// Compare with committed-head at the fork, not the live native roster after Goal completes.
		expect(host.spawnedSubSessions[0].session.agent.wireTools?.tools).toEqual(forkTools);
		expect(host.spawnedSubSessions).toHaveLength(1);
		expect(host.spawnedSubSessions[0].session.disposed).toBe(true);
	}

	for (const cacheKeyEnabled of [false, true]) {
		test(`parent/child wire parity, append-only transitions, and zero-copy JSONL (cache_key=${Number(cacheKeyEnabled)})`, async () => {
			await runWireScenario(cacheKeyEnabled);
		});
	}
});
