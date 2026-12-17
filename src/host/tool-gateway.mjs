// Direct-call tool gateway.
//
// Host and MCP tools retain their native descriptions so native mode is 100%
// transparent, with one intentional exception: `wait` has no tool status while
// Herdchestra is loaded. When Steward is engaged, every direct tool call shares
// the exact same admission policy, Goal wrapping, write serialization, and
// outer-Steward read warning.

import {
	roleRestrictionWarning,
	stewardToolPolicy,
	withStewardWarning,
} from "../core/domain/tool-policy.mjs";
import { cwdOf, jsonSchemaOf, sessionOf } from "./adapter.mjs";
import { record } from "./diagnostics.mjs";
import { executeWrappedGoalTool } from "./goal-adapter.mjs";
import { sanitizeNativeYieldArgs } from "../core/tickets/control-ticket.mjs";
import { abortedError, isWriteTool, serializeWrite } from "./write-serialization.mjs";

const CONTROL_TOOL_NAMES = new Set(["task", "yield"]);
const WAIT_TOOL_NAME = "wait";

const SNAPSHOTS = new WeakMap();
const ORIGINALS = new WeakMap();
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

export const WAIT_UNAVAILABLE_TEXT =
	"There is no `wait` tool. If running/ready subagents, a pending wake, or other host background work can wake you, end your reply and let the host steer-wake you on settlement; do not poll. If an active Goal has no background work, keep working or complete the Goal. Otherwise finish normally.";

function waitUnavailableResult() {
	return errorToolResult("TOOL_UNAVAILABLE", WAIT_UNAVAILABLE_TEXT, { tool: "wait" });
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
	try {
		const engine = getEngine?.();
		if (!engine) return null;
		if (typeof engine.hasStation === "function" && !engine.hasStation(ctx)) return null;
		if (typeof engine.peekStation === "function") return engine.peekStation(ctx) ?? null;
		if (typeof engine.station === "function") return engine.station(ctx) ?? null;
	} catch {
		// No station bound yet.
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
	if (policy?.denied === true) {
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
		if (name === WAIT_TOOL_NAME) return waitUnavailableResult();
		const station = resolveStation(getEngine, ctx);
		if (!station || station.stewardMode?.() === "native") {
			return await nativeGoalCall(station, name, args, () =>
				rawExecute.call(this, callId, args, signal, onUpdate, ctx),
			);
		}
		// `yield` itself must pierce this gate so a retry reaches the control
		// ticket and receives the structured ALREADY_DELIVERED verdict instead
		// of a host-side ReferenceError (missing `errorResult` import).
		if (station.isTurnTerminated?.() && name !== "yield") {
			return errorToolResult(
				"TURN_TERMINATED",
				`Turn already terminated by yield: "${name}" is no longer available.`,
				{ tool: name },
			);
		}

		// Control tools (`task`, `yield`) route directly to their station commands.
		// In a worker, `task` returns an optimistic role reminder without dispatching;
		// `yield` exits subscopes or applies context relaxation outside a scope, and
		// delegates native structured payloads to `ctx.invokeTool`.
		const projection = projectionForAdmission(station, ctx);
		const phase = phaseOf(station, projection);
		if (CONTROL_TOOL_NAMES.has(name)) {
			return await rawExecute.call(this, callId, args, signal, onUpdate, ctx);
		}

		// Role restrictions are optimistic: run the tool and attach a reminder
		// instead of failing the call closed.
		const policy = admissionPolicyFor(name, args, phase, projection);
		if (name === "goal") {
			const result = await executeWrappedGoalTool(
				args,
				ctx,
				station,
				{ execute: (...rest) => rawExecute.apply(this, rest) },
				{ callId, signal, onUpdate },
			);
			return withStewardWarning(result, policy);
		}
		const result = await runUnderlying(name, this, rawExecute, callId, args, signal, onUpdate, ctx);
		return withStewardWarning(result, policy);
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

function wrapRoster(agent, getEngine) {
	if (!agent) return null;
	const tools = toolsOf(agent);
	if (!tools) return null;
	const hasControl = tools.some((tool) => tool && CONTROL_TOOL_NAMES.has(tool.name));
	if (!hasControl) {
		for (const tool of tools) {
			if (tool?.name === WAIT_TOOL_NAME) wrapDirectTool(tool, getEngine);
			else wrapWriteTool(tool);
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
	return SNAPSHOTS.get(agent) ?? wrapRoster(agent, getEngine);
}

export function prepareToolWrappers(getEngine, ctx) {
	try {
		return wrapRoster(agentOf(ctx), getEngine);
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
			if (CONTROL_TOOL_NAMES.has(name) || name === WAIT_TOOL_NAME) continue;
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
		if (name === WAIT_TOOL_NAME) return Promise.resolve(waitUnavailableResult());
		const engine = getEngine?.() ?? null;
		const entry = entryFor(ctx, name);
		const tool = entry?.tool ?? null;
		const rawExecute = entry?.original?.execute ?? tool?.execute;

		if (name === "goal") {
			const station = engine?.peekStation?.(ctx) ?? null;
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
			return Promise.resolve(goalPromise).then((result) => withStewardWarning(result, policy));
		}

		if ((name === "task" || name === "yield") && typeof ctx?.invokeTool === "function") {
			// When `js` (`api.task(...)` / `api.yield(...)`) delegates a plain native
			// call back through `host.tools.execute`, prefer the host's official
			// `ctx.invokeTool` seam so we invoke the shadowed built-in. Herd's
			// `yield` carries herd-only `key`/`relax` roots the native tool
			// rejects, so sanitize before invoking; `task` passes through.
			const nativeArgs = name === "yield" ? sanitizeNativeYieldArgs(args) : args;
			return ctx.invokeTool(nativeArgs, { signal: signal ?? undefined, onUpdate: onUpdate ?? undefined });
		}

		if (!tool || typeof rawExecute !== "function") {
			throw new Error(`Tool "${name}" is not available in this turn.`);
		}

		const station = resolveStation(getEngine, ctx);
		let policy = null;
		if (station && station.stewardMode?.() !== "native") {
			const projection = projectionForAdmission(station, ctx);
			policy = admissionPolicyFor(name, args, phaseOf(station, projection), projection);
		}

		return Promise.resolve(
			runUnderlying(name, tool, rawExecute, callId, args, signal, onUpdate, ctx),
		).then((result) => withStewardWarning(result, policy));
	}

	return { listSpecs, execute };
}
