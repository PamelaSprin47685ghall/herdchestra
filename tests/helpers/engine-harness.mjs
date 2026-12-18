// Shared composable host and engine factories for core test suites.
//
// Each factory starts from a working, realistic default (a representative host
// tool roster, memory-backed prefix capture, no-op diagnostics) and accepts
// targeted option overrides. Tests should pass only the differences they care
// about instead of copying the same fake host boilerplate.

import { createEngine } from "../../src/core/engine.mjs";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";

export const DEFAULT_TOOL_NAMES = Object.freeze([
	"read",
	"write",
	"bash",
	"grep",
	"glob",
	"eval",
	"ask",
	"goal",
	"task",
	"yield",
]);

const CONTROLLED_TOOL_NAMES = Object.freeze([
	"read",
	"write",
	"edit",
	"bash",
	"lsp",
	"goal",
]);

const NULL_PREFIX = Object.freeze({
	capture: () => null,
	materialize: () => [],
});

const MEMORY_PREFIX = Object.freeze({
	capture: (_ctx, live, parkedIds) =>
		createMemoryPointer({
			messages: live ?? [],
			excludeToolCallIds: [...(parkedIds ?? [])],
		}),
	materialize: (pointer) => (pointer?.kind === "memory" ? pointer.messages : []),
});

function toolSpecs(toolNames) {
	return toolNames.map((name) => ({
		name,
		description: `${name} tool`,
		parameters: { type: "object" },
	}));
}

function prefixFor(option) {
	if (option === "memory" || option === undefined) return MEMORY_PREFIX;
	if (option && typeof option === "object") return { ...NULL_PREFIX, ...option };
	return NULL_PREFIX;
}

/**
 * Compose a fake host port object for StewardStation/WorkerStation/engine tests.
 *
 * Accepts an array of tool names (legacy positional form) or an options object:
 *   { toolNames?, messages?, messagesOf?, prefix?: "memory" | "none" | object,
 *     session?, tools?, report?, ...extra }
 */
export function makeFakeHost(input = DEFAULT_TOOL_NAMES, overrides = {}) {
	let options;
	if (Array.isArray(input)) options = { toolNames: input, ...overrides };
	else if (typeof input === "string") options = { toolNames: [input], ...overrides };
	else options = { ...(input ?? {}), ...(overrides ?? {}) };

	const {
		toolNames = DEFAULT_TOOL_NAMES,
		messages,
		messagesOf,
		prefix = "memory",
		session: sessionOverrides,
		tools: toolsOverrides,
		report: reportOverrides,
		...extra
	} = options;

	const names = Array.isArray(toolNames) ? toolNames : DEFAULT_TOOL_NAMES;
	const readMessages =
		typeof messagesOf === "function"
			? messagesOf
			: Array.isArray(messages)
				? () => messages
				: (ctx) => (Array.isArray(ctx?.messages) ? ctx.messages : []);

	return {
		...extra,
		tools: {
			listSpecs: () => toolSpecs(names),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			...(toolsOverrides ?? {}),
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
			messagesOf: readMessages,
			...(sessionOverrides ?? {}),
		},
		prefix: prefixFor(prefix),
		report: { record: () => {}, ...(reportOverrides ?? {}) },
	};
}

/**
 * Create an engine backed by a fake host, exposing the control tools and a
 * context factory that records native tool forwarding.
 */
