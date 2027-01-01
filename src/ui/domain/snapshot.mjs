// Pure snapshot projection and frame-size capping.
// Zero I/O, zero async/await, zero host imports.

import { isRealUser } from "../../shared/transcript-groups.mjs";
import { alignToTurnStart, TURN_ALIGN_LIMIT } from "./history-page.mjs";
import { predictionEfforts } from "./prediction-effort.mjs";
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
		for (const [key, item] of Object.entries(value)) {
			if (key === "trace") continue;
			next[key] = capValue(item, limit);
		}
		return next;
	}
	return value;
}

/** Remove diagnostic trace arrays (hundreds of KB per bash result) recursively. */
function stripTraceDeep(value) {
	if (Array.isArray(value)) {
		let changed = false;
		const next = value.map((item) => {
			const cleaned = stripTraceDeep(item);
			if (cleaned !== item) changed = true;
			return cleaned;
		});
		return changed ? next : value;
	}
	if (value && typeof value === "object") {
		let changed = false;
		const next = {};
		for (const [key, item] of Object.entries(value)) {
			if (key === "trace") {
				changed = true;
				continue;
			}
			const cleaned = stripTraceDeep(item);
			if (cleaned !== item) changed = true;
			next[key] = cleaned;
		}
		return changed ? next : value;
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
	if (next.details != null) next.details = capValue(next.details, MAX_TOOL_CHARS);
	if (typeof next.resultText === "string" && next.resultText.length > MAX_TOOL_CHARS) {
		next.resultText = cappedText(next.resultText, MAX_TOOL_CHARS).text;
		next.truncated = true;
	}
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
	if (next.details !== undefined && next.details !== null) {
		next.details = capValue(next.details, MAX_TOOL_CHARS);
	}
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
	if (next.details !== undefined && next.details !== null) {
		next.details = capValue(next.details, MAX_TOOL_CHARS);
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
		const efforts = predictionEfforts(model);
		if (efforts.length) entry.predictionEfforts = efforts;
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
	if (Array.isArray(next.messages)) {
		let messagesChanged = false;
		const messages = next.messages.map((message) => {
			if (!message || typeof message !== "object" || message.details == null) return message;
			const cleaned = stripTraceDeep(message.details);
			if (cleaned === message.details) return message;
			messagesChanged = true;
			return { ...message, details: capValue(cleaned, MAX_TOOL_CHARS) };
		});
		if (messagesChanged) {
			next.messages = messages;
			changed = true;
		}
	}
	if (next.toolExecutions && typeof next.toolExecutions === "object") {
		let toolsChanged = false;
		const tools = {};
		for (const [key, entry] of Object.entries(next.toolExecutions)) {
			if (!entry || typeof entry !== "object") {
				tools[key] = entry;
				continue;
			}
			let updated = entry;
			for (const field of ["details", "result", "partialResult"]) {
				if (updated[field] === undefined || updated[field] === null) continue;
				const cleaned = stripTraceDeep(updated[field]);
				if (cleaned === updated[field]) continue;
				if (updated === entry) updated = { ...entry };
				updated[field] = cleaned;
			}
			if (updated !== entry) toolsChanged = true;
			tools[key] = updated;
		}
		if (toolsChanged) {
			next.toolExecutions = tools;
			changed = true;
		}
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
	const originalMessages = doc.messages;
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
		...(requestedEarlierTurns !== undefined
			? { earlierTurns: requestedEarlierTurns +
				originalMessages.slice(0, initialMessageCount - doc.messages.length).filter(isRealUser).length }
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

// Keep a contiguous, pageable suffix. Prefer whole turns, but never let a
// single long turn pull hundreds of results into the first response.
const RECENT_ROWS = 24;
const RECENT_TURNS = 3;
const RECENT_BYTES = 128 * 1024;
const wireSizes = new WeakMap();

function recentStart(messages) {
	let start = messages.length;
	let boundary;
	let turns = 0;
	let bytes = 0;
	while (start > 0) {
		const row = messages[start - 1];
		let size = wireSizes.get(row);
		if (size === undefined) {
			size = Buffer.byteLength(JSON.stringify(row));
			wireSizes.set(row, size);
		}
		// Keep at least a prompt/reply or tool call/result pair together.
		if (bytes + size > RECENT_BYTES && messages.length - start >= 2) break;
		bytes += size;
		start--;
		if (isRealUser(row)) {
			boundary = start;
			if (++turns === RECENT_TURNS) break;
		}
	}
	return boundary ?? start;
}

function recentTools(entries, messages) {
	const visible = new Set();
	for (const message of messages) {
		if (message.toolCallId) visible.add(message.toolCallId);
		for (const block of message.blocks ?? []) {
			if (block.type === "toolCall") visible.add(block.id);
		}
	}
	return entries.filter(tool => tool.status === "running" || visible.has(tool.toolCallId));
}

export function projectSnapshot({ state, total, range, interactions, limit, countEarlierTurns }) {
	const recent = !Number.isInteger(limit) || limit <= 0;
	const rawStart = Math.max(0, total - (recent ? RECENT_ROWS : limit));
	const floor = recent ? rawStart : Math.max(0, rawStart - TURN_ALIGN_LIMIT);
	const window = range(floor, total);
	const rows = recent ? window.map(capMessage) : window;
	const offset = recent ? recentStart(rows) : alignToTurnStart(window, rawStart - floor);
	const start = floor + offset;
	const messages = recent ? rows.slice(offset) : rows.slice(offset).map(capMessage);
	const earlierTurns =
		typeof countEarlierTurns === "function" ? countEarlierTurns(start) : undefined;
	const entries = Object.values(state.toolExecutions).slice(-32);
	const tools = (recent && start > 0 ? recentTools(entries, messages) : entries).map(capTool);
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
			...(state.queue?.itemIds ? { itemIds: state.queue.itemIds } : {}),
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
