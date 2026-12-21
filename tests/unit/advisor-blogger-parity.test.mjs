// Adversarial RED test suite for Herdchestra host-side parity over omp v19.8.2
// advisor/blogger defects (R1-R6). All fixes live inside Herdchestra without
// touching oh-my-pi. Uses namespace imports so every requirement group reports
// its own exact RED instead of failing at module load time.

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as blogDomain from "../../src/core/domain/blog.mjs";
import * as bloggerBridge from "../../src/host/blogger-bridge.mjs";
import { wireExtension } from "../../src/host/wiring.mjs";
import { ADVISOR_CONSTITUTION_START } from "../../src/core/domain/advisor-constitution.mjs";
import { advisorConstitutionBlock, injectSystemPrompt, loadConstitution, SYSTEM_PROMPT_START } from "../../src/core/prompts.mjs";

const TERMINAL_ABORT = Symbol.for("pi-agent-core.terminal-tool-result");

const OMP_SYSTEM_LITERALS = Object.freeze({
	silencePreferred: "- Silence preferred when agent on track.",
	neverRestate:
		"- NEVER restate information agent has, including seen errors: type errors, LSP diagnostics, failed builds/tests, lint.",
	wipWithhold:
		"- `[in progress — more steps follow]` update heading: agent mid-turn. Withhold critique of partial work; only raise `blocker` for unrecoverable side effect actively executing now.",
	genericSilent:
		"Advise only on concrete technical risk or transcript-evident execution failure; generic uncertainty, vague unease, user-intent ambiguity → SILENT.",
});

const OMP_ADVISE_TOOL_LITERAL = "Use sparingly; stay silent when nothing matters.";

let seq = 0;
function tmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "herd-adv-parity-"));
}
function uniqueId(label) {
	seq += 1;
	return `${label}-${process.pid}-${Date.now()}-${seq}`;
}

function makeAdvisorClass() {
	class FakeAgent {
		constructor({
			tools = [{ name: "advise", description: OMP_ADVISE_TOOL_LITERAL }],
			systemPrompt = [
				"Header untouched.",
				OMP_SYSTEM_LITERALS.silencePreferred,
				OMP_SYSTEM_LITERALS.neverRestate,
				OMP_SYSTEM_LITERALS.wipWithhold,
				OMP_SYSTEM_LITERALS.genericSilent,
				"Footer untouched.",
			],
			telemetry = undefined,
			streamFn = undefined,
		} = {}) {
			this.events = [];
			this.prompts = [];
			this.steered = [];
			this.aborts = [];
			this.streamCalls = [];
			this.telemetry = telemetry;
			this.state = {
				tools,
				systemPrompt,
				isStreaming: false,
				messages: [],
			};
			this.streamFn =
				streamFn ??
				((model, context, options) => {
					this.streamCalls.push({ model, context, options });
					return "stream-ok";
				});
		}

		setTools(tools) {
			this.events.push("setTools");
			this.state.tools = tools;
		}

		setSystemPrompt(prompt) {
			this.events.push("setSystemPrompt");
			this.state.systemPrompt = prompt;
		}

		commitWireTools() {
			this.events.push("commitWireTools");
		}

		prompt(input) {
			this.prompts.push(input);
			return Promise.resolve();
		}

		steer(message) {
			this.steered.push(message);
		}

		abort(reason, options) {
			this.aborts.push({ reason, options });
		}

		reset() {
			this.state.messages = [];
		}

		replaceMessages(messages) {
			this.state.messages = messages.slice();
		}
	}
	return FakeAgent;
}

function makeSessionClass(FakeAgent) {
	class FakeAgentSession {
		constructor({ id, cwd, advisor = null }) {
			this.sessionId = id;
			this.cwd = cwd;
			this.advisor = advisor;
			this.agent = new FakeAgent({ tools: [{ name: "read" }, { name: "task" }, { name: "yield" }] });
			this.custom = [];
			this.entries = [];
			this.seq = 0;
			this.enabled = advisor !== null;
			this.sessionManager = {
				getSessionId: () => this.sessionId,
				getCwd: () => this.cwd,
				getBranch: () => [
					...this.entries,
					...this.custom.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })),
				],
				getHeader: () => ({ id: this.sessionId, cwd: this.cwd }),
				appendMessage: (message) => {
					this.seq += 1;
					const mid = `m-${this.seq}`;
					this.entries.push({ type: "message", id: mid, message });
					return mid;
				},
				appendCustomEntry: (type, data) => this.custom.push({ type, data }),
			};
		}

		getAdvisorAgent() {
			return this.advisor;
		}

		isAdvisorEnabled() {
			return this.enabled;
		}

		setAdvisorEnabled(value, builder) {
			this.enabled = value;
			if (typeof builder === "function") builder(this);
			return this.enabled;
		}

		toggleAdvisorEnabled(builder) {
			return this.setAdvisorEnabled(!this.enabled, builder);
		}

		applyAdvisorConfigs(configs, builder) {
			if (typeof builder === "function") builder(this, configs);
			return Array.isArray(configs) ? configs.length : 0;
		}

		setAdvisorContextPrompt(_prompt, builder) {
			if (typeof builder === "function") builder(this);
		}
	}
	return FakeAgentSession;
}

