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
