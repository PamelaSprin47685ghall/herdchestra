// Pure snapshot projection and frame-size capping.
// Zero I/O, zero async/await, zero host imports.

import { alignToTurnStart, TURN_ALIGN_LIMIT } from "./history-page.mjs";
import { snapshotTelemetry } from "./telemetry.mjs";

const MAX_SNAPSHOT_CHARS = 8 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 128 * 1024;
const MAX_TOOL_CHARS = 128 * 1024;
const MAX_ARGS_CHARS = 64 * 1024;
const MAX_ARTIFACT_CHARS = 128 * 1024;

function cappedText(value, limit) {
	if (typeof value !== "string" || value.length <= limit) return { text: value, truncated: false };
	return { text: `${value.slice(0, limit)}\n… [truncated]`, truncated: true };
}

function capValue(value, limit) {
	if (typeof value === "string") return cappedText(value, limit).text;
	if (Array.isArray(value)) return value.map((item) => capValue(item, limit));
	if (value && typeof value === "object") {
		const next = {};
		for (const [key, item] of Object.entries(value)) next[key] = capValue(item, limit);
		return next;
	}
	return value;
}

function capArgs(entry) {
	if (entry.args && typeof entry.args === "object") {
		const args = JSON.stringify(entry.args);
		if (args.length > MAX_ARGS_CHARS) {
			entry.args = { truncated: true, preview: args.slice(0, MAX_ARGS_CHARS) };
			entry.truncated = true;
		}
	}
}

function capBlock(block) {
	if (!block || typeof block !== "object") return block;
	const next = { ...block };
	if (typeof next.text === "string") {
		const capped = cappedText(next.text, MAX_MESSAGE_CHARS);
		next.text = capped.text;
		if (capped.truncated) next.truncated = true;
	}
	if (Array.isArray(next.result)) next.result = next.result.map(capBlock);
	if (typeof next.resultText === "string") next.resultText = capValue(next.resultText, MAX_TOOL_CHARS);
	capArgs(next);
	return next;
}

const cappedMessages = new WeakMap();
const cappedTools = new WeakMap();
const measuredSizes = new WeakMap();

export function capMessage(message) {
	if (!message || typeof message !== "object") return message;
	const cached = cappedMessages.get(message);
	if (cached) return cached;
	const next = { ...message };
	if (Array.isArray(next.blocks)) next.blocks = next.blocks.map(capBlock);
	for (const key of ["text", "output", "content", "summary", "command"]) {
		if (typeof next[key] === "string") {
			const capped = cappedText(next[key], MAX_MESSAGE_CHARS);
			next[key] = capped.text;
			if (capped.truncated) next.truncated = true;
		}
	}
	if (Array.isArray(next.result)) next.result = next.result.map(capBlock);
	cappedMessages.set(message, next);
	return next;
}

export function capTool(entry) {
	if (!entry || typeof entry !== "object") return entry;
	const cached = cappedTools.get(entry);
	if (cached) return cached;
	const next = { ...entry };
	for (const key of ["result", "partialResult"]) {
		if (typeof next[key] === "string") {
			const capped = cappedText(next[key], MAX_TOOL_CHARS);
			next[key] = capped.text;
			if (capped.truncated) next.truncated = true;
		} else if (next[key] && typeof next[key] === "object") {
			next[key] = capValue(next[key], MAX_TOOL_CHARS);
		}
	}
	capArgs(next);
	cappedTools.set(entry, next);
	return next;
}

/** The subset of a model record the Web UI renders. */
export function compactModels(models) {
	if (!Array.isArray(models)) return [];
	const out = [];
	for (const model of models) {
		if (!model || typeof model !== "object") continue;
		const provider =
			typeof model.provider === "string"
				? model.provider
				: typeof model.providerId === "string"
					? model.providerId
					: "";
		const id =
			typeof model.id === "string"
				? model.id
				: typeof model.modelId === "string"
					? model.modelId
					: typeof model.model === "string"
						? model.model
						: "";
		if (!provider && !id) continue;
		const entry = { provider, id };
		for (const key of ["name", "displayName", "label"]) {
			if (typeof model[key] === "string" && model[key]) entry[key] = model[key];
		}
		out.push(entry);
	}
	return out;
}

