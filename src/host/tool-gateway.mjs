// Direct-call tool gateway.
//
// Host and MCP tools retain their native descriptions so native mode is 100%
// transparent. While Herdchestra is engaged, `wait` is an immediate no-op
// (never the blocking native wait). When Steward is engaged, every direct
// tool call shares the exact same admission policy, Goal wrapping, write
// serialization, and outer-Steward read warning.

import {
	roleRestrictionWarning,
	stewardToolPolicy,
	withStewardWarning,
	isSubagentContext,
	taskRefusal,
} from "../core/domain/tool-policy.mjs";
import { cwdOf, jsonSchemaOf, sessionOf } from "./adapter.mjs";
import { record } from "./diagnostics.mjs";
import { executeWrappedGoalTool } from "./goal-adapter.mjs";
import { appendRelaxAnnotation, hasRelaxAnnotation } from "../core/domain/relax.mjs";
import { executeControlTicket, sanitizeNativeYieldArgs } from "../core/tickets/control-ticket.mjs";
import { abortedError, isWriteTool, serializeWrite } from "./write-serialization.mjs";

const CONTROL_TOOL_NAMES = new Set(["task", "yield"]);
const WAIT_TOOL_NAME = "wait";

const SNAPSHOTS = new WeakMap();
const ORIGINALS = new WeakMap();
const BOUND_CONTEXTS = new WeakMap();
const WRAPPED_DIRECT = new WeakSet();
const WRAPPED_WRITE = new WeakSet();
const WRAPPED_EXECUTES = new WeakSet();

function errorToolResult(code, text, extra = {}) {
	return {
		isError: true,
		content: [{ type: "text", text }],
		details: { code, ...extra },
	};
}

export const WAIT_NOOP_TEXT =
	"Wait is a no-op in Herdchestra: end your reply and let the host wake you when subagents settle. Do not poll.";

// Engaged `wait` must never block on native wait. It deliberately does NOT
// use `stopLoop`, which only herd's own yield/park results may carry; the
// sole-call natural end is decided in afterToolCall from the success shape.
function waitNoopResult() {
	return {
		content: [{ type: "text", text: WAIT_NOOP_TEXT }],
		details: { noOp: true, tool: "wait" },
	};
}

// Append the relax annotation at the very end of a tool result, reusing the
// steward-warning appendage: `NUL+BOM` separator, then the existing warning
// (when any) followed by the visible-call count note. The count is taken
// after the call has executed, from the station's composed visible context;
// relax applies in every station mode, so the count is annotated in all of
// them (native included).
function withRelaxAnnotation(result, station, ctx, policy) {
	if (hasRelaxAnnotation(result)) return result;
	const warning =
		typeof policy === "string" ? policy : policy?.warning ?? policy?.reminder ?? null;
	if (!station || typeof station.countVisibleToolCalls !== "function") {
		return withStewardWarning(result, policy);
	}
	let visibleCount = 0;
	try {
		visibleCount = station.countVisibleToolCalls(ctx) ?? 0;
	} catch {
		visibleCount = 0;
	}
	return appendRelaxAnnotation(result, { warning, visibleCount });
}

// Native tools may have no extension context. Only use the roster owner
// when the caller supplied no session or agent identity of its own.
function ownerContext(ctx, tool) {
	if (ctx?.sessionManager || ctx?.session || ctx?.agent?.id || isSubagentContext(ctx)) return ctx;
	return BOUND_CONTEXTS.get(tool) ?? ctx;
}

function toolsOf(agent) {
	const tools = agent?.state?.tools;
	return Array.isArray(tools) ? tools : null;
}

function agentOf(ctx) {
	try {
		return sessionOf(ctx)?.agent ?? ctx?.agent ?? null;
	} catch {
		return null;
	}
}

