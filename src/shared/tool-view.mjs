/**
 * Pure isomorphic tool-card primitives shared by the Node UI bridge and the
 * browser SPA (`web/src/protocol/tool-view.ts`).
 *
 * Zero Node built-ins, zero DOM APIs, zero legacy 13.x symbols.
 */

export const MAX_OUTPUT = 12_000;

/** First line of a `js` result: a fixed echo of the invocation. */
export const JS_ECHO_PREFIX = "> await AsyncFunction(";

/** Strip ANSI/VT escape sequences including CSI and OSC payloads (titles, links). */
export function stripAnsi(text) {
	if (typeof text !== "string") return "";
	return text
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[@-_]/g, "");
}

/** Hide the redundant REPL header line when code is shown separately. */
export function stripReplEcho(text) {
	if (typeof text !== "string" || !text.startsWith(JS_ECHO_PREFIX)) return typeof text === "string" ? text : "";
	const at = text.indexOf("\n");
	return at === -1 ? "" : text.slice(at + 1);
}

const BASE_LANGUAGES = {
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	ts: "typescript",
	tsx: "tsx",
	jsx: "jsx",
	py: "python",
	rs: "rust",
	go: "go",
	json: "json",
	md: "markdown",
	css: "css",
	html: "html",
	sh: "bash",
	yml: "yaml",
	yaml: "yaml",
};

const EXTENDED_LANGUAGES = {
	...BASE_LANGUAGES,
	scss: "scss",
	htm: "html",
	bash: "bash",
	zsh: "bash",
	toml: "toml",
	sql: "sql",
	diff: "diff",
	xml: "xml",
	java: "java",
	c: "c",
	h: "c",
	cpp: "cpp",
	hpp: "cpp",
	rb: "ruby",
	php: "php",
	swift: "swift",
	kt: "kotlin",
	lua: "lua",
};

/** Resolve syntax-highlighting language from a file path, defaulting to text. */
export function languageFor(path, extended = false) {
	const extension = String(path ?? "").split(".").pop()?.toLowerCase();
	const table = extended ? EXTENDED_LANGUAGES : BASE_LANGUAGES;
	return table[extension ?? ""] ?? "text";
}

/** Parse a non-negative safe integer line number, returning null when invalid. */
export function lineNumber(value, fallback) {
	if (value === undefined || value === null || value === "") return fallback;
	const numeric =
		typeof value === "number"
			? value
			: typeof value === "string" && /^\d+$/.test(value.trim())
				? Number(value.trim())
				: Number.NaN;
	return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
}

/** Format `"10-29"` for a bounded read, `"10-"` for an open-ended read, or `""` when invalid. */
export function readRange(args) {
	const offset = lineNumber(args?.offset, 1);
	const limit = lineNumber(args?.limit, 0);
	if (offset === null || limit === null) return "";
	return limit > 0 ? `${offset}-${offset + limit - 1}` : `${offset}-`;
}

function firstLine(text, max = 120) {
	if (typeof text !== "string") return "";
	const line = text
		.split(/\r?\n/)
		.map((part) => part.trim())
		.find((part) => part.length > 0);
	if (!line) return "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function cleanString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : "";
}

/**
 * Project modern workflow orchestration tools (`task` with Herdchestra roles,
 * legacy `todo` workflow calls, `break`, `goal`) into one shared structured
 * card view. Returns null for checklist-style `todo` calls carrying `phases`,
 * plain native `task` calls without Herdchestra roles, and non-workflow tools.
 */
