// Pure synchronous rendering of lazily injected context for advisors/bloggers
// (zero I/O, zero host imports).
//
// omp advisors review the primary's *stored* messages. Content that Herd splices
// in at the `context` hook never reaches them:
// - MAIN: settled subagent records (lazy transplants) before each wake prompt.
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

const LAZY_KIND_NOTES = Object.freeze({
	"subagent-record":
		"This is work done by {author}, not by the agent you watch. It entered your agent's context as evidence right before the wake prompt that follows. Its own blogger already blogged it into the shared blog: do not blog it as your agent's work; blog only what your agent decides or does with it.",
	"inherited-prefix":
		"This is the conversation of {author} before the agent you watch was spawned. Your agent inherits it as background; it is not your agent's work, and the parent's blogger already blogged it. Review and blog only what your agent does from here.",
});

// One attributed block, or "" when the record renders empty.
export function renderLazyContext({ kind, author, messages, cap = LAZY_CONTEXT_RESULT_CAP }) {
	const body = renderLazyMessages(messages, { cap });
	if (body === "") return "";
	const template = LAZY_KIND_NOTES[kind] ?? "This content was injected into your agent's context by {author}.";
	return [
		`<lazy-context kind="${escapeAttribute(kind)}" author="${escapeAttribute(author)}">`,
		template.replace("{author}", author),
		`Tool results longer than ${cap} chars are elided.`,
		"",
		body,
		"</lazy-context>",
	].join("\n");
}
