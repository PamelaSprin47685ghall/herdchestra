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
	new Set(["ask", "goal", "task", "yield"]),
);

export const READ_ONLY_STEWARD_TOOLS = Object.freeze(
	new Set(["read", "bash", "grep", "glob", "find", "ast_grep", "lsp", "todo"]),
);

const STRICT_READ_ONLY_SUBAGENT_TOOLS = Object.freeze(
	new Set(["read", "grep", "glob", "find", "ast_grep", "lsp", "web_search", "BlogGet"]),
);

const PROBE_COMMAND = '> eval("({ tool: Object.keys(tool), ...state })")';
const MAIN_TOOL_HINTS = Object.freeze({
	read: "management & agent:// / proc:// / local:// inspection only — delegate codebase recon to scout",
	write: "management & agent:// / proc:// messaging only — delegate file writes to qa/devops/side",
	edit: "delegate source edits to qa/devops/side",
	apply_patch: "delegate patches to qa/devops/side",
	ast_edit: "delegate AST edits to qa/devops/side",
	bash: "management/status only — delegate builds & tests to qa/devops/side",
	grep: "delegate codebase search to scout",
	glob: "delegate codebase discovery to scout",
	find: "delegate codebase discovery to scout",
	ast_grep: "delegate AST search to scout",
	lsp: "read-only queries only — delegate edits/renames to devops",
});

const SCOUT_TOOL_HINTS = Object.freeze({
	write: "management & agent:// / proc:// messaging only — scout does not edit repo files",
	edit: "scout is read-only — report needed edits to parent instead",
	apply_patch: "scout is read-only — report needed patches to parent instead",
	ast_edit: "scout is read-only — report needed edits to parent instead",
});

function toolHintsForMode(mode) {
	if (mode === "MAIN") return MAIN_TOOL_HINTS;
	if (mode === "INVESTIGATE") return SCOUT_TOOL_HINTS;
	return null;
}

function annotateToolYaml(yamlText, mode) {
	const hints = toolHintsForMode(mode);
	if (!hints) return yamlText;
	return yamlText
		.split("\n")
		.map((line) => {
			const match = /^  - ([a-zA-Z0-9_-]+)$/.exec(line);
			if (!match) return line;
			const hint = hints[match[1]];
			return hint ? `${line} # ${hint}` : line;
		})
		.join("\n");
}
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
	runningCount = 0,
	readyCount = 0,
	hostWakeCountUnknown = false,
	scheduling = null,
	workerRole = "qa",
	readOnly = false,
	scopeId = "main",
	hostToolNames = [],
	chinese = "on",
	blogActive = [],
	todoBudget = [],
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
				"task",
				"yield",
				...hostNames.filter((name) => name !== "yield"),
			]),
		].sort();
	} else if (stewardMode === "sync" || stewardMode === "worker") {
		// Sync foreground roles and async workers share one projection: the
		// physical role's mode, `yield` only — never `task` (MAIN-only).
		const spec = roleSpec(workerRole);
		mode = spec.mode;
		role = spec.role;
		const set = new Set(["yield"]);
		for (const name of hostNames) {
			if (EXCLUDED_HOST_TOOLS.has(name)) continue;
			set.add(name);
		}
		tools = [...set].sort();
	} else {
		mode = "MAIN";
		role = "main";
		const set = new Set(["task", "yield", "ask", "goal"]);
		for (const name of hostNames) {
			if (EXCLUDED_HOST_TOOLS.has(name)) continue;
			set.add(name);
		}
		tools = [...set].sort();
	}

	const allTools = [
		...new Set([...tools, ...hostNames.filter((name) => name !== "js"), "todo", "break"]),
	].filter((name) => stewardMode === "worker" || stewardMode === "sync" || readOnly === true ? name !== "task" : true).sort();

	const running = Number.isInteger(runningCount) && runningCount > 0 ? runningCount : 0;
	const idle = Math.max(0, SUGGESTED_ASYNC_SLOTS - running);
	const summary =
		mode === "MAIN" && idle > 0
			? hostWakeCountUnknown
				? `Background wake armed (host async count unavailable).`
				: `${idle} of ${SUGGESTED_ASYNC_SLOTS} suggested slots idle (see §Herdchestra Workflow).`
			: null;

	const resolvedScope = typeof scopeId === "string" && scopeId !== "" ? scopeId : "main";
	const blogActiveLines = Array.isArray(blogActive)
		? blogActive.filter((entry) => typeof entry === "string" && entry !== "")
		: [];
	const todoBudgetLines = Array.isArray(todoBudget)
		? todoBudget.filter((entry) => typeof entry === "string" && entry !== "")
		: [];
	const state = {
		mode,
		...(readOnly !== true ? { stewardMode } : {}),
		...(role !== null ? { role } : {}),
		scope: resolvedScope,
		...(mode === "MAIN" || stewardMode === "sync" ? { running, ready: readyCount } : {}),
		...(scheduling ? { scheduling } : {}),
		...(summary !== null ? { scopes_summary: summary } : {}),
		...(blogActiveLines.length > 0 ? { blog_active: blogActiveLines } : {}),
		...(todoBudgetLines.length > 0 ? { todo_budget: todoBudgetLines } : {}),
	};

	const signature = createHash("sha256")
		.update(JSON.stringify({ tool: tools, ...state, chinese }))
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
		lines.push(`> delete tool.${key}`, "true");
	}
	const view = { tool: projection?.tools ?? [], ...(projection?.state ?? {}) };
	lines.push(PROBE_COMMAND, annotateToolYaml(renderYamlView(view, { depth: 3 }), projection?.mode));
	if (chinese !== "off") {
		lines.push(CHINESE_REMINDER_LINE);
	}
	return lines.join("\n");
}
