// Pure domain contracts and validation for non-privileged message_agent, kill_proc, and note tools. Zero I/O.

export const MESSAGE_AGENT_TOOL_NAME = "message_agent";
export const MESSAGE_AGENT_TOOL_LABEL = "Message Agent";
export const MESSAGE_AGENT_TOOL_DESCRIPTION =
	"Send a message to a live agent or broadcast target via agent://<target> without requiring privileged write access. Updating /model or /effort is out of scope.";

export const KILL_PROC_TOOL_NAME = "kill_proc";
export const KILL_PROC_TOOL_LABEL = "Kill Process";
export const KILL_PROC_TOOL_DESCRIPTION =
	"Cancel or stop a running job, agent, or service via proc://<id>/kill without requiring privileged write access.";

export const NOTE_TOOL_NAME = "note";
export const NOTE_TOOL_LABEL = "Note";
export const NOTE_TOOL_DESCRIPTION =
	'Write a shared scratch note at local://<slug>.md. A lightweight, slug-indexed in-memory scratchpad shared across agents in the current session — not a persistent file on disk. Read it back with read("local://<slug>.md").';


export const messageAgentParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["target", "content"],
	properties: {
		target: {
			type: "string",
			description: "Target agent identifier (e.g. <id>, all, <pid>, or <pid>/<id>). Cannot end with /model or /effort.",
		},
		content: {
			type: "string",
			description: "Message body to send to the target agent.",
		},
	},
});

export const killProcParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["id"],
	properties: {
		id: {
			type: "string",
			description: "Running job, agent, or service identifier to cancel/stop.",
		},
	},
});

export const noteParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["slug", "content"],
	properties: {
		slug: {
			type: "string",
			description: "Note identifier (maps to local://<slug>.md). No slashes, whitespace, control characters, traversal, or .log suffix.",
		},
		content: {
			type: "string",
			description: "Note content to store.",
		},
	},
});


const WHITESPACE_RE = /\s/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function checkCommonIdentifier(value, label) {
	if (typeof value !== "string" || value.length === 0) return label + " must be a non-empty string.";
	if (WHITESPACE_RE.test(value)) return label + " must not contain whitespace.";
	if (CONTROL_CHAR_RE.test(value)) return label + " must not contain ASCII control characters.";
	if (value.includes("..")) return label + " must not contain traversal (..).";
	if (value.includes("?") || value.includes("#")) return label + " must not contain query (?) or fragment (#).";
	if (value.includes("://")) return label + " must not contain a URI scheme (://).";
	return null;
}

export function validateMessageAgentCall(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return { ok: false, reason: "message_agent arguments must be an object." };
	}
	const err = checkCommonIdentifier(args.target, "message_agent target");
	if (err) return { ok: false, reason: err };
	if (args.target.endsWith("/model") || args.target.endsWith("/effort")) {
		return { ok: false, reason: "message_agent does not allow /model or /effort targets." };
	}
	if (typeof args.content !== "string") {
		return { ok: false, reason: "message_agent content must be a string." };
	}
	return { ok: true, uri: "agent://" + args.target, content: args.content };
}

export function validateKillProcCall(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return { ok: false, reason: "kill_proc arguments must be an object." };
	}
	const err = checkCommonIdentifier(args.id, "kill_proc id");
	if (err) return { ok: false, reason: err };
	if (args.id.includes("/")) {
		return { ok: false, reason: "kill_proc id must not contain /." };
	}
	return { ok: true, uri: "proc://" + args.id + "/kill", content: "" };
}

export function validateNoteCall(args) {
	if (!args || typeof args !== "object" || Array.isArray(args)) {
		return { ok: false, reason: "note arguments must be an object." };
	}
	const err = checkCommonIdentifier(args.slug, "note slug");
	if (err) return { ok: false, reason: err };
	if (args.slug.includes("/")) {
		return { ok: false, reason: "note slug must not contain /." };
	}
	const lower = args.slug.toLowerCase();
	if (lower.endsWith(".log")) {
		return { ok: false, reason: "note slug must not end with .log." };
	}
	let normalized;
	if (lower.endsWith(".md")) {
		if (args.slug.length === 3) {
			return { ok: false, reason: "note slug must not be bare .md." };
		}
		normalized = args.slug;
	} else {
		normalized = args.slug + ".md";
	}
	if (typeof args.content !== "string") {
		return { ok: false, reason: "note content must be a string." };
	}
	return { ok: true, uri: "local://" + normalized, content: args.content };
}