function toolCwdOf(tool) {
	try {
		const fromManager = tool?.session?.sessionManager?.getCwd?.();
		if (typeof fromManager === "string" && fromManager !== "") return fromManager;
	} catch {
		// Ignore host getter error.
	}
	try {
		const cwd = tool?.session?.cwd;
		if (typeof cwd === "string" && cwd !== "") return cwd;
	} catch {
		// Ignore host getter error.
	}
	return null;
}

function captureOriginal(tool) {
	let original = ORIGINALS.get(tool);
	if (!original) {
		original = {
			description: typeof tool?.description === "string" ? tool.description : "",
			execute: tool?.execute,
		};
		ORIGINALS.set(tool, original);
	}
	return original;
}

function runUnderlying(name, tool, rawExecute, callId, args, signal, onUpdate, ctx) {
	const run = () => {
		if (signal?.aborted) throw abortedError(signal);
		return rawExecute.call(tool, callId, args, signal, onUpdate, ctx);
	};
	if (!isWriteTool(name)) return run();
	const cwd = cwdOf(ctx) ?? toolCwdOf(tool);
	return serializeWrite(name, args, cwd, run, signal);
}

function resolveStation(getEngine, ctx) {
	return getEngine()?.peekStation?.(ctx) ?? null;
}

function intercept(name, station, ctx) {
	const mode = station?.stewardMode();
	if (name === "task" && (mode === "worker" || mode === "sync" || isSubagentContext(ctx))) {
		return taskRefusal();
	}
	if (!station || mode === "native") return null;
	if (name === WAIT_TOOL_NAME) return waitNoopResult();
	if (name !== "yield" && station.isTurnTerminated?.()) {
		return errorToolResult("TURN_TERMINATED", `Turn already terminated by yield: "${name}" is no longer available.`, { tool: name });
	}
	return null;
}

function projectionForAdmission(station, ctx) {
	if (typeof station.admittedProjection === "function") return station.admittedProjection(ctx);
	if (typeof station.peekProjection === "function") return station.peekProjection(ctx);
	if (typeof station.projectionFor === "function") return station.projectionFor(ctx);
	return null;
}

function phaseOf(station, projection) {
	return station?.stewardMode?.() ?? projection?.state?.stewardMode ?? null;
}

function admissionPolicyFor(name, args, phase, projection) {
	const mode = projection?.mode ?? null;
	const policy = stewardToolPolicy(name, args, phase, mode);
	if (typeof policy?.warning === "string" && policy.warning !== "") return policy;
	const tools = Array.isArray(projection?.tools) ? projection.tools : null;
	if (tools !== null && !tools.includes(name)) {
		return { denied: false, warning: roleRestrictionWarning(name, mode) };
	}
	return policy ?? { denied: false, warning: null };
}

async function nativeGoalCall(station, name, args, execute) {
	if (name !== "goal" || args?.op !== "create" || typeof station?.beginNativeModelGoal !== "function") {
		return await execute();
	}
	const marker = station.beginNativeModelGoal();
	let accepted = false;
	try {
		const result = await execute();
		accepted = !result?.isError;
		return result;
	} finally {
		station.endNativeModelGoalAttempt(marker, accepted);
	}
}

function wrapWriteTool(tool) {
	if (!tool || typeof tool !== "object") return false;
	if (WRAPPED_WRITE.has(tool) || WRAPPED_DIRECT.has(tool)) return false;
	const name = tool.name;
	if (!isWriteTool(name)) return false;
	const original = captureOriginal(tool);
	const rawExecute = original.execute;
	if (typeof rawExecute !== "function" || WRAPPED_EXECUTES.has(rawExecute)) return false;
	const wrapped = function execute(callId, args, signal, onUpdate, ctx) {
		return runUnderlying(name, this, rawExecute, callId, args, signal, onUpdate, ctx);
	};
	WRAPPED_EXECUTES.add(wrapped);
	try {
		tool.execute = wrapped;
	} catch {
		return false;
	}
	if (tool.execute !== wrapped) return false;
	WRAPPED_WRITE.add(tool);
	return true;
}

