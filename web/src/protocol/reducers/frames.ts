import { localReplyStart } from "../../lib/reply-time";
import type {
	MetaState,
	ModelLedgerBucket,
	ModelLedgerTotal,
	Notification,
	PrefixDifference,
	PrefixObservation,
	ServerFrame,
	SubagentRun,
	SubagentStatus,
	SubagentToolEntry,
	TelemetryState,
	WebState,
} from "../types";
import { asNumber, asString, isRecord } from "../guards";
import {
	mergeSessions,
	normalizeInteraction,
	normalizeInteractionError,
	normalizeMessages,
	normalizeModel,
	normalizeModels,
	normalizeModes,
	normalizeQueue,
	normalizeTodoBudget,
	normalizeTodos,
	normalizeUsage,
} from "./normalize";
import { sameModel } from "./stable";
import { liveCommit } from "./live";
import { describeClientError } from "../../lib/shell-view";
import { MessageLog } from "../message-log";

function appendNotification(
	state: WebState,
	level: string,
	message: string,
): Notification[] {
	return [
		...state.notifications.slice(-19),
		{
			id: `toast-${state.notifications.length}-${Date.now()}`,
			level,
			message,
		},
	];
}

function normalizeSubagentStatus(value: unknown): SubagentStatus {
	if (value === "completed" || value === "aborted" || value === "failed") return value;
	return "running";
}

function normalizeRecentTools(raw: unknown): SubagentToolEntry[] {
	if (!Array.isArray(raw)) return [];
	const out: SubagentToolEntry[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const name = asString(entry.name);
		if (!name) continue;
		const status: SubagentToolEntry["status"] =
			entry.status === "failed" || entry.status === "completed" ? entry.status : "running";
		out.push({ name, status });
	}
	return out.slice(-6);
}

export function normalizeSubagent(raw: unknown): SubagentRun | null {
	if (!isRecord(raw)) return null;
	const id = asString(raw.id ?? raw.scopeId);
	if (!id) return null;
	const status = normalizeSubagentStatus(raw.status);
	return {
		id,
		agent: asString(raw.agent, "subagent"),
		model: typeof raw.model === "string" && raw.model ? raw.model : undefined,
		description: asString(raw.description, id),
		task: asString(raw.task, asString(raw.description)),
		status,
		sessionFile: typeof raw.sessionFile === "string" && raw.sessionFile ? raw.sessionFile : undefined,
		parentToolCallId:
			typeof raw.parentToolCallId === "string" && raw.parentToolCallId
				? raw.parentToolCallId
				: undefined,
		currentTool:
			status === "running" && typeof raw.currentTool === "string" && raw.currentTool
				? raw.currentTool
				: undefined,
		recentTools: normalizeRecentTools(raw.recentTools),
		toolCount: Math.max(0, Math.floor(asNumber(raw.toolCount) ?? 0)),
		tokens: Math.max(0, Math.floor(asNumber(raw.tokens) ?? 0)),
		durationMs: Math.max(0, Math.floor(asNumber(raw.durationMs) ?? 0)),
		startedAt: asNumber(raw.startedAt) ?? Date.now(),
		updatedAt: asNumber(raw.updatedAt) ?? Date.now(),
		detached: raw.detached === true,
	};
}

export function normalizeSubagents(raw: unknown): SubagentRun[] {
	if (!Array.isArray(raw)) return [];
	const out: SubagentRun[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const item = normalizeSubagent(entry);
		if (!item || seen.has(item.id)) continue;
		seen.add(item.id);
		out.push(item);
	}
	return out;
}

function reduceSubagentUpdate(state: WebState, frame: ServerFrame): WebState {
	if (Array.isArray(frame.subagents)) {
		return { ...state, subagents: normalizeSubagents(frame.subagents) };
	}
	const incoming = normalizeSubagent(frame.subagent ?? frame);
	if (!incoming) return state;
	const index = state.subagents.findIndex((item) => item.id === incoming.id);
	if (index < 0) {
		return { ...state, subagents: [...state.subagents, incoming] };
	}
	const existing = state.subagents[index];
	const next = [...state.subagents];
	next[index] = { ...existing, ...incoming };
	return { ...state, subagents: next };
}

function reduceCommandPending(state: WebState, frame: ServerFrame): WebState {
	const id = asString(frame.requestId);
	const command = asString(frame.command);
	if (!id || !command || state.commands[id]) return state;
	const sessionId =
		typeof frame.sessionId === "string" ? frame.sessionId : state.liveSession.session?.id;
	return {
		...state,
		commands: { ...state.commands, [id]: { command, status: "pending", sessionId } },
	};
}