export function describeWorkflowCall(name, args, output) {
	const spec = args && typeof args === "object" ? args : {};
	const textOutput = typeof output === "string" ? output : "";

	if (name === "task") {
		// The current workflow protocol is expressed by lane, not by a legacy
		// `mode` or `tasks` field: one foreground item under `sync`, and zero
		// or more background items under `async`.
		if (Object.hasOwn(spec, "tasks") || Object.hasOwn(spec, "mode") || Object.hasOwn(spec, "agent") || Object.hasOwn(spec, "role")) {
			return null;
		}
		const taskRoles = new Set(["scout", "qa", "devops", "side"]);
		const taskItem = (item, lane) => {
			if (!item || typeof item !== "object" || Array.isArray(item)) return null;
			if (!Object.keys(item).every((key) => ["agent", "name", "task", "solutionSpace"].includes(key))) return null;
			const role = typeof item.agent === "string" ? item.agent.trim().toLowerCase() : "";
			if (!taskRoles.has(role)) return null;
			if (typeof item.task !== "string" || cleanString(item.task) === "") return null;
			if (typeof item.solutionSpace !== "string") return null;
			if (item.name !== undefined && item.name !== null && typeof item.name !== "string") return null;
			const scopeName = cleanString(item.name) || undefined;
			return {
				lane,
				role,
				...(scopeName ? { scopeName } : {}),
				task: cleanString(item.task),
			};
		};
		const sync = spec.sync === undefined || spec.sync === null ? null : taskItem(spec.sync, "sync");
		if (spec.sync !== undefined && spec.sync !== null && !sync) return null;
		if (spec.async !== undefined && spec.async !== null && !Array.isArray(spec.async)) return null;
		const asyncItems = [];
		for (const item of spec.async ?? []) {
			const normalized = taskItem(item, "async");
			if (!normalized) return null;
			asyncItems.push(normalized);
		}
		if (!sync && asyncItems.length === 0) return null;
		const tasks = [...(sync ? [sync] : []), ...asyncItems];
		const execution = sync && asyncItems.length ? "mixed" : sync ? "sync" : "async";
		const primary = tasks.length === 1 ? tasks[0] : null;
		const title = sync && asyncItems.length
			? `同步 ${sync.role.toUpperCase()} · 异步 × ${asyncItems.length}`
			: sync
				? ["同步", sync.role.toUpperCase(), sync.scopeName ?? ""].filter(Boolean).join(" · ")
				: asyncItems.length === 1
					? [asyncItems[0].role.toUpperCase(), asyncItems[0].scopeName ?? ""].filter(Boolean).join(" · ")
					: `异步任务 · ${asyncItems.length}`;
		return {
			kind: "workflow",
			action: "task",
			execution,
			...(sync ? { sync } : {}),
			async: asyncItems,
			tasks,
			...(primary
				? {
						role: primary.role,
						...(primary.scopeName ? { scopeName: primary.scopeName } : {}),
						task: primary.task,
					}
				: {}),
			title,
			summary:
				firstLine(tasks[0].task) ||
				firstLine(textOutput) ||
				"已派发工作流子域",
			result: textOutput,
		};
	}

	if (name === "todo") {
		if (Array.isArray(spec.phases)) return null;
		const op = cleanString(spec.op);
		const newTodoOps = new Set(["init", "start", "done", "rm", "drop", "append", "view"]);
		if (newTodoOps.has(op)) {
			let itemCount = 0;
			let budgetTotal = 0;
			const countItems = (items) => {
				if (!Array.isArray(items)) return;
				for (const item of items) {
					if (!item || typeof item !== "object") continue;
					itemCount += 1;
					if (typeof item.budget === "number" && Number.isFinite(item.budget)) {
						budgetTotal += item.budget;
					}
				}
			};
			if (Array.isArray(spec.list)) {
				for (const entry of spec.list) {
					if (entry && typeof entry === "object") countItems(entry.items);
				}
			}
			countItems(spec.items);
			const taskText = Array.isArray(spec.task)
				? spec.task.map((item) => cleanString(item)).filter(Boolean).join(", ")
				: cleanString(spec.task);
			const parts = [];
			if (itemCount > 0) parts.push(`${itemCount} 项`);
			if (budgetTotal > 0) parts.push(`预算 ${budgetTotal}`);
			return {
				kind: "workflow",
				action: "todo",
				op,
				...(taskText ? { task: taskText } : {}),
				title: `TODO · ${op}`,
				summary: parts.join(" · ") || firstLine(taskText) || firstLine(textOutput) || "待办已更新",
				result: textOutput,
			};
		}
		const legacyMode = spec.mode === "sync" ? "sync" : "";
		const role =
			spec.role === "steward" || spec.role === "qa" || spec.role === "devops"
				? spec.role
				: "";
		const task = cleanString(spec.task);
		if (!legacyMode && !role && !task) return null;
		const scopeName = cleanString(spec.name) || cleanString(spec.label) || undefined;
		const titleParts = [
			legacyMode === "sync" ? "同步" : "",
			role ? role.toUpperCase() : "TODO",
			scopeName ?? "",
		].filter(Boolean);
		return {
			kind: "workflow",
			action: "todo",
			...(legacyMode ? { mode: legacyMode } : {}),
			role: role || undefined,
			scopeName,
			task,
			title: titleParts.join(" · "),
			summary: firstLine(task) || firstLine(textOutput) || "已派发工作流任务",
			result: textOutput,
		};
	}

	if (name === "goal") {
		const op = cleanString(spec.op) || "get";
		const objective = cleanString(spec.objective) || undefined;
		return {
			kind: "workflow",
			action: "goal",
			op,
			objective,
			title: `goal · ${op}`,
			summary: firstLine(objective ?? "") || firstLine(textOutput) || `goal ${op}`,
			result: textOutput,
		};
	}

	return null;
}