function wrapDirectTool(tool, getEngine) {
	if (!tool || typeof tool !== "object") return false;
	const name = tool.name;
	if (typeof name !== "string" || name === "") return false;
	const original = captureOriginal(tool);
	if (WRAPPED_DIRECT.has(tool)) return true;

	if (WRAPPED_WRITE.has(tool)) {
		try {
			tool.execute = original.execute;
		} catch {
			return false;
		}
		WRAPPED_WRITE.delete(tool);
	}

	const rawExecute = original.execute;
	if (typeof rawExecute !== "function") return false;

	const wrapped = async function execute(callId, args, signal, onUpdate, ctx) {
		const owner = ownerContext(ctx, tool);
		const station = resolveStation(getEngine, owner);
		const intercepted = intercept(name, station, owner);
		if (intercepted) return withRelaxAnnotation(intercepted, station, owner, null);
		// The registered control tools already resolve the station and call the
		// control ticket. Keep the host-provided native invoker on their context.
		if (CONTROL_TOOL_NAMES.has(name)) {
			const result = await rawExecute.call(this, callId, args, signal, onUpdate, ctx);
			return withRelaxAnnotation(result, station, owner, null);
		}
		if (!station || station.stewardMode() === "native") {
			return nativeGoalCall(station, name, args, () =>
				rawExecute.call(this, callId, args, signal, onUpdate, ctx),
			);
		}
		const projection = projectionForAdmission(station, owner);
		const phase = phaseOf(station, projection);

		// Role restrictions are optimistic: run the tool and attach a reminder
		// instead of failing the call closed.
		const policy = admissionPolicyFor(name, args, phase, projection);
		if (name === "goal") {
			const result = await executeWrappedGoalTool(
				args,
				owner,
				station,
				{ execute: (...rest) => rawExecute.apply(this, rest) },
				{ callId, signal, onUpdate },
			);
			return withRelaxAnnotation(result, station, owner, policy);
		}
		const result = await runUnderlying(name, this, rawExecute, callId, args, signal, onUpdate, ctx);
		return withRelaxAnnotation(result, station, owner, policy);
	};

	WRAPPED_EXECUTES.add(wrapped);
	try {
		tool.execute = wrapped;
	} catch {
		return false;
	}
	if (tool.execute !== wrapped) return false;
	WRAPPED_DIRECT.add(tool);
	return true;
}

function wrapRoster(agent, getEngine, ctx) {
	if (!agent) return null;
	const tools = toolsOf(agent);
	if (!tools) return null;
	const hasControl = tools.some((tool) => tool && CONTROL_TOOL_NAMES.has(tool.name));
	if (!hasControl) {
		// Roster-less sessions still need the engaged `wait` noop interceptor;
		// other tools keep only write serialization here.
		for (const tool of tools) {
			if (tool?.name === WAIT_TOOL_NAME) {
				BOUND_CONTEXTS.set(tool, ctx);
				wrapDirectTool(tool, getEngine);
			} else wrapWriteTool(tool);
		}
		return null;
	}

	let snapshot = SNAPSHOTS.get(agent);
	if (!snapshot) {
		snapshot = new Map();
		SNAPSHOTS.set(agent, snapshot);
	}
	const visible = new Set();
	for (const tool of tools) {
		if (!tool || typeof tool.name !== "string" || tool.name === "") {
			continue;
		}
		visible.add(tool.name);
		BOUND_CONTEXTS.set(tool, ctx);
		const original = captureOriginal(tool);
		wrapDirectTool(tool, getEngine);
		snapshot.set(tool.name, { tool, original });
	}
	for (const name of [...snapshot.keys()]) {
		if (!visible.has(name)) snapshot.delete(name);
	}
	return snapshot;
}

function snapshotFor(getEngine, ctx) {
	const agent = agentOf(ctx);
	if (!agent) return null;
	return SNAPSHOTS.get(agent) ?? wrapRoster(agent, getEngine, ctx);
}

export function prepareToolWrappers(getEngine, ctx) {
	try {
		return wrapRoster(agentOf(ctx), getEngine, ctx);
	} catch (error) {
		record("activation", error, { phase: "tool-gateway" });
		return null;
	}
}

