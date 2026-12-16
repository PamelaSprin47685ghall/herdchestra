// Single source of truth for per-turn capability projection, signature hashing,
// and compact REPL console probe rendering.
//
// Per-turn receipts stay strictly DRY: static workflow and role guidance lives
// once in `systemPrompt`, while each receipt emits only dynamic state, the
// mandatory Simplified Chinese reminder (when enabled), and a one-line pointer
// to the relevant system-prompt section.

import { createHash } from "node:crypto";
import { renderYamlView } from "../yaml-view.mjs";
import { roleSpec } from "./roles.mjs";

export const SUGGESTED_ASYNC_SLOTS = 10;

export const EXCLUDED_HOST_TOOLS = Object.freeze(
	new Set(["ask", "todo", "js", "goal", "task", "break"]),
);

export const READ_ONLY_STEWARD_TOOLS = Object.freeze(
	new Set(["read", "bash", "grep", "glob", "find", "ast_grep", "lsp"]),
);

const STRICT_READ_ONLY_SUBAGENT_TOOLS = Object.freeze(
	new Set(["read", "grep", "glob", "find", "ast_grep", "lsp", "web_search"]),
);

const PROBE_COMMAND = "> ({ api: Object.keys(api), ...state })";
export const CHINESE_REMINDER_LINE =
	"# System Requirement: 强制以简体中文思考，以简体中文词开头，简体中文回答。";

export function createProjectionState(initialCapKeys = []) {
	return {
		lastCapKeys: Array.isArray(initialCapKeys) ? initialCapKeys.slice() : [],
	};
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
				"break",
				...hostNames.filter((name) => name !== "js" && name !== "break"),
			]),
		].sort();
	} else {
		const isWorker = stewardMode === "worker";
		if (!isWorker) {
			mode = "STEWARD";
			role = "steward";
		} else {
			const spec = roleSpec(workerRole);
			mode = spec.mode;
			role = spec.role;
		}
		const readOnlyMode = mode === "STEWARD" || mode === "INVESTIGATE";
		const set = new Set(mode === "STEWARD" ? ["todo", "break", "ask", "goal"] : ["break"]);
		for (const name of hostNames) {
			if (EXCLUDED_HOST_TOOLS.has(name)) continue;
			if (readOnlyMode && !READ_ONLY_STEWARD_TOOLS.has(name)) {
				continue;
			}
			set.add(name);
		}
		tools = [...set].sort();
	}

	const allTools = [
		...new Set([...tools, ...hostNames.filter((name) => name !== "js"), "todo", "break"]),
	].sort();

	const running = Number.isInteger(stewardRunning) && stewardRunning > 0 ? stewardRunning : 0;
	const idle = Math.max(0, SUGGESTED_ASYNC_SLOTS - running);
	const summary =
		mode === "STEWARD" && idle > 0
			? `${idle} of ${SUGGESTED_ASYNC_SLOTS} suggested slots idle (see §Herdchestra Workflow).`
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
		allTools: Object.freeze(allTools),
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
