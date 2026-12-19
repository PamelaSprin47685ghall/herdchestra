// Pure synchronous rendering of the lazily inherited parent prefix for worker
// advisors/bloggers (zero I/O, zero host imports).
//
// omp advisors review the primary's *stored* messages. Content that Herd splices
// in at the `context` hook never reaches them:
// - WORKER: the parent prefix inherited at fork time.
// Feeding those messages raw would make the advisor read another agent's
// assistant turns and tool calls as its own agent's (or its own) work. So they
// are rendered as one user-role text block that names the author and states
// whose blogger already blogged it.

export const LAZY_CONTEXT_RESULT_CAP = 2000;

function capText(text, cap) {
	const value = String(text ?? "");
	if (!(cap > 0) || value.length <= cap) return value;
	return `${value.slice(0, cap)}… [${value.length - cap} chars elided]`;
}

function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

function argsText(args) {
	try {
		return JSON.stringify(args ?? {});
	} catch {
		return "{}";
	}
}

export function renderLazyMessages(messages, { cap = LAZY_CONTEXT_RESULT_CAP } = {}) {
	const lines = [];
	for (const message of Array.isArray(messages) ? messages : []) {
		const role = message?.role;
		if (role === "assistant") {
			for (const block of Array.isArray(message.content) ? message.content : []) {
				if (block?.type === "text" && block.text?.trim()) lines.push(`[assistant] ${block.text.trim()}`);
				else if (block?.type === "toolCall") {
					lines.push(`[tool call ${block.name ?? "tool"}] ${capText(argsText(block.arguments), cap)}`);
				}
			}
		} else if (role === "toolResult") {
			const flag = message.isError ? " error" : "";
			lines.push(`[tool result ${message.toolName ?? "tool"}${flag}] ${capText(contentText(message.content).trim(), cap)}`);
		} else if (role === "compactionSummary" || role === "branchSummary") {
			if (typeof message.summary === "string" && message.summary.trim()) lines.push(`[summary] ${message.summary.trim()}`);
		} else if (role) {
			const text = contentText(message.content).trim();
			if (text) lines.push(`[${role}] ${text}`);
		}
	}
	return lines.join("\n");
}

function escapeAttribute(value) {
	return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

// One attributed block, or "" when the record renders empty.
export function renderInheritedPrefix({ author, messages, cap = LAZY_CONTEXT_RESULT_CAP }) {
	const body = renderLazyMessages(messages, { cap });
	if (body === "") return "";
	const template =
		"This is the conversation of {author} before the agent you watch was spawned. Your agent inherits it as background; it is not your agent's work, and the parent's blogger already blogged it. Review and blog only what your agent does from here.";
	return [
		`<lazy-context kind="inherited-prefix" author="${escapeAttribute(author)}">`,
		template.replace("{author}", author),
		`Tool results longer than ${cap} chars are elided.`,
		"",
		body,
		"</lazy-context>",
	].join("\n");
}