export function makeEngine(options = {}) {
	const {
		host,
		hostOptions,
		tickets = {},
		env,
		wakeCoalesceMs,
		sessionId = "sync-main",
		agentId = "Main",
		messages = [],
	} = options;

	const nativeCalls = [];
	const engineConfig = {
		host: host ?? makeFakeHost(hostOptions ?? {}),
		tickets,
	};
	if (env !== undefined) engineConfig.env = env;
	if (wakeCoalesceMs !== undefined) engineConfig.wakeCoalesceMs = wakeCoalesceMs;

	const engine = createEngine(engineConfig);
	const taskTool = engine.tools.find((tool) => tool.name === "task");
	const yieldTool = engine.tools.find((tool) => tool.name === "yield");

	const makeCtx = (overrides = {}) => ({
		sessionManager: { id: sessionId },
		agent: { id: agentId },
		messages: Array.isArray(messages) ? [...messages] : [],
		invokeTool: async (params, opts) => {
			nativeCalls.push({ params, opts });
			return { content: [{ type: "text", text: "native-ok" }], details: { accepted: true } };
		},
		...overrides,
	});

	return { engine, taskTool, yieldTool, nativeCalls, makeCtx };
}

/**
 * Engine harness for coalesced-wake tests: each spawned worker waits on an
 * externally resolved gate, reports the gate payload as its prose, then calls
 * `yield`. Exposes steered wake texts, the gates map, observed launch specs,
 * and an event-based `waitForSteer(count, timeoutMs)` helper.
 */
export function createControlledEngine(wakeCoalesceMs, env = {}, options = {}) {
	const steered = [];
	const gates = new Map();
	const observedSpecs = [];
	const steerWaiters = [];

	function settleSteerWaiters() {
		for (let index = steerWaiters.length - 1; index >= 0; index -= 1) {
			const waiter = steerWaiters[index];
			if (steered.length >= waiter.count) {
				steerWaiters.splice(index, 1);
				clearTimeout(waiter.timer);
				waiter.resolve(steered.length);
			}
		}
	}

	const engine = createEngine({
		host:
			options.host ??
			makeFakeHost({
				toolNames: options.toolNames ?? CONTROLLED_TOOL_NAMES,
				prefix: "memory",
				...(options.hostOptions ?? {}),
			}),
		env,
		wakeCoalesceMs,
		tickets: {
			canSteer: true,
			steer: (text) => {
				steered.push(text);
				settleSteerWaiters();
				return true;
			},
			createWorkerSubSession: async ({ scopeId, role, workerModel, workerThinking }) => {
				observedSpecs.push({ scopeId, role, workerModel, workerThinking });
				const session = {
					agent: { state: { stopReason: "stop", messages: [] } },
					prompt: async () => {
						const report = await new Promise((resolve) => {
							gates.set(scopeId, resolve);
						});
						session.agent.state.messages.push({
							role: "assistant",
							content: [{ type: "text", text: report }],
							stopReason: "stop",
						});
						const yieldTool = engine.tools.find((tool) => tool.name === "yield");
						await yieldTool.execute(
							"call-brk",
							{ data: { done: true }, error: null },
							undefined,
							undefined,
							{ agent: { id: scopeId } },
						);
					},
				};
				return { ok: true, session };
			},
			disposeSubSession: async () => {},
		},
	});

	function waitForSteer(count = 1, timeoutMs = 1000) {
		if (steered.length >= count) return Promise.resolve(steered.length);
		return new Promise((resolve, reject) => {
			const waiter = { count, resolve, timer: null };
			waiter.timer = setTimeout(() => {
				const index = steerWaiters.indexOf(waiter);
				if (index >= 0) steerWaiters.splice(index, 1);
				reject(
					new Error(
						`Timed out after ${timeoutMs}ms waiting for steer #${count}; received ${steered.length} steer(s). Pending worker gates: ${[...gates.keys()].join(", ") || "none"}.`,
					),
				);
			}, timeoutMs);
			waiter.timer.unref?.();
			steerWaiters.push(waiter);
		});
	}

	return { engine, steered, gates, observedSpecs, waitForSteer };
}

/**
 * Wait for a synchronous condition to become true, polling with a bounded
 * deadline. Throws a descriptive error naming the awaited condition on timeout.
 */
export async function waitForCondition(
	predicate,
	{ timeoutMs = 1000, intervalMs = 5, label = "condition" } = {},
) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (predicate()) return;
		if (Date.now() >= deadline) {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.`);
		}
		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
}
