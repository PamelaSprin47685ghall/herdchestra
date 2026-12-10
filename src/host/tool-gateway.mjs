// Direct-call tool gateway & `js` tool bridge.
//
// Host and MCP tools retain their native descriptions so native mode is 100%
// transparent. When Steward is engaged, every direct tool call and every
// `api.<name>()` call inside `js` shares the exact same admission policy,
// Goal wrapping, write serialization, and outer-Steward read warning.

import { inspectWireTool } from "../core/domain/tool-window.mjs";
import { isSyncPhase } from "../core/domain/flight.mjs";
import { stewardToolPolicy, withStewardWarning } from "../core/domain/tool-policy.mjs";
import { cwdOf, jsonSchemaOf, sessionOf, settingsFor } from "./adapter.mjs";
import { record } from "./diagnostics.mjs";
import { executeWrappedGoalTool } from "./goal-adapter.mjs";
import { abortedError, isWriteTool, serializeWrite } from "./write-serialization.mjs";

const JS_TOOL_NAME = "js";
const CONTROL_TOOL_NAMES = new Set(["todo", "break", "relax", "rg_select", "bash_select"]);

const SNAPSHOTS = new WeakMap();
const ORIGINALS = new WeakMap();
const WRAPPED_DIRECT = new WeakSet();
const WRAPPED_WRITE = new WeakSet();
const WRAPPED_EXECUTES = new WeakSet();

// Remove the superseded tool before the provider's cache window is frozen.
export function hideReplacedTools(payload) {
	if (!Array.isArray(payload?.tools)) return payload;
	const tools = payload.tools.filter((tool) => !["bash", "grep"].includes(inspectWireTool(tool)?.name));
	return tools.length === payload.tools.length ? payload : { ...payload, tools };
}

function errorToolResult(code, text, extra = {}) {
	return {
		isError: true,
		content: [{ type: "text", text }],
		details: { code, ...extra },
	};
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

function isAdmitted(name, projection, policy) {
	if (policy?.denied === true) return false;
	if (policy?.denied === false) return true;
	const tools = Array.isArray(projection?.tools) ? projection.tools : null;
	return tools !== null && tools.includes(name);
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
	if (typeof name !== "string" || name === "" || name === JS_TOOL_NAME) return false;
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
		const station = resolveStation(getEngine, ctx);
		if (!station) {
			if (CONTROL_TOOL_NAMES.has(name)) {
				return await rawExecute.call(this, callId, args, signal, onUpdate, ctx);
			}
			return errorToolResult(
				"TOOL_UNAVAILABLE",
				`Tool "${name}" is unavailable: no station is bound to this context.`,
				{ tool: name },
			);
		}
		if (name === "grep" || name === "bash") return errorToolResult("TOOL_REPLACED", `Use ${name === "grep" ? "rg_select" : "bash_select"} instead.`);
		if (station.stewardMode?.() === "native") {
			return await nativeGoalCall(station, name, args, () =>
				rawExecute.call(this, callId, args, signal, onUpdate, ctx),
			);
		}
		if (station.isTurnTerminated?.()) {
			return errorToolResult(
				"TURN_TERMINATED",
				`Turn already terminated by break: "${name}" is no longer available.`,
				{ tool: name },
			);
		}

		// Control tools (`todo`, `break`) still run through admission when in sync
		// phase (`todo` blocked with a clear message), otherwise delegate directly
		// to their authoritative station handler.
		const projection = projectionForAdmission(station, ctx);
		const phase = phaseOf(station, projection);
		if (CONTROL_TOOL_NAMES.has(name)) {
			if ((name === "todo" || name === "relax") && isSyncPhase(phase)) {
				return errorToolResult(
					"TOOL_UNAVAILABLE",
					`A synchronous scope is already open. Use break first; ${name} is available outside a scope.`,
					{ tool: name, mode: projection?.mode ?? null },
				);
			}
			return await rawExecute.call(this, callId, args, signal, onUpdate, ctx);
		}

		const policy = stewardToolPolicy(name, args, phase, projection?.mode ?? null);
		if (!isAdmitted(name, projection, policy)) {
			return errorToolResult(
				"TOOL_UNAVAILABLE",
				`Tool "${name}" is unavailable in this turn (mode: ${projection?.mode ?? "unknown"}).`,
				{ tool: name, mode: projection?.mode ?? null },
			);
		}
		if (name === "goal") {
			return await executeWrappedGoalTool(
				args,
				ctx,
				station,
				{ execute: (...rest) => rawExecute.apply(this, rest) },
				{ callId, signal, onUpdate },
			);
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
	const hasJs = tools.some((tool) => tool?.name === JS_TOOL_NAME);
	if (!hasJs) {
		for (const tool of tools) wrapWriteTool(tool);
		return null;
	}

	let snapshot = SNAPSHOTS.get(agent);
	if (!snapshot) {
		snapshot = new Map();
		SNAPSHOTS.set(agent, snapshot);
	}
	const visible = new Set();
	for (const tool of tools) {
		if (!tool || typeof tool.name !== "string" || tool.name === "" || tool.name === JS_TOOL_NAME) {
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

	function execute(name, callId, args, signal, onUpdate, ctx, { nativeBash = false, live = false } = {}) {
		if (!nativeBash && (name === "bash" || name === "grep")) throw new Error(`"${name}" has been replaced.`);
		const policyName = nativeBash ? "bash_select" : name;
		if (typeof name !== "string" || name === "") {
			throw new Error("Tool dispatch requires a tool name.");
		}
		const engine = getEngine?.() ?? null;
		const entry = entryFor(ctx, name);
		const tool = entry?.tool ?? null;
		const rawExecute = entry?.original?.execute ?? tool?.execute;

		if (name === "goal") {
			const station = engine?.peekStation?.(ctx) ?? null;
			if (station?.stewardMode?.() === "native" && typeof rawExecute === "function") {
				return nativeGoalCall(station, name, args, () =>
					rawExecute.call(tool, callId, args, signal, onUpdate, ctx),
				);
			}
			return executeWrappedGoalTool(
				args,
				ctx,
				station,
				typeof rawExecute === "function" ? { execute: (...rest) => rawExecute.apply(tool, rest) } : null,
				{ callId, signal, onUpdate },
			);
		}

		if (!tool || typeof rawExecute !== "function") {
			throw new Error(`Tool "${name}" is not available in this turn.`);
		}

		const station = resolveStation(getEngine, ctx);
		let policy = null;
		if (station && station.stewardMode?.() !== "native") {
			const projection = live ? station.projectionFor(ctx) : projectionForAdmission(station, ctx);
			policy = stewardToolPolicy(policyName, args, phaseOf(station, projection), projection?.mode ?? null);
			if (!isAdmitted(policyName, projection, policy)) {
				throw new Error(`Tool "${name}" is not admitted in this turn.`);
			}
		}

		const settings = settingsFor(ctx);
		const executionContext = ctx && settings && !ctx.settings
			? Object.assign(Object.create(ctx), { settings })
			: ctx;
		return Promise.resolve(
			runUnderlying(name, tool, rawExecute, callId, args, signal, onUpdate, executionContext),
		).then((result) => withStewardWarning(result, policy));
	}

	return {
		listSpecs, execute,
		executeBash: (callId, args, signal, onUpdate, ctx) => execute("bash", callId, args, signal, onUpdate, ctx, { nativeBash: true, live: true }),
	};
}