function reduceCommandResult(state: WebState, frame: ServerFrame): WebState {
	const id = asString(frame.requestId);
	const entry = state.commands[id];
	if (!entry || entry.status !== "pending" || typeof frame.ok !== "boolean") return state;
	const code = typeof frame.code === "string" ? frame.code : undefined;
	const message = typeof frame.message === "string" ? frame.message : undefined;
	return {
		...state,
		commands: {
			...state.commands,
			[id]: { ...entry, status: frame.ok ? "ok" : "error", code, message, value: frame.value },
		},
		notifications: frame.ok
			? state.notifications
			: appendNotification(
					state,
					"error",
					describeClientError(code ?? "failed", message),
				),
	};
}

function reduceHistoryPage(state: WebState, frame: ServerFrame): WebState {
	if (frame.ok === false || !Array.isArray(frame.messages)) return state;
	const page = isRecord(frame.history) ? frame.history : frame;
	const incoming = normalizeMessages(frame.messages);
	const seen = new Set(state.liveSession.messages.map((message) => message.id));
	const older = incoming.filter((message) => {
		if (seen.has(message.id)) return false;
		seen.add(message.id);
		return true;
	});
	const earlierTurns =
		typeof page.earlierTurns === "number" && Number.isFinite(page.earlierTurns) && page.earlierTurns >= 0
			? Math.trunc(page.earlierTurns)
			: undefined;
	const nextHistory = {
		hasMore: page.hasMore === true && incoming.length > 0,
		oldestId: older[0]?.id ?? state.liveSession.messages[0]?.id ?? null,
		...(earlierTurns !== undefined ? { earlierTurns } : {}),
	};
	if (older.length === 0) {
		return liveCommit(state, { history: nextHistory });
	}
	return liveCommit(state, {
		messages: MessageLog.from([...older, ...state.liveSession.messages]),
		history: nextHistory,
	});
}

function reduceInteractionOpen(state: WebState, frame: ServerFrame): WebState {
	const request = normalizeInteraction(frame);
	if (!request) return state;
	// 已答卡不复活：close 后同 id 的 open 回放（重连快照重演）直接丢弃。
	if (request.id in state.resolvedInteractions) return state;
	const interactionErrors = { ...state.interactionErrors };
	delete interactionErrors[request.id];
	return {
		...state,
		openInteractions: [
			...state.openInteractions.filter((item) => item.id !== request.id),
			request,
		],
		interactionErrors,
	};
}

function reduceInteractionClose(state: WebState, frame: ServerFrame): WebState {
	const id = asString(
		frame.requestId ??
			(isRecord(frame.request) ? frame.request.id : undefined) ??
			frame.id,
	);
	if (!id) return state;
	const resolved = { ...state.resolvedInteractions };
	resolved[id] = asString(frame.resolvedBy, "web");
	const interactionErrors = { ...state.interactionErrors };
	delete interactionErrors[id];
	return {
		...state,
		openInteractions: state.openInteractions.filter((item) => item.id !== id),
		resolvedInteractions: resolved,
		interactionErrors,
	};
}

function reduceInteractionError(state: WebState, frame: ServerFrame): WebState {
	const id = asString(frame.requestId);
	if (!id) {
		return {
			...state,
			notifications: appendNotification(
				state,
				"error",
				describeClientError(asString(frame.code), asString(frame.message) || "交互校验失败"),
			),
		};
	}
	const error = normalizeInteractionError(frame);
	return {
		...state,
		interactionErrors: error
			? { ...state.interactionErrors, [id]: error }
			: state.interactionErrors,
	};
}

function reduceTodoUpdate(state: WebState, frame: ServerFrame): WebState {
	const budget = frame.budget !== undefined ? normalizeTodoBudget(frame.budget) : state.todoBudget;
	const todos = normalizeTodos(frame.phases ?? frame.todos ?? frame, budget);
	return { ...state, todos: todos.tasks, todoPhases: todos.phases, todoBudget: budget };
}

function reduceUsageUpdate(state: WebState, frame: ServerFrame): WebState {
	return { ...state, usage: normalizeUsage(frame) };
}

