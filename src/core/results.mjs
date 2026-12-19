// Tool-result and session_stop feedback constructors. Pure leaf module.

export function textResult(text, details) {
	return details === undefined
		? { content: [{ type: "text", text }] }
		: { content: [{ type: "text", text }], details };
}

export function errorResult(code, message, details) {
	return {
		isError: true,
		content: [{ type: "text", text: `${code}: ${message}` }],
		details: { code, ...(details ?? {}) },
	};
}

export function continueFeedback(text) {
	if (!text) return undefined;
	return { continue: true, additionalContext: text };
}

export function blockFeedback(reason) {
	if (!reason) return undefined;
	return { decision: "block", reason };
}
