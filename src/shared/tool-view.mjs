/**
 * Pure isomorphic tool-card primitives shared by the Node UI bridge
 * (`src/ui/domain/tool-artistry.mjs`) and the browser SPA
 * (`web/src/protocol/tool-view.ts`).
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
		const isHerdRole = (value) =>
			value === "scout" || value === "steward" || value === "qa" || value === "devops" || value === "side";
		if (Array.isArray(spec.tasks)) {
			const herdItems = spec.tasks.filter(
				(item) => item && typeof item === "object" && (isHerdRole(item.agent) || isHerdRole(item.role)),
			);
			if (herdItems.length === 0) return null;
			const first = herdItems[0];
			const role = isHerdRole(first.agent) ? first.agent : first.role;
			const task = cleanString(first.task);
			const scopeName = cleanString(first.name) || undefined;
			const title =
				herdItems.length === 1
					? [role.toUpperCase(), scopeName ?? ""].filter(Boolean).join(" · ")
					: `TASK · ${herdItems.length} scopes`;
			return {
				kind: "workflow",
				action: "task",
				role,
				scopeName,
				task,
				title,
				summary: firstLine(task) || firstLine(textOutput) || "已派发工作流子域",
				result: textOutput,
			};
		}
		const role = isHerdRole(spec.agent) ? spec.agent : isHerdRole(spec.role) ? spec.role : "";
		if (!role) return null;
		const task = cleanString(spec.task);
		const scopeName = cleanString(spec.name) || cleanString(spec.label) || undefined;
		const titleParts = [role.toUpperCase(), scopeName ?? ""].filter(Boolean);
		return {
			kind: "workflow",
			action: "task",
			role,
			scopeName,
			task,
			title: titleParts.join(" · "),
			summary: firstLine(task) || firstLine(textOutput) || "已派发工作流子域",
			result: textOutput,
		};
	}

	if (name === "todo") {
		if (Array.isArray(spec.phases)) return null;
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

	if (name === "yield") {
		const relax = typeof spec.relax === "string" ? spec.relax.trim() : "";
		if (!relax && (Object.hasOwn(spec, "data") || Object.hasOwn(spec, "error") || Object.hasOwn(spec, "key"))) {
			return null;
		}
		const lineCount = relax ? relax.split(/\r?\n/).filter((line) => line.trim() !== "").length : 0;
		return {
			kind: "workflow",
			action: "yield",
			relax,
			title: lineCount > 0 ? `yield · ${lineCount} 项` : "yield",
			summary: firstLine(textOutput) || firstLine(relax) || "退出当前作用域并压缩上下文视图",
			result: textOutput,
		};
	}

	if (name === "break") {
		const relax = typeof spec.relax === "string" ? spec.relax.trim() : "";
		const lineCount = relax ? relax.split(/\r?\n/).filter((line) => line.trim() !== "").length : 0;
		return {
			kind: "workflow",
			action: "break",
			relax,
			title: lineCount > 0 ? `break · ${lineCount} 项` : "break",
			summary: firstLine(textOutput) || firstLine(relax) || "退出当前作用域并压缩上下文视图",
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