/**
 * Strip fields the Web UI never renders from a snapshot payload. Old extension
 * instances still send the TUI surface document, raw host model records, and
 * displayGroups, which can push one snapshot to several megabytes.
 */
export function compactSnapshotPayload(payload) {
	if (!payload || typeof payload !== "object" || payload.type !== "snapshot") return payload;
	let changed = false;
	const next = { ...payload };
	for (const key of ["surface", "surfaceDoc", "displayGroups", "overlays"]) {
		if (key in next) {
			delete next[key];
			changed = true;
		}
	}
	if (Array.isArray(next.models)) {
		next.models = compactModels(next.models);
		changed = true;
	}
	return changed ? next : payload;
}

function sizeOf(value) {
	if (typeof value === "string") return value.length;
	if (Array.isArray(value)) return value.reduce((total, item) => total + sizeOf(item), 0);
	if (value && typeof value === "object") {
		return Object.values(value).reduce((total, item) => total + sizeOf(item), 0);
	}
	return 0;
}

function measureSize(value) {
	if (!value || typeof value !== "object") return sizeOf(value);
	const cached = measuredSizes.get(value);
	if (cached !== undefined) return cached;
	const size = sizeOf(value);
	measuredSizes.set(value, size);
	return size;
}

function sum(values) {
	let total = 0;
	for (const value of values) total += value;
	return total;
}

export function fitSnapshot(doc) {
	const requestedHasMore = doc.history?.hasMore === true;
	const initialMessageCount = doc.messages.length;
	const messageSizes = doc.messages.map(measureSize);
	const toolKeys = Object.keys(doc.toolExecutions);
	const toolSizes = toolKeys.map((key) => measureSize(doc.toolExecutions[key]));
	let messageTotal = sum(messageSizes);
	let toolTotal = sum(toolSizes);
	let messageLimit = messageSizes.length;
	let toolLimit = toolKeys.length;
	let restTotal = 0;
	for (const [key, value] of Object.entries(doc)) {
		if (key === "messages" || key === "toolExecutions") continue;
		restTotal += sizeOf(value);
	}
	let total = restTotal + messageTotal + toolTotal;
	let messageDropped = 0;
	let toolDropped = 0;
	while (
		total > MAX_SNAPSHOT_CHARS &&
		(messageLimit > 1 || toolLimit > 1)
	) {
		const nextMessageLimit = Math.max(1, Math.floor(messageLimit / 2));
		const nextToolLimit = Math.max(1, Math.floor(toolLimit / 2));
		const messageKeepFrom = messageSizes.length - nextMessageLimit;
		const toolKeepFrom = toolKeys.length - nextToolLimit;
		for (; messageDropped < messageKeepFrom; messageDropped += 1) {
			messageTotal -= messageSizes[messageDropped];
		}
		for (; toolDropped < toolKeepFrom; toolDropped += 1) {
			toolTotal -= toolSizes[toolDropped];
		}
		messageLimit = nextMessageLimit;
		toolLimit = nextToolLimit;
		total = restTotal + messageTotal + toolTotal;
	}
	if (messageLimit < messageSizes.length) doc.messages = doc.messages.slice(-messageLimit);
	if (toolLimit < toolKeys.length) {
		doc.toolExecutions = Object.fromEntries(
			toolKeys.slice(-toolLimit).map((key) => [key, doc.toolExecutions[key]]),
		);
	}
	if (total > MAX_SNAPSHOT_CHARS) {
		doc.sessions = Array.isArray(doc.sessions) ? doc.sessions.slice(-50) : doc.sessions;
		doc.widgets = Array.isArray(doc.widgets)
			? doc.widgets.slice(-50).map((widget) => ({
					...widget,
					lines: Array.isArray(widget.lines)
						? widget.lines.slice(-50).map((line) => capValue(line, MAX_MESSAGE_CHARS))
						: widget.lines,
				}))
			: doc.widgets;
	}
	const requestedEarlierTurns =
		typeof doc.history?.earlierTurns === "number" && doc.history.earlierTurns >= 0
			? doc.history.earlierTurns
			: undefined;
	doc.history = {
		hasMore: requestedHasMore || doc.messages.length < initialMessageCount,
		oldestId: doc.messages[0]?.id ?? null,
		...(requestedEarlierTurns !== undefined && doc.messages.length === initialMessageCount
			? { earlierTurns: requestedEarlierTurns }
			: {}),
	};
	return doc;
}