function reduceMetaUpdate(state: WebState, frame: ServerFrame): WebState {
	const raw = isRecord(frame.meta) ? { ...frame.meta, ...frame } : frame;
	const model = normalizeModel(raw.model) ?? state.model;
	const changedModel = model && !sameModel(model, state.model);
	const thinkingLevels = Array.isArray(raw.thinkingLevels)
		? raw.thinkingLevels.map(String)
		: changedModel ? [] : state.thinkingLevels;
	const hasThinkingLevel =
		raw.thinkingLevel === null || typeof raw.thinkingLevel === "string";
	const thinkingLevel: string | null = hasThinkingLevel
		? (raw.thinkingLevel as string | null)
		: changedModel ? null : state.thinkingLevel;
	const meta: MetaState = {
		...state.meta,
		...raw,
		...("replyElapsedMs" in raw ? { replyLocalStart: localReplyStart(raw.replyElapsedMs) } : {}),
		model: model ?? state.meta.model,
		thinkingLevel,
		thinkingLevels,
		modes: isRecord(raw.modes) ? normalizeModes(raw.modes) : state.modes,
		busy: typeof raw.busy === "boolean" ? raw.busy : state.meta.busy,
		fence: isRecord(raw.fence) ? raw.fence : state.meta.fence,
	};
	const models = Array.isArray(raw.models) ? normalizeModels(raw.models) : state.models;
	const mergedModels =
		meta.canRefreshModels !== true && model && !models.some((entry) => sameModel(entry, model)) ? [model, ...models] : models;
	const title =
		typeof raw.title === "string" ? raw.title : (state.liveSession.session?.title ?? null);
	const session =
		raw.title !== undefined
			? { ...(state.liveSession.session ?? { id: "live" }), title }
			: undefined;
	return liveCommit(state, session ? { session } : {}, {
		meta,
		model,
		thinkingLevel,
		modes: meta.modes ?? {},
		turnActive: typeof raw.busy === "boolean" ? raw.busy : state.turnActive,
		streaming: typeof raw.busy === "boolean" ? raw.busy : state.streaming,
		queue: isRecord(raw.queue) ? normalizeQueue(raw.queue) : state.queue,
		models: mergedModels,
		sessions: Array.isArray(raw.sessions)
			? mergeSessions(state.sessions, raw.sessions)
			: state.sessions,
		thinkingLevels,
	});
}

function reduceToast(state: WebState, frame: ServerFrame): WebState {
	const message = asString(frame.message);
	if (!message) return state;
	return {
		...state,
		notifications: appendNotification(state, asString(frame.level, "info"), message),
	};
}

function reduceWidgetUpdate(state: WebState, frame: ServerFrame): WebState {
	const key = asString(frame.key);
	if (!key) return state;
	const widgets = { ...state.widgets };
	if (frame.lines === null || frame.lines === undefined) {
		delete widgets[key];
	} else {
		widgets[key] = Array.isArray(frame.lines) ? frame.lines.map(String) : [String(frame.lines)];
	}
	return { ...state, widgets };
}

function reduceClientError(state: WebState, frame: ServerFrame): WebState {
	return {
		...state,
		notifications: appendNotification(
			state,
			"warning",
			`命令未执行：${describeClientError(asString(frame.code), asString(frame.message))}`,
		),
	};
}

const EMPTY_LEDGER_TOTAL: ModelLedgerTotal = {
	input: 0,
	cacheRead: 0,
	cacheWrite: 0,
	output: 0,
	cost: 0,
	cacheRate: 0,
	requests: 0,
};

export function createInitialTelemetryState(): TelemetryState {
	return {
		prefix: {
			latest: null,
			history: [],
			breakCount: 0,
			preservedCount: 0,
		},
		ledger: {
			updatedAt: null,
			total: { ...EMPTY_LEDGER_TOTAL },
			buckets: [],
		},
	};
}

function nonNegative(value: unknown): number {
	const num = asNumber(value);
	return num !== undefined && num >= 0 ? num : 0;
}

function nullableInt(value: unknown): number | null {
	const num = asNumber(value);
	return num !== undefined && Number.isInteger(num) && num >= 0 ? num : null;
}