function promptText(agent) {
	return Array.isArray(agent.state.systemPrompt) ? agent.state.systemPrompt.join("\n") : String(agent.state.systemPrompt);
}

function toolByName(agent, name) {
	return agent.state.tools.find((t) => t?.name === name);
}

function makeWireTools(api, names) {
	if (api === "openai-completions") {
		return names.map((name) => ({
			type: "function",
			function: { name, description: `${name} desc`, parameters: { type: "object", properties: {} } },
		}));
	}
	return names.map((name) => ({
		name,
		description: `${name} desc`,
		input_schema: { type: "object", properties: {} },
	}));
}

function createWiringHarness({ id, cwd, advisor = null, modelApi = "openai-completions" }) {
	const hooks = new Map();
	const FakeAgent = makeAdvisorClass();
	const FakeSession = makeSessionClass(FakeAgent);
	const session = new FakeSession({ id, cwd, advisor });
	const settings = {
		rawValue: () => undefined,
		writeValue: () => {},
	};
	const model = { api: modelApi, provider: "openai", id: "gpt-5.4" };
	session.model = model;
	session.settings = settings;
	session.getAgentId = () => "Main";
	session.getEnabledToolNames = () => [];
	session.getActiveToolNames = () => [];
	session.sendUserMessage = async () => {};
	session.abort = () => {};
	session.agent.id = "Main";
	session.agent.kind = "main";
	session.agent.depth = 0;
	session.agent.addBeforeModelCallHook = () => () => {};
	session.agent.clearAllQueues = () => {};

	const ctx = {
		session,
		sessionManager: session.sessionManager,
		agent: session.agent,
		model,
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
		registerTool() {},
		registerCommand() {},
		sendUserMessage: (text, opts) => session.sendUserMessage(text, opts),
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
	return { FakeAgent, session, ctx, engine, fire, model };
}

function textsOf(input) {
	return (Array.isArray(input) ? input : []).map((msg) =>
		(msg.content ?? []).map((block) => block.text ?? "").join(""),
	);
}

describe("R1: multi-advisor capture, isolation, broadcast, prefix feed, and async rebuild attribution", () => {
	test("installAdvisorCapture captures all [0..N] advisors via sync entry points, ignores primary/non-advisor agents, broadcasts across siblings, feeds inherited prefix once each, and unregisters all on reset", async () => {
		expect(typeof bloggerBridge.installAdvisorCapture).toBe("function");
		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		bloggerBridge.installAdvisorCapture(FakeSession, FakeAgent.prototype);

		const cwd = tmpDir();
		const sessionId = uniqueId("roster");
		const session = new FakeSession({ id: sessionId, cwd, advisor: null });
		bloggerBridge.attachBlogger(session, { agent: { id: "Main" } });

		const advisors = [];
		const nonAdvisorSideAgent = new FakeAgent({ tools: [{ name: "read" }] });

		session.applyAdvisorConfigs([{ name: "default" }, { name: "security" }], (s) => {
			// Primary and non-advisor side agents committing wire tools must never be promoted.
			s.agent.commitWireTools();
			nonAdvisorSideAgent.commitWireTools();

			const a0 = new FakeAgent({ telemetry: { agent: { id: `${sessionId}-advisor` } } });
			const a1 = new FakeAgent({ telemetry: { agent: { id: `${sessionId}-advisor-security` } } });
			s.advisor = a0; // getAdvisorAgent() only ever exposes advisor[0]
			a0.commitWireTools();
			a1.commitWireTools();
			advisors.push(a0, a1);
		});

		expect(session.agent.state.tools.map((t) => t.name)).toEqual(["read", "task", "yield"]);
		expect(nonAdvisorSideAgent.state.tools.map((t) => t.name)).toEqual(["read"]);

		for (const adv of advisors) {
			expect(adv.state.tools.map((t) => t.name)).toEqual(["advise", "blog", "BlogGet"]);
			expect(promptText(adv)).toContain(blogDomain.BLOGGER_PROMPT_START);
			expect(toolByName(adv, "advise").description).not.toBe(OMP_ADVISE_TOOL_LITERAL);
		}

		// advisor[0] appends -> advisor[1] receives broadcast, advisor[0] does not echo to itself.
		const app = await toolByName(advisors[0], "blog").execute("c1", { append: { q: "roster?", a: "two advisors" }, keep: [] });
		expect(app.details.id).toBe(1);
		await advisors[0].prompt("delta0");
		await advisors[1].prompt("delta1");
		expect(textsOf(advisors[0].prompts.at(-1)).some((t) => t.includes("blog-broadcast"))).toBe(false);
		expect(textsOf(advisors[1].prompts.at(-1)).some((t) => t.includes('op="append" id="1"'))).toBe(true);

		// feedInheritedPrefixContext delivers once per pointer to EACH advisor.
		const pointer = { kind: "memory" };
		const worker = {
			role: () => "worker",
			prefixPointer: pointer,
			isPrefixRetired: () => false,
			materializeParentPrefix: () => [{ role: "user", content: [{ type: "text", text: "parent rule" }] }],
		};
		expect(bloggerBridge.feedInheritedPrefixContext(session, worker)).toBe(2);
		expect(bloggerBridge.feedInheritedPrefixContext(session, worker)).toBe(0);
		await advisors[0].prompt("d0");
		await advisors[1].prompt("d1");
		expect(textsOf(advisors[0].prompts.at(-1)).some((t) => t.includes('kind="inherited-prefix"'))).toBe(true);
		expect(textsOf(advisors[1].prompts.at(-1)).some((t) => t.includes('kind="inherited-prefix"'))).toBe(true);

		// resetBlogSession unregisters every advisor on the session.
		bloggerBridge.resetBlogSession(session);
		const freshStation = bloggerBridge.blogStationFor(session);
		freshStation.registerBlogger("outsider", { label: "out", deliver: () => {} });
		const before0 = advisors[0].prompts.length;
		const before1 = advisors[1].prompts.length;
		freshStation.append("after reset", "should not reach detached advisors", { source: "outsider" });
		await advisors[0].prompt("after0");
		await advisors[1].prompt("after1");
		expect(advisors[0].prompts.length).toBe(before0 + 1);
		expect(advisors[1].prompts.length).toBe(before1 + 1);
		expect(textsOf(advisors[0].prompts.at(-1)).some((t) => t.includes("after reset"))).toBe(false);
		expect(textsOf(advisors[1].prompts.at(-1)).some((t) => t.includes("after reset"))).toBe(false);
	});

	test("async microtask rebuilds without a sync call stack attribute via telemetry.agent.id without cross-session leakage", async () => {
		expect(typeof bloggerBridge.installAdvisorCapture).toBe("function");
		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		bloggerBridge.installAdvisorCapture(FakeSession, FakeAgent.prototype);

		const cwd = tmpDir();
		const idA = uniqueId("sessA");
		const idB = uniqueId("sessB");
		const sessA = new FakeSession({ id: idA, cwd, advisor: null });
		const sessB = new FakeSession({ id: idB, cwd, advisor: null });
		bloggerBridge.attachBlogger(sessA, { agent: { id: "MainA" } });
		bloggerBridge.attachBlogger(sessB, { agent: { id: "MainB" } });

		// Simulate async microtask rebuild (no active sync entry point on the stack).
		const { advA, advB } = await Promise.resolve().then(() => {
			const a = new FakeAgent({ telemetry: { agent: { id: `${idA}-advisor-perf` } } });
			const b = new FakeAgent({ telemetry: { agent: { id: `${idB}-advisor` } } });
			a.commitWireTools();
			b.commitWireTools();
			return { advA: a, advB: b };
		});

		expect(advA.state.tools.map((t) => t.name)).toEqual(["advise", "blog", "BlogGet"]);
		expect(advB.state.tools.map((t) => t.name)).toEqual(["advise", "blog", "BlogGet"]);

		const resA = await toolByName(advA, "blog").execute("a1", { append: { q: "ownerA", a: "onlyA" }, keep: [] });
		const resB = await toolByName(advB, "blog").execute("b1", { append: { q: "ownerB", a: "onlyB" }, keep: [] });
		expect(resA.details.id).toBe(1);
		expect(resB.details.id).toBe(1);
		expect(bloggerBridge.blogStationFor(sessA).get(1)?.q).toBe("ownerA");
		expect(bloggerBridge.blogStationFor(sessB).get(1)?.q).toBe("ownerB");
	});
});

describe("R2: advise-only terminal abort suppression", () => {
	const cases = [
		{ name: "TERMINAL_TOOL_RESULT_ABORT_REASON is swallowed", reason: TERMINAL_ABORT, options: undefined, expectedCount: 0 },
		{ name: "supersede reason passes through", reason: "advisor review superseded", options: undefined, expectedCount: 1 },
		{
			name: "context-window Error passes through",
			reason: new Error("Advisor review stopped at its context window"),
			options: undefined,
			expectedCount: 1,
		},
		{ name: "loop-guard reason passes through", reason: "loop-guard", options: { force: true }, expectedCount: 1 },
		{ name: "undefined reason passes through", reason: undefined, options: undefined, expectedCount: 1 },
	];

	test.each(cases)("$name", ({ reason, options, expectedCount }) => {
		expect(bloggerBridge.TERMINAL_TOOL_RESULT_ABORT_REASON).toBe(TERMINAL_ABORT);
		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		const advisor = new FakeAgent();
		const session = new FakeSession({ id: uniqueId("r2"), cwd: tmpDir(), advisor });
		expect(bloggerBridge.attachBlogger(session, { agent: { id: "Main" } })).toBe(true);

		advisor.abort(reason, options);
		expect(advisor.aborts).toHaveLength(expectedCount);
		if (expectedCount === 1) {
			expect(advisor.aborts[0].reason).toBe(reason);
			expect(advisor.aborts[0].options).toBe(options);
		}
	});
});

describe("R3: before_provider_request isolation (streamFn + wiring toolWindow guard)", () => {
	const streamCases = [
		{
			name: "strips function onPayload without mutating caller options",
			options: { onPayload: () => ({}), otherOpt: 1 },
			expectStrip: true,
		},
		{ name: "passes through options without onPayload", options: { otherOpt: 2 }, expectStrip: false },
		{ name: "passes through undefined options", options: undefined, expectStrip: false },
		{
			name: "passes through non-function onPayload",
			options: { onPayload: "not-a-fn", otherOpt: 3 },
			expectStrip: false,
		},
	];

	test.each(streamCases)("streamFn: $name", ({ options, expectStrip }) => {
		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		const advisor = new FakeAgent();
		const session = new FakeSession({ id: uniqueId("r3a"), cwd: tmpDir(), advisor });
		expect(bloggerBridge.attachBlogger(session, { agent: { id: "Main" } })).toBe(true);

		const originalRef = options;
		const originalOnPayload = options?.onPayload;
		expect(advisor.streamFn("m", { messages: [] }, options)).toBe("stream-ok");
		expect(advisor.streamCalls).toHaveLength(1);
		const received = advisor.streamCalls[0].options;
		if (expectStrip) {
			expect(received.onPayload).toBeUndefined();
			expect(received.otherOpt).toBe(1);
			expect(originalRef.onPayload).toBe(originalOnPayload);
			expect(received).not.toBe(originalRef);
		} else {
			expect(received).toBe(originalRef);
		}
	});

	const apiCases = ["openai-completions", "anthropic-messages"];
	test.each(apiCases)("wiring before_provider_request isolates advisor/side payloads (%s)", async (api) => {
		const cwd = tmpDir();
		const h = createWiringHarness({ id: uniqueId("r3b"), cwd, modelApi: api });
		await h.fire("session_start", {});
		const station = h.engine.station(h.ctx);
		station.onOfficialGoalUpdated(
			{ id: "g-r3", status: "active" },
			{ enabled: true, goal: { id: "g-r3", status: "active" } },
		);
		expect(station.stewardMode()).toBe("dispatch");

		// Adversarial order: advisor fires FIRST (before primary initializes toolWindow).
		const advisorPayload = {
			model: h.model.id,
			messages: [],
			tools: makeWireTools(api, ["advise", "blog", "read"]),
		};
		const sideNoTask = {
			model: h.model.id,
			messages: [],
			tools: makeWireTools(api, ["yield", "read"]),
		};
		const sideNoYield = {
			model: h.model.id,
			messages: [],
			tools: makeWireTools(api, ["task", "read"]),
		};
		expect(await h.fire("before_provider_request", { payload: advisorPayload })).toBeUndefined();
		expect(await h.fire("before_provider_request", { payload: sideNoTask })).toBeUndefined();
		expect(await h.fire("before_provider_request", { payload: sideNoYield })).toBeUndefined();
		expect(station.toolWindow.routeKey).toBeNull();
		expect(station.toolWindow.order).toEqual([]);

		// Normal primary payload with task + yield initializes the frozen window.
		const primary1 = {
			model: h.model.id,
			messages: [],
			tools: makeWireTools(api, ["task", "yield", "read", "mcp_a"]),
		};
		await h.fire("before_provider_request", { payload: primary1 });
		expect(station.toolWindow.order).toEqual(["task", "yield", "read", "mcp_a"]);

		// Interleaved advisor and side payloads must not pollute toolWindow or emit fake notices.
		expect(await h.fire("before_provider_request", { payload: advisorPayload })).toBeUndefined();
		expect(await h.fire("before_provider_request", { payload: sideNoTask })).toBeUndefined();
		expect(station.toolWindow.pendingNotice).toBeNull();

		// Removing mcp_a on a genuine primary payload still freezes & emits <tool-availability-update>.
		const primary2 = {
			model: h.model.id,
			messages: [],
			tools: makeWireTools(api, ["task", "yield", "read"]),
		};
		const rewritten = await h.fire("before_provider_request", { payload: primary2 });
		expect(rewritten.tools.map((t) => (api === "openai-completions" ? t.function.name : t.name))).toEqual([
			"task",
			"yield",
			"read",
			"mcp_a",
		]);
		const receipt = station.prepareReceipt(h.ctx);
		expect(receipt.content[0].text).toContain("<tool-availability-update>");
		expect(receipt.content[0].text).toContain("mcp_a");
		expect(receipt.content[0].text).not.toContain("blog");
		expect(receipt.content[0].text).not.toContain("advise");
	});
});

describe("R4: system prompt & advise tool description rewrite + wire tool re-commit", () => {
	test("rewriteAdvisorSystemPromptForBlogger scopes all 4 omp silence literals to advise-only for string and string[] idempotently", () => {
		expect(typeof blogDomain.rewriteAdvisorSystemPromptForBlogger).toBe("function");
		const lines = [
			"Header untouched.",
			OMP_SYSTEM_LITERALS.silencePreferred,
			OMP_SYSTEM_LITERALS.neverRestate,
			OMP_SYSTEM_LITERALS.wipWithhold,
			OMP_SYSTEM_LITERALS.genericSilent,
			"Footer untouched.",
		];

		const strOnce = blogDomain.rewriteAdvisorSystemPromptForBlogger(lines.join("\n"));
		const strTwice = blogDomain.rewriteAdvisorSystemPromptForBlogger(strOnce);
		expect(strTwice).toBe(strOnce);
		for (const literal of Object.values(OMP_SYSTEM_LITERALS)) {
			expect(strOnce).not.toContain(literal);
		}
		expect(strOnce).toContain("Header untouched.");
		expect(strOnce).toContain("Footer untouched.");
		expect(strOnce).toMatch(/blog/i);

		const arrOnce = blogDomain.rewriteAdvisorSystemPromptForBlogger(lines);
		const arrTwice = blogDomain.rewriteAdvisorSystemPromptForBlogger(arrOnce);
		expect(Array.isArray(arrOnce)).toBe(true);
		expect(arrTwice).toEqual(arrOnce);
		expect(arrOnce.join("\n")).toBe(strOnce);
	});

	test("rewriteAdviseToolDescription is idempotent; promoteAdvisor clones advise without mutating the shared object and commits wire tools after setTools", () => {
		expect(typeof blogDomain.rewriteAdviseToolDescription).toBe("function");
		const d1 = blogDomain.rewriteAdviseToolDescription(OMP_ADVISE_TOOL_LITERAL);
		const d2 = blogDomain.rewriteAdviseToolDescription(d1);
		expect(d2).toBe(d1);
		expect(d1).not.toContain(OMP_ADVISE_TOOL_LITERAL);
		expect(d1).toMatch(/\bblog\b|SSOT blog/i);

		const sharedAdviseTool = { name: "advise", description: OMP_ADVISE_TOOL_LITERAL };
		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		const advisor = new FakeAgent({ tools: [sharedAdviseTool] });
		const session = new FakeSession({ id: uniqueId("r4"), cwd: tmpDir(), advisor });

		expect(bloggerBridge.attachBlogger(session, { agent: { id: "Main" } })).toBe(true);
		// Original shared tool object must remain untouched.
		expect(sharedAdviseTool.description).toBe(OMP_ADVISE_TOOL_LITERAL);
		const promotedAdvise = toolByName(advisor, "advise");
		expect(promotedAdvise).not.toBe(sharedAdviseTool);
		expect(promotedAdvise.description).toBe(d1);

		const setIdx = advisor.events.indexOf("setTools");
		const commitIdx = advisor.events.lastIndexOf("commitWireTools");
		expect(setIdx).toBeGreaterThanOrEqual(0);
		expect(commitIdx).toBeGreaterThan(setIdx);
		// Guard against runaway recursion.
		expect(advisor.events.length).toBeLessThan(10);
	});
});

describe("R5: per-turn agent.prompt reminder and cache/compatibility preservation", () => {
	test("appends BLOGGER_REVIEW_REMINDER idempotently on Session update strings & AgentMessage[] without mutating originals, and leaves plain deltas untouched", async () => {
		expect(typeof blogDomain.BLOGGER_REVIEW_REMINDER).toBe("string");
		expect(typeof blogDomain.appendBloggerReviewReminder).toBe("function");

		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		const advisor = new FakeAgent();
		const session = new FakeSession({ id: uniqueId("r5"), cwd: tmpDir(), advisor });
		bloggerBridge.attachBlogger(session, { agent: { id: "Main" } });

		// 1. Plain string deltas remain byte-identical (blog-ssot.test.mjs:314,447).
		await advisor.prompt("delta");
		expect(advisor.prompts.at(-1)).toBe("delta");
		await advisor.prompt("birth receipt delta");
		expect(advisor.prompts.at(-1)).toBe("birth receipt delta");

		// 2. Session update string gets reminder once (idempotent).
		const updateStr = "### Session update\n\nAgent ran read.";
		const remOnce = blogDomain.appendBloggerReviewReminder(updateStr);
		const remTwice = blogDomain.appendBloggerReviewReminder(remOnce);
		expect(remOnce).toContain(blogDomain.BLOGGER_REVIEW_REMINDER);
		expect(remTwice).toBe(remOnce);
		await advisor.prompt(updateStr);
		expect(advisor.prompts.at(-1)).toBe(remOnce);

		// 3. AgentMessage[] (final and WIP) never mutates source array or message objects.
		for (const tail of ["Agent edited foo.mjs.", "Agent mid-step.\n\n---\n\n[in progress — more steps follow]"]) {
			const originalChunks = [
				{ role: "user", content: [{ type: "text", text: "### Session update\n\nfirst chunk" }] },
				{ role: "user", content: [{ type: "text", text: tail }] },
			];
			const snapshot = structuredClone(originalChunks);
			const outOnce = blogDomain.appendBloggerReviewReminder(originalChunks);
			const outTwice = blogDomain.appendBloggerReviewReminder(outOnce);
			expect(originalChunks).toEqual(snapshot);
			expect(outOnce.length).toBe(originalChunks.length + 1);
			expect(outOnce.at(-1).role).toBe("user");
			expect(textsOf([outOnce.at(-1)])[0]).toContain(blogDomain.BLOGGER_REVIEW_REMINDER);
			expect(outTwice).toEqual(outOnce);
		}

		// 4. Ordering with pending broadcast: [...pending, ...originalChunks, reminder].
		const station = bloggerBridge.blogStationFor(session);
		station.registerBlogger("peer", { label: "peer", deliver: () => {} });
		station.append("peer update", "durable truth", { source: "peer" });
		const chunks = [{ role: "user", content: [{ type: "text", text: "### Session update\n\nstep" }] }];
		await advisor.prompt(chunks);
		const sent = advisor.prompts.at(-1);
		const sentTexts = textsOf(sent);
		expect(sentTexts).toHaveLength(3);
		expect(sentTexts[0]).toContain("blog-broadcast");
		expect(sentTexts[1]).toBe("### Session update\n\nstep");
		expect(sentTexts[2]).toContain(blogDomain.BLOGGER_REVIEW_REMINDER);
		station.unregisterBlogger("peer");
	});
});

describe("R6: wiring immediately re-promotes rebuilt advisors on mid-turn lifecycle hooks", () => {
	const hookCases = ["context", "assistant_message", "message_end"];
	test.each(hookCases)("hook '%s' promotes a newly replaced advisor before next before_agent_start", async (hook) => {
		const h = createWiringHarness({ id: uniqueId(`r6-${hook}`), cwd: tmpDir(), advisor: null });
		const adv1 = new h.FakeAgent();
		h.session.advisor = adv1;
		h.session.enabled = true;
		await h.fire("session_start", {});
		expect(promptText(adv1)).toContain(blogDomain.BLOGGER_PROMPT_START);

		// Mid-turn rebuild replaces session.advisor with a bare Agent.
		const adv2 = new h.FakeAgent();
		h.session.advisor = adv2;
		expect(adv2.state.tools.map((t) => t.name)).toEqual(["advise"]);

		const payload =
			hook === "context"
				? { messages: [] }
				: hook === "assistant_message"
					? { message: { role: "assistant", content: [] } }
					: { message: { role: "assistant", content: [] } };
		await h.fire(hook, payload);

		expect(adv2.state.tools.map((t) => t.name)).toEqual(["advise", "blog", "BlogGet"]);
		expect(promptText(adv2)).toContain(blogDomain.BLOGGER_PROMPT_START);
	});
});

describe("R7 (adversarial edge cases): detach/re-attach, -advisor- slug collision, and cross-station re-promote", () => {
	test("resetBlogSession followed by attachBlogger re-registers the same advisor so it receives broadcasts again", async () => {
		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		const adv = new FakeAgent();
		const session = new FakeSession({ id: uniqueId("reattach"), cwd: tmpDir(), advisor: adv });
		bloggerBridge.attachBlogger(session, { agent: { id: "Main" } });

		bloggerBridge.resetBlogSession(session);
		expect(bloggerBridge.attachBlogger(session, { agent: { id: "Main" } })).toBe(true);

		const station = bloggerBridge.blogStationFor(session);
		station.registerBlogger("peer", { label: "peer", deliver: () => {} });
		station.append("after reattach", "must arrive", { source: "peer" });
		await adv.prompt("check");
		expect(textsOf(adv.prompts.at(-1)).some((t) => t.includes("after reattach"))).toBe(true);
		station.unregisterBlogger("peer");
	});

	test("async rebuild with slug containing '-advisor-' still attributes to the registered primary session", async () => {
		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		bloggerBridge.installAdvisorCapture(FakeSession, FakeAgent.prototype);

		const cwd = tmpDir();
		const sessionId = uniqueId("sessPrefix");
		const decoys = new FakeSession({ id: `${sessionId}-advisor-my`, cwd, advisor: null });
		const owner = new FakeSession({ id: sessionId, cwd, advisor: null });
		bloggerBridge.attachBlogger(decoys, { agent: { id: "Decoy" } });
		bloggerBridge.attachBlogger(owner, { agent: { id: "Owner" } });

		const adv = await Promise.resolve().then(() => {
			const a = new FakeAgent({ telemetry: { agent: { id: `${sessionId}-advisor-my-advisor-bot` } } });
			a.commitWireTools();
			return a;
		});

		expect(adv.state.tools.map((t) => t.name)).toEqual(["advise", "blog", "BlogGet"]);
		await toolByName(adv, "blog").execute("x1", { append: { q: "belongs-to-owner?", a: "yes" }, keep: [] });
		// If greedy regex picked decoy `${sessionId}-advisor-my`, owner's station stays empty!
		expect(bloggerBridge.blogStationFor(owner).get(1)?.q).toBe("belongs-to-owner?");
		expect(bloggerBridge.blogStationFor(decoys).get(1)).toBeNull();
	});
});

describe("R8: class-based advise tool wrapping and immediate session_compact systemPrompt sync", () => {
	test("promoteAdvisor preserves prototype execute, private fields, instanceof, and spreadable description on class-based AdviseTool", async () => {
		class OmpAdviseTool {
			#secret = "omp-private-state";
			constructor() {
				this.name = "advise";
				this.description = OMP_ADVISE_TOOL_LITERAL;
				this.parameters = { type: "object", properties: { text: { type: "string" } } };
				this.calls = [];
			}
			get label() {
				return "Advise";
			}
			async execute(toolCallId, params) {
				this.calls.push({ toolCallId, params, secret: this.#secret });
				return { content: [{ type: "text", text: `${this.#secret}:${params.text}` }] };
			}
		}

		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		const rawAdvise = new OmpAdviseTool();
		const adv = new FakeAgent({ tools: [rawAdvise] });
		const session = new FakeSession({ id: uniqueId("adv-proto"), cwd: tmpDir(), advisor: adv });

		expect(bloggerBridge.attachBlogger(session, { agent: { id: "Main" } })).toBe(true);
		const wrapped = toolByName(adv, "advise");

		expect(wrapped).toBeDefined();
		expect(wrapped).toBeInstanceOf(OmpAdviseTool);
		expect(wrapped.label).toBe("Advise");
		expect(wrapped.description).not.toBe(OMP_ADVISE_TOOL_LITERAL);
		expect(wrapped.description).toContain("with blog in this review");
		expect(rawAdvise.description).toBe(OMP_ADVISE_TOOL_LITERAL);
		expect(typeof wrapped.execute).toBe("function");
		expect(wrapped.execute).toBe(wrapped.execute);

		const direct = await wrapped.execute("c1", { text: "direct" });
		expect(direct.content[0].text).toBe("omp-private-state:direct");

		const { execute } = wrapped;
		const destructured = await execute("c2", { text: "destructured" });
		expect(destructured.content[0].text).toBe("omp-private-state:destructured");
		expect(rawAdvise.calls).toHaveLength(2);

		const spread = { ...wrapped };
		expect(spread.name).toBe("advise");
		expect(spread.parameters).toEqual(rawAdvise.parameters);
		expect(spread.description).toBe(wrapped.description);
	});

	test("promoteAdvisor does not bind callable parameter validators or non-method function properties", async () => {
		const SCHEMA_TAG = Symbol("schema-tag");
		const makeCallableValidator = () => {
			const fn = (input) => ({ valid: typeof input?.text === "string", input });
			fn.type = "object";
			fn.properties = { text: { type: "string" } };
			fn.toJsonSchema = () => ({ type: "object", properties: fn.properties });
			fn[SCHEMA_TAG] = "ark-like";
			Object.setPrototypeOf(fn, null);
			return fn;
		};

		const ownParameters = makeCallableValidator();
		const getterValidator = makeCallableValidator();
		const plainOwnCallback = (x) => x;

		class OmpAdviseToolWithCallableSchema {
			#tag = "ok";
			constructor() {
				this.name = "advise";
				this.description = OMP_ADVISE_TOOL_LITERAL;
				this.parameters = ownParameters;
				this.validate = plainOwnCallback;
			}
			get schemaValidator() {
				return getterValidator;
			}
			async execute(_id, params) {
				return { content: [{ type: "text", text: `${this.#tag}:${params.text}` }] };
			}
		}

		const FakeAgent = makeAdvisorClass();
		const FakeSession = makeSessionClass(FakeAgent);
		const rawAdvise = new OmpAdviseToolWithCallableSchema();
		const adv = new FakeAgent({ tools: [rawAdvise] });
		const session = new FakeSession({ id: uniqueId("adv-callable-schema"), cwd: tmpDir(), advisor: adv });

		expect(bloggerBridge.attachBlogger(session, { agent: { id: "Main" } })).toBe(true);
		const wrapped = toolByName(adv, "advise");

		// Callable schema/validator objects and own function fields must be returned verbatim (never .bind()'d).
		expect(typeof ownParameters).toBe("function");
		expect(ownParameters.bind).toBeUndefined();
		expect(wrapped.parameters).toBe(ownParameters);
		expect(wrapped.parameters.type).toBe("object");
		expect(wrapped.parameters[SCHEMA_TAG]).toBe("ark-like");
		expect(wrapped.parameters.toJsonSchema()).toEqual({ type: "object", properties: { text: { type: "string" } } });
		expect(wrapped.parameters({ text: "hi" })).toEqual({ valid: true, input: { text: "hi" } });
		expect(wrapped.schemaValidator).toBe(getterValidator);
		expect(wrapped.validate).toBe(plainOwnCallback);

		// Prototype execute still works with ES private fields.
		const out = await wrapped.execute("c1", { text: "works" });
		expect(out.content[0].text).toBe("ok:works");
	});

	test.each([
		{ kind: "array", initial: () => ["Base system prompt."] },
		{ kind: "string", initial: () => "Base system prompt." },
	])(
		"mid-tool-loop session_compact updates live agent systemPrompt ($kind) immediately without waiting for before_agent_start",
		async ({ initial }) => {
			const cwd = tmpDir();
			const FakeAgent = makeAdvisorClass();
			const adv = new FakeAgent();
			const h = createWiringHarness({ id: uniqueId("compact-sync"), cwd, advisor: adv });
			h.session.agent.state.systemPrompt = initial();

			// Initial turn starts with empty blog snapshot.
			const start1 = await h.fire("before_agent_start", { systemPrompt: h.session.agent.state.systemPrompt });
			if (start1?.systemPrompt !== undefined) h.session.agent.setSystemPrompt(start1.systemPrompt);

			// Blogger appends entry #1 mid-turn, then compaction fires mid-tool-loop (no before_agent_start).
			await toolByName(adv, "blog").execute("b1", { append: { q: "mid-loop?", a: "swap immediately" }, keep: [] });
			const callsBefore = h.session.agent.events.filter((e) => e === "setSystemPrompt").length;
			await h.fire("session_compact", {});

			expect(h.session.agent.events.filter((e) => e === "setSystemPrompt").length).toBe(callsBefore + 1);
			expect(promptText(h.session.agent)).toContain("#### #1 mid-loop?\nswap immediately");

			// Second mid-loop compaction replaces snapshot in place (no duplicate managed block).
			await toolByName(adv, "blog").execute("b2", { append: { q: "second?", a: "replaced in place" }, keep: [1] });
			await h.fire("session_compact", {});
			const afterSecond = promptText(h.session.agent);
			expect(afterSecond).toContain("#### #1 mid-loop?\nswap immediately");
			expect(afterSecond).toContain("#### #2 second?\nreplaced in place");
			expect(afterSecond.split(blogDomain.BLOG_SNAPSHOT_START).length - 1).toBe(1);

			// Unchanged compaction is a no-op and does not call setSystemPrompt again.
			const callsAfterSecond = h.session.agent.events.filter((e) => e === "setSystemPrompt").length;
			await h.fire("session_compact", {});
			expect(h.session.agent.events.filter((e) => e === "setSystemPrompt").length).toBe(callsAfterSecond);

			// Next before_agent_start with the already-updated systemPrompt is idempotent.
			const currentPrompt = h.session.agent.state.systemPrompt;
			const nextStart = await h.fire("before_agent_start", { systemPrompt: currentPrompt });
			if (nextStart?.systemPrompt !== undefined) {
				expect(promptText({ state: { systemPrompt: nextStart.systemPrompt } }).split(blogDomain.BLOG_SNAPSHOT_START).length - 1).toBe(1);
			}

			// Dropping all entries and compacting removes the stale snapshot block immediately.
			bloggerBridge.blogStationFor(h.session).drop(1);
			bloggerBridge.blogStationFor(h.session).drop(2);
			await h.fire("session_compact", {});
			expect(promptText(h.session.agent)).not.toContain(blogDomain.BLOG_SNAPSHOT_START);
		},
	);
});

test("Independent Criticizer constitution retains rigorous verification and excludes solver roles", () => {
	const block = advisorConstitutionBlock();
	for (const retained of ["### Review planning", "observable consequence", "do not dispatch", "native advice and silence policy", "use Algorithm G to expand each finding", "separate independent axes", "high-risk intersections", "skip impossible and provably equivalent combinations", "least costly check that discriminates", "label hypotheses separately", "would fail without the claimed behavior", "a sync yield hands control back", "an async progress update does not establish completion", "Try to disprove your own findings", "Follow the evidence and test analogous cases", "Test each candidate independently", "Group verified impacts of the same root cause"]) {
		expect(block.toLowerCase()).toContain(retained.toLowerCase());
	}
	for (const removed of ["#### Mode: MAIN", "#### Mode: SCOUT", "**Reconnoiter", "### Algorithm G:", "### Verification economy"]) {
		expect(block).not.toContain(removed);
	}
	const verifier = loadConstitution().core
		.match(/^### Verifier rigor: ferocious and audacious\n[\s\S]*?(?=^### )/m)?.[0]
		.trim();
	expect(verifier).toBeTruthy();
	expect(block).toContain(verifier);
	expect(block).toContain("Derive adversarial minimal inputs from the specification and test the real artifact against them");
	expect(block).toContain("Treat every claim as unverified until your hardest counterexample fails to break it.");
	const solver = injectSystemPrompt("unchanged prompt");
	for (const original of Object.values(loadConstitution())) expect(solver).toContain(original);
	expect(solver).not.toContain(ADVISOR_CONSTITUTION_START);
});

test("Advisor and inherited sub-advisor get one system block through attachment, reset and compaction", () => {
	const FakeAgent = makeAdvisorClass();
	const FakeSession = makeSessionClass(FakeAgent);
	const cwd = tmpDir();
	const advisor = new FakeAgent();
	const root = new FakeSession({ id: uniqueId("constitution-root"), cwd, advisor });
	const subAdvisor = new FakeAgent();
	const sub = new FakeSession({ id: uniqueId("constitution-sub"), cwd, advisor: subAdvisor });
	bloggerBridge.attachBlogger(root, { agent: { id: "MAIN" } });
	bloggerBridge.inheritBlog(sub, root, "SUB");
	bloggerBridge.attachBlogger(sub, { agent: { id: "SUB", kind: "subagent" } });
	for (const [session, watcher] of [[root, advisor], [sub, subAdvisor]]) {
		bloggerBridge.attachBlogger(session);
		watcher.reset();
		watcher.replaceMessages([{ role: "compactionSummary", summary: "synthetic" }]);
		const text = promptText(watcher);
		expect(text.split(ADVISOR_CONSTITUTION_START).length - 1).toBe(1);
		expect(text).toContain(advisorConstitutionBlock());
		expect(text).toContain(blogDomain.BLOGGER_PROMPT_START);
		expect(text).toContain("## Your role: criticizer");
		expect(text).toContain("## Herdchestra constitution for criticizer");
		expect(text).not.toContain("## You are also the SSOT blogger");
		expect(text).toContain("silence preferred");
		expect(promptText(session.agent)).not.toContain(ADVISOR_CONSTITUTION_START);
	}
});

test("shared preamble opens solver and standalone Criticizer constitutions exactly once", () => {
	const expected = "You are a member of Tsinghua University’s core research team. The following is the constitution you must follow.";
	expect(loadConstitution().preamble).toBe(expected);
	const solver = injectSystemPrompt(injectSystemPrompt("native test prompt"));
	expect(solver.split(expected)).toHaveLength(2);
	expect(solver.slice(SYSTEM_PROMPT_START.length).trimStart()).toStartWith(expected);
	const criticizer = advisorConstitutionBlock();
	expect(criticizer.split(expected)).toHaveLength(2);
	expect(criticizer.slice(ADVISOR_CONSTITUTION_START.length).trimStart()).toStartWith(expected);
});