const clonePlainObject = (value) => ({ ...value });

function mapIfArray(value) {
	return Array.isArray(value) ? value.map(clonePlainObject) : value;
}

function copyIfArray(value) {
	return Array.isArray(value) ? [...value] : value;
}

export function projectSnapshot({ state, total, range, interactions, limit = 80, countEarlierTurns }) {
	const requested = Number.isInteger(limit) && limit > 0 ? limit : 80;
	const size = Math.min(requested, total);
	const rawStart = Math.max(0, total - size);
	const floor = Math.max(0, rawStart - TURN_ALIGN_LIMIT);
	const window = range(floor, total);
	const start = floor + alignToTurnStart(window, rawStart - floor);
	const messages = window.slice(start - floor).map(capMessage);
	const earlierTurns =
		typeof countEarlierTurns === "function" ? countEarlierTurns(start) : undefined;
	const tools = Object.values(state.toolExecutions).slice(-32).map(capTool);
	const doc = {
		seq: state.seq ?? 0,
		session: { ...state.session },
		messages,
		history: {
			hasMore: start > 0,
			oldestId: messages[0]?.id ?? null,
			...(typeof earlierTurns === "number" && earlierTurns >= 0 ? { earlierTurns } : {}),
		},
		subagents: mapIfArray(state.subagents ?? []),
		todos: mapIfArray(state.todos),
		todoBudget: mapIfArray(state.todoBudget ?? []),
		usage: state.usage
			? {
					...state.usage,
					tokens: state.usage.tokens ? { ...state.usage.tokens } : state.usage.tokens,
					cost: state.usage.cost ? { ...state.usage.cost } : state.usage.cost,
				}
			: state.usage,
		meta: { ...state.meta },
		draft: {
			...state.draft,
			images: copyIfArray(state.draft?.images),
			texts: copyIfArray(state.draft?.texts),
			composer:
				state.draft?.composer && typeof state.draft.composer === "object"
					? { ...state.draft.composer }
					: state.draft?.composer,
		},
		completion: {
			...state.completion,
			items: mapIfArray(state.completion?.items),
		},
		pendingInteractions: interactions,
		widgets: Object.entries(state.widgets).map(([key, lines]) => ({
			key,
			lines: copyIfArray(lines),
		})),
		toasts: mapIfArray(state.toasts),
		streaming: Boolean(state.meta.busy),
		models: compactModels(state.models),
		thinkingLevel: state.meta.thinkingLevel,
		thinkingLevels: state.meta.thinkingLevels,
		modes: state.meta.modes,
		sessions: mapIfArray(state.sessions),
		queue: {
			steering: copyIfArray(state.queue?.steering),
			followUp: copyIfArray(state.queue?.followUp),
		},
		fence:
			state.meta.fence && typeof state.meta.fence === "object"
				? { ...state.meta.fence }
				: state.meta.fence,
		fenceStatus:
			state.fenceStatus && typeof state.fenceStatus === "object"
				? { ...state.fenceStatus }
				: state.fenceStatus,
		toolExecutions: Object.fromEntries(tools.map((entry) => [entry.toolCallId, entry])),
		telemetry: snapshotTelemetry(state.telemetry),
	};
	return fitSnapshot(doc);
}