export function installToolGateway(pi, getEngine = () => null) {
	const apply = (_event, ctx) => {
		prepareToolWrappers(getEngine, ctx);
		return undefined;
	};
	for (const event of ["session_start", "before_agent_start", "context"]) {
		try {
			pi.on(event, apply);
		} catch {
			// Continue registering the remaining lifecycle hooks.
		}
	}
}

export function createToolGateway(getEngine = () => null) {
	function entryFor(ctx, name) {
		const snapshot = snapshotFor(getEngine, ctx);
		const fromSnapshot = snapshot?.get(name);
		if (fromSnapshot) return fromSnapshot;
		const tools = toolsOf(agentOf(ctx));
		const tool = tools?.find((item) => item?.name === name) ?? null;
		if (!tool) return null;
		return { tool, original: captureOriginal(tool) };
	}

	function listSpecs(ctx) {
		const snapshot = snapshotFor(getEngine, ctx);
		const specs = [];
		if (!snapshot) return specs;
		for (const [name, entry] of snapshot) {
			if (CONTROL_TOOL_NAMES.has(name)) continue;
			specs.push({
				name,
				description: entry?.original?.description ?? "",
				parameters: jsonSchemaOf(entry?.tool) ?? { type: "object" },
			});
		}
		specs.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
		return specs;
	}

	function execute(name, callId, args, signal, onUpdate, ctx) {
		if (typeof name !== "string" || name === "") {
			throw new Error("Tool dispatch requires a tool name.");
		}
		const station = resolveStation(getEngine, ctx);
		const intercepted = intercept(name, station, ctx);
		if (intercepted) return Promise.resolve(withRelaxAnnotation(intercepted, station, ctx, null));
		if (name === "task" || (station && name === "yield")) {
			const controlStation = station ?? getEngine()?.station?.(ctx);
			return executeControlTicket(controlStation, name, args, { callId, ctx, signal, onUpdate }).then(
				(result) => withRelaxAnnotation(result, station, ctx, null),
			);
		}
		const entry = entryFor(ctx, name);
		const tool = entry?.tool ?? null;
		const rawExecute = entry?.original?.execute ?? tool?.execute;
		if (name === "goal") {
			let policy = null;
			if (station && station.stewardMode?.() !== "native") {
				const projection = projectionForAdmission(station, ctx);
				policy = admissionPolicyFor(name, args, phaseOf(station, projection), projection);
			}
			const goalPromise =
				station?.stewardMode?.() === "native" && typeof rawExecute === "function"
					? nativeGoalCall(station, name, args, () =>
							rawExecute.call(tool, callId, args, signal, onUpdate, ctx),
						)
					: executeWrappedGoalTool(
							args,
							ctx,
							station,
							typeof rawExecute === "function"
								? { execute: (...rest) => rawExecute.apply(tool, rest) }
								: null,
							{ callId, signal, onUpdate },
						);
			return Promise.resolve(goalPromise).then((result) => withRelaxAnnotation(result, station, ctx, policy));
		}

		if (name === "yield" && typeof ctx?.invokeTool === "function") {
			const nativeArgs = sanitizeNativeYieldArgs(args);
			return ctx.invokeTool(nativeArgs, { signal: signal ?? undefined, onUpdate: onUpdate ?? undefined });
		}

		if (!tool || typeof rawExecute !== "function") {
			throw new Error(`Tool "${name}" is not available in this turn.`);
		}

		let policy = null;
		if (station && station.stewardMode?.() !== "native") {
			const projection = projectionForAdmission(station, ctx);
			policy = admissionPolicyFor(name, args, phaseOf(station, projection), projection);
		}

		return Promise.resolve(
			runUnderlying(name, tool, rawExecute, callId, args, signal, onUpdate, ctx),
		).then((result) => withRelaxAnnotation(result, station, ctx, policy));
	}

	return { listSpecs, execute };
}