function nullableText(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function normalizePrefixDifference(raw: unknown): PrefixDifference | null {
	if (!isRecord(raw)) return null;
	const index = nullableInt(raw.index);
	if (index === null) return null;
	return {
		index,
		before: nullableText(raw.before),
		after: nullableText(raw.after),
	};
}

function normalizePrefixObservation(raw: unknown): PrefixObservation | null {
	if (!isRecord(raw)) return null;
	const classification = nullableText(raw.classification);
	if (!classification) return null;
	return {
		scopeId: nullableText(raw.scopeId) ?? "main",
		role: nullableText(raw.role) ?? "steward",
		provider: nullableText(raw.provider),
		modelId: nullableText(raw.modelId),
		sequence: nullableInt(raw.sequence) ?? 0,
		classification,
		format: nullableText(raw.format),
		reason: nullableText(raw.reason),
		messageCount: nullableInt(raw.messageCount),
		changedFields: Array.isArray(raw.changedFields)
			? raw.changedFields.filter((item): item is string => typeof item === "string" && item.trim() !== "")
			: [],
		commonMessages: nullableInt(raw.commonMessages),
		beforeMessages: nullableInt(raw.beforeMessages),
		firstDifference: normalizePrefixDifference(raw.firstDifference),
		timestamp: Math.floor(nonNegative(raw.timestamp)),
	};
}

const LEDGER_BUCKET_ROLES: Record<ModelLedgerBucket["role"], true> = {
	root: true,
	steward: true,
	qa: true,
	devops: true,
};

function normalizeLedgerBucket(raw: unknown): ModelLedgerBucket | null {
	if (!isRecord(raw)) return null;
	const rawRole = typeof raw.role === "string" ? raw.role : "";
	const role: ModelLedgerBucket["role"] = Object.hasOwn(LEDGER_BUCKET_ROLES, rawRole)
		? (rawRole as ModelLedgerBucket["role"])
		: "root";
	const provider = nullableText(raw.provider) ?? "unknown";
	const modelId = nullableText(raw.modelId) ?? "unknown";
	return {
		key: nullableText(raw.key) ?? `${role}:${provider}/${modelId}`,
		role,
		provider,
		modelId,
		input: nonNegative(raw.input),
		cacheRead: nonNegative(raw.cacheRead),
		cacheWrite: nonNegative(raw.cacheWrite),
		output: nonNegative(raw.output),
		cost: nonNegative(raw.cost),
		cacheRate: Math.min(1, nonNegative(raw.cacheRate)),
		requests: Math.floor(nonNegative(raw.requests)),
	};
}

export function normalizeTelemetry(raw: unknown): TelemetryState {
	if (!isRecord(raw)) return createInitialTelemetryState();
	const rawPrefix = isRecord(raw.prefix) ? raw.prefix : null;
	const rawLedger = isRecord(raw.ledger) ? raw.ledger : null;
	const history = Array.isArray(rawPrefix?.history)
		? rawPrefix.history
				.map(normalizePrefixObservation)
				.filter((item): item is PrefixObservation => item !== null)
				.slice(-32)
		: [];
	const latest =
		normalizePrefixObservation(rawPrefix?.latest) ??
		(history.length > 0 ? history[history.length - 1] : null);
	const rawTotal = isRecord(rawLedger?.total) ? rawLedger.total : null;
	const total: ModelLedgerTotal = rawTotal
		? {
				input: nonNegative(rawTotal.input),
				cacheRead: nonNegative(rawTotal.cacheRead),
				cacheWrite: nonNegative(rawTotal.cacheWrite),
				output: nonNegative(rawTotal.output),
				cost: nonNegative(rawTotal.cost),
				cacheRate: Math.min(1, nonNegative(rawTotal.cacheRate)),
				requests: Math.floor(nonNegative(rawTotal.requests)),
			}
		: { ...EMPTY_LEDGER_TOTAL };
	const buckets = Array.isArray(rawLedger?.buckets)
		? rawLedger.buckets
				.map(normalizeLedgerBucket)
				.filter((item): item is ModelLedgerBucket => item !== null)
		: [];
	return {
		prefix: {
			latest,
			history,
			breakCount: Math.floor(nonNegative(rawPrefix?.breakCount)),
			preservedCount: Math.floor(nonNegative(rawPrefix?.preservedCount)),
		},
		ledger: {
			updatedAt: asNumber(rawLedger?.updatedAt) !== undefined ? Math.floor(nonNegative(rawLedger?.updatedAt)) : null,
			total,
			buckets,
		},
	};
}

function reduceTelemetryUpdate(state: WebState, frame: ServerFrame): WebState {
	const raw = isRecord(frame.telemetry) ? frame.telemetry : frame;
	if (!isRecord(raw.prefix) && !isRecord(raw.ledger)) return state;
	return { ...state, telemetry: normalizeTelemetry(raw) };
}

export function reduceFrame(state: WebState, frame: ServerFrame): WebState | undefined {
	switch (frame.type) {
		case "command.pending":
			return reduceCommandPending(state, frame);
		case "command.result":
			return reduceCommandResult(state, frame);
		case "history.page":
			return reduceHistoryPage(state, frame);
		case "interaction.open":
			return reduceInteractionOpen(state, frame);
		case "interaction.close":
			return reduceInteractionClose(state, frame);
		case "interaction.error":
			return reduceInteractionError(state, frame);
		case "todo.update":
			return reduceTodoUpdate(state, frame);
		case "usage.update":
			return reduceUsageUpdate(state, frame);
		case "meta.update":
			return reduceMetaUpdate(state, frame);
		case "toast":
			return reduceToast(state, frame);
		case "widget.update":
			// 前端已删 WidgetStrip：安全丢弃，不驱动任何面板、不改核心状态。
			return state;
		case "client.error":
			return reduceClientError(state, frame);
		case "subagent.update":
			return reduceSubagentUpdate(state, frame);
		case "telemetry.update":
			// 前端已删遥测面：安全丢弃，不改 messages/session/model。
			return state;
		default:
			return undefined;
	}
}
