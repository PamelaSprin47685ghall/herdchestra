// Single source of truth for per-turn capability projection, signature hashing,
// REPL console probe rendering, and per-mode guide & Steward constitution settling.

import { createHash } from "node:crypto";
import { renderYamlView } from "../yaml-view.mjs";
import { PHASE_TO_ROLE, roleSpec } from "./roles.mjs";

export const SUGGESTED_ASYNC_SLOTS = 10;

export const EXCLUDED_HOST_TOOLS = Object.freeze(
	new Set(["ask", "todo", "js", "goal", "task", "break", "relax"]),
);

export const READ_ONLY_STEWARD_TOOLS = Object.freeze(
	new Set(["read", "bash", "grep", "glob", "find", "ast_grep", "lsp"]),
);

const STRICT_READ_ONLY_SUBAGENT_TOOLS = Object.freeze(
	new Set(["read", "grep", "glob", "find", "ast_grep", "lsp", "web_search"]),
);

const PROBE_COMMAND = "> ({ api: Object.keys(api), ...state })";
const CHINESE_REMINDER_LINE =
	"# System Requirement: 强制以简体中文思考，以简体中文词开头，简体中文回答。";

export function createProjectionState(initialCapKeys = []) {
	return {
		lastCapKeys: Array.isArray(initialCapKeys) ? initialCapKeys.slice() : [],
		settledGuideMode: null,
		stagedGuideMode: null,
		stewardConstitutionSettled: false,
		stagedStewardConstitution: false,
	};
}

export function shouldEmitModeGuide(state, mode) {
	if (!mode) return false;
	const emit = state?.settledGuideMode !== mode;
	if (state) state.stagedGuideMode = mode;
	return emit;
}

export function shouldEmitStewardConstitution(state) {
	if (!state) return false;
	const emit = state.stewardConstitutionSettled !== true;
	if (emit) state.stagedStewardConstitution = true;
	return emit;
}

export function settleModeGuide(state, message) {
	if (!state || message?.role !== "assistant") return;
	if (message.stopReason === "aborted" || message.stopReason === "error") return;
	if (state.stagedGuideMode) state.settledGuideMode = state.stagedGuideMode;
	if (state.stagedStewardConstitution) {
		state.stewardConstitutionSettled = true;
		state.stagedStewardConstitution = false;
	}
}

export function resetModeGuide(state, { resetConstitution = false } = {}) {
	if (!state) return;
	state.settledGuideMode = null;
	state.stagedGuideMode = null;
	if (resetConstitution === true) {
		state.stewardConstitutionSettled = false;
		state.stagedStewardConstitution = false;
	}
}

export function advanceCapKeys(state, tools) {
	const previous = Array.isArray(state?.lastCapKeys) ? state.lastCapKeys : [];
	const next = Array.isArray(tools) ? tools : [];
	const removed = previous.filter((key) => !next.includes(key));
	if (state) state.lastCapKeys = next.slice();
	return removed;
}

function cleanHostNames(hostToolNames) {
	const out = [];
	for (const name of Array.isArray(hostToolNames) ? hostToolNames : []) {
		if (typeof name === "string" && name !== "") out.push(name);
	}
	return out;
}

export function projectCapabilities({
	stewardMode = "native",
	stewardRunning = 0,
	workerRole = "qa",
	shellAnalysis = false,
	readOnly = false,
	scopeId = "main",
	unreceived = 0,
	hostToolNames = [],
	chinese = "on",
} = {}) {
	const hostNames = cleanHostNames(hostToolNames);
	let mode;
	let role = null;
	let tools;

	if (readOnly === true) {
		mode = "READ_ONLY";
		tools = [...new Set(hostNames.filter((name) => STRICT_READ_ONLY_SUBAGENT_TOOLS.has(name)))].sort();
	} else if (stewardMode === "native") {
		mode = "NATIVE";
		tools = [
			...new Set([
				"todo",
				"rg_select",
				"bash_select",
				"relax",
				...hostNames.filter((name) => name !== "js" && name !== "break" && name !== "grep" && name !== "bash"),
			]),
		].sort();
	} else {
		const isOuterDispatch = stewardMode === "dispatch" || (!Object.hasOwn(PHASE_TO_ROLE, stewardMode) && stewardMode !== "worker");
		if (isOuterDispatch) {
			mode = "STEWARD";
			role = "steward";
		} else {
			const spec = stewardMode === "worker"
				? roleSpec(workerRole)
				: roleSpec(PHASE_TO_ROLE[stewardMode]);
			mode = spec.mode;
			role = spec.role;
		}
		const readOnlyMode = mode === "STEWARD" || mode === "INVESTIGATE";
		const set = new Set(mode === "STEWARD" ? ["todo", "relax", "ask", "goal", "rg_select"] : ["break", "rg_select"]);
		if (shellAnalysis) set.delete("rg_select");
		for (const name of hostNames) {
			if (shellAnalysis || EXCLUDED_HOST_TOOLS.has(name) || name === "grep" || name === "bash") continue;
			if (readOnlyMode && !READ_ONLY_STEWARD_TOOLS.has(name)) {
				continue;
			}
			set.add(name);
		}
		if (mode !== "INVESTIGATE" || shellAnalysis) set.add("bash_select");
		tools = [...set].sort();
	}

	const running = Number.isInteger(stewardRunning) && stewardRunning > 0 ? stewardRunning : 0;
	const idle = Math.max(0, SUGGESTED_ASYNC_SLOTS - running);
	const summary =
		mode === "STEWARD" && idle > 0
			? `${idle} of ${SUGGESTED_ASYNC_SLOTS} suggested async slots are idle (not a cap). Paid-for hands sit idle while you work alone; parallel capacity burns, and nobody will assign them work for you. You are the bottleneck; every hour you serialize is a choice. Give them the next slices now, before your successor inherits a roster of spectators.`
			: null;

	const resolvedScope = typeof scopeId === "string" && scopeId !== "" ? scopeId : "main";
	const state = {
		mode,
		...(readOnly !== true ? { stewardMode } : {}),
		...(role !== null ? { role } : {}),
		scope: resolvedScope,
		unreceived: Number.isInteger(unreceived) && unreceived >= 0 ? unreceived : 0,
		...(summary !== null ? { scopes_summary: summary } : {}),
	};

	const signature = createHash("sha256")
		.update(JSON.stringify({ api: tools, ...state, chinese }))
		.digest("hex");

	return Object.freeze({
		mode,
		tools: Object.freeze(tools),
		state: Object.freeze(state),
		signature,
	});
}

export function renderConsoleReceipt(
	projection,
	{ removedKeys = [], chinese = "on" } = {},
) {
	const lines = [];
	for (const key of Array.isArray(removedKeys) ? removedKeys : []) {
		if (typeof key !== "string" || key === "") continue;
		lines.push(`> delete api.${key}`, "true");
	}
	const view = { api: projection?.tools ?? [], ...(projection?.state ?? {}) };
	lines.push(PROBE_COMMAND, renderYamlView(view, { depth: 3 }));
	if (chinese !== "off") {
		lines.push(CHINESE_REMINDER_LINE);
	}
	return lines.join("\n");
}
