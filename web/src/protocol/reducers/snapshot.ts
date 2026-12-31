import { boundMessages } from "../../lib/message-budget";
import type {
	MetaState,
	OverlaySummary,
	ServerFrame,
	SurfaceDocument,
	UiMessage,
	WebState,
} from "../types";
import {
	applySurfaceOps,
	flattenSurface,
	normalizeOverlays,
	normalizeSurfaceDocument,
	overlaysFromDocument,
} from "../surface";
import { isRecord } from "../guards";
import { normalizeWidgets } from "./widgets";
import {
	mergeSessions,
	metaFromSnapshot,
	normalizeDraft,
	normalizeInteractions,
	normalizeMessages,
	normalizeModel,
	normalizeModels,
	normalizeModes,
	normalizeNotifications,
	normalizeQueue,
	normalizeSession,
	normalizeTodoBudget,
	normalizeTodos,
	normalizeToolMap,
	normalizeUsage,
	pickSnapshot,
} from "./normalize";
import {
	createInitialTelemetryState,
	normalizeSubagents,
	normalizeTelemetry,
} from "./frames";
import { liveCommit } from "./live";
import { MessageLog } from "../message-log";
import type { LiveHistory, LiveSessionWithHistory } from "./live";

export function surfacePatch(
	document: SurfaceDocument,
	overlays: OverlaySummary[],
): Pick<WebState, "surface" | "surfaceDoc" | "overlays" | "hasLiveOverlay"> {
	return {
		surface: document,
		surfaceDoc: flattenSurface(document),
		overlays,
		hasLiveOverlay: overlays.length > 0,
	};
}

function normalizeSurfaceForSnapshot(raw: unknown): SurfaceDocument {
	const document = normalizeSurfaceDocument(raw);
	if (isRecord(raw) && Array.isArray(raw.ops) && !raw.root) {
		return applySurfaceOps(document, raw.ops);
	}
	return document;
}

export function reduceSnapshot(state: WebState, frame: ServerFrame): WebState {
	const snap = pickSnapshot(frame);
	const session = normalizeSession(snap.session);
	const switched = session?.id && session.id !== state.liveSession.session?.id;
	// The stable-field merge preserves missing model data within one session.
	// Do not inherit a model selection across the snapshot barrier.
	const base = switched ? { ...state, model: null, meta: { ...state.meta, busy: false, model: null } } : state;
	const meta = metaFromSnapshot(snap, base.meta);
	const isBusy =
		typeof meta.busy === "boolean"
			? meta.busy
			: typeof snap.streaming === "boolean"
				? Boolean(snap.streaming)
				: state.streaming;
	const settleIdleMessage = (message: UiMessage): UiMessage => {
		if (
			!message.streaming &&
			!message.blocks?.some(
				(b) => (b.type === "toolCall" || b.type === "tool") && b.status === "running",
			)
		) {
			return message;
		}
		return {
			...message,
			streaming: false,
			blocks: message.blocks?.map((block) =>
				(block.type === "toolCall" || block.type === "tool") && block.status === "running"
					? {
							...block,
							status:
								block.type === "toolCall" && block.isError
									? ("failed" as const)
									: ("completed" as const),
						}
					: block,
			),
		};
	};
	const tail = normalizeMessages(snap.messages).map((message, index, all) => {
		const normalized = {
			...message,
			streaming: isBusy && Boolean(message.streaming) && index === all.length - 1,
		};
		return isBusy ? normalized : settleIdleMessage(normalized);
	});
	const previous = state.liveSession.messages;
	const previousHistory = (state.liveSession as LiveSessionWithHistory).history;
	const sameSession = Boolean(session?.id && session.id === state.liveSession.session?.id);
	const snapHistory = isRecord(snap.history) ? snap.history : null;
	const snapEarlierTurns =
		snapHistory && typeof snapHistory.earlierTurns === "number" && Number.isFinite(snapHistory.earlierTurns) && snapHistory.earlierTurns >= 0
			? Math.trunc(snapHistory.earlierTurns)
			: undefined;
	const nextHistory: LiveHistory | undefined = snapHistory
		? {
				hasMore: snapHistory.hasMore === true,
				oldestId: typeof snapHistory.oldestId === "string" ? snapHistory.oldestId : null,
				...(snapEarlierTurns !== undefined ? { earlierTurns: snapEarlierTurns } : {}),
			}
		: undefined;
	let history = nextHistory ?? (sameSession ? previousHistory : undefined);
	const hasMore = history?.hasMore === true;
	let anchor = -1;
	for (const candidate of tail) {
		const index = previous.findIndex((message) => message.id === candidate.id);
		if (index >= 0) {
			anchor = index;
			break;
		}
	}
	const tailIds = new Set(tail.map((message) => message.id));
	let messages = MessageLog.from(tail);
	if (sameSession && previous.length > 0) {
		if (anchor >= 0) {
			if (anchor > 0 && previousHistory) history = previousHistory;
			const kept = previous
				.slice(0, anchor)
				.filter((message) => !tailIds.has(message.id));
			messages = MessageLog.from([
				...(isBusy ? kept : kept.map(settleIdleMessage)),
				...tail,
			]);
		} else if (hasMore) {
			const kept = previous.filter((message) => !tailIds.has(message.id));
			messages = MessageLog.from([
				...(isBusy ? kept : kept.map(settleIdleMessage)),
				...tail,
			]);
		}
	}
	// Do not pin every historical prefix across successive snapshots. Only
	// evict rows the current server can page back, never an in-flight tail.
	if (snapHistory?.hasMore === true && anchor > 0 && messages.length > tail.length) {
		const chunk = boundMessages(messages.toArray(), "tail", tail.length);
		if (chunk.dropped) {
			messages = MessageLog.from(chunk.rows);
			history = { hasMore: true, oldestId: chunk.rows[0].id,
				earlierTurns: (history?.earlierTurns ?? 0) + chunk.turns };
		}
	}
	const todoBudget =
		snap.todoBudget !== undefined
			? normalizeTodoBudget(snap.todoBudget)
			: sameSession
				? state.todoBudget
				: [];
	const todos = normalizeTodos(snap.todos ?? snap.todoPhases, todoBudget);
	const models = snap.models !== undefined ? normalizeModels(snap.models) : state.models;
	const model = normalizeModel(meta.model) ?? session?.model ??
		(snap.models !== undefined && models.length === 1 ? models[0] : base.model);
	const surface = normalizeSurfaceForSnapshot(snap.surface ?? snap.surfaceDoc ?? null);
	const overlays = normalizeOverlays(snap.overlays);
	const derivedOverlays = overlays.length ? overlays : overlaysFromDocument(surface);
	const draft = normalizeDraft(snap.draft, state.draft);
	const interactions = normalizeInteractions(snap.pendingInteractions ?? snap.interactions);
	const notifications = Array.isArray(snap.notifications ?? snap.toasts)
		? normalizeNotifications(snap.notifications ?? snap.toasts)
		: state.notifications;
	const widgets = normalizeWidgets(snap.widgets);
	const rawTools = normalizeToolMap(snap.toolExecutions) ?? (sameSession ? state.toolExecutions : {});
	const tools = isBusy
		? rawTools
		: Object.fromEntries(
				Object.entries(rawTools).map(([id, entry]) => [
					id,
					entry.status === "running"
						? { ...entry, status: entry.isError ? ("failed" as const) : ("completed" as const) }
						: entry,
				]),
			);
	const usage = snap.usage !== undefined ? normalizeUsage(snap.usage) : sameSession ? state.usage : null;
	const metaThinking = meta.thinkingLevel;
	const snapThinking = snap.thinkingLevel;
	const thinkingLevel =
		metaThinking === null || typeof metaThinking === "string"
			? metaThinking
			: snapThinking === null || typeof snapThinking === "string"
				? snapThinking
				: state.thinkingLevel;
	const nextMeta: MetaState = {
		...meta,
		readOnlyHistory: snap.readOnlyHistory === true,
		model,
		thinkingLevel,
		modes: normalizeModes(meta.modes ?? snap.modes ?? state.modes),
		busy: isBusy,
	};
	return liveCommit(base, { messages, session, history }, {
		todos: todos.tasks,
		todoPhases: todos.phases,
		todoBudget,
		queue: normalizeQueue(snap.queue),
		models,
		model,
		thinkingLevel: nextMeta.thinkingLevel ?? null,
		thinkingLevels: Array.isArray(meta.thinkingLevels)
			? meta.thinkingLevels
			: Array.isArray(snap.thinkingLevels)
				? snap.thinkingLevels.map(String)
				: state.thinkingLevels,
		modes: nextMeta.modes ?? {},
		meta: nextMeta,
		usage,
		draft,
		openInteractions: interactions,
		sessions:
			snap.sessions !== undefined ? mergeSessions(state.sessions, snap.sessions) : state.sessions,
		// AppShell waits for the barrier snapshot before replacing the session.
		subagentViews: sameSession ? state.subagentViews : {},
		subagents:
			snap.subagents !== undefined
				? normalizeSubagents(snap.subagents)
				: sameSession
					? state.subagents
					: [],
		toolExecutions: tools,
		widgets: widgets ?? (sameSession ? state.widgets : {}),
		telemetry:
			snap.telemetry !== undefined
				? normalizeTelemetry(snap.telemetry)
				: sameSession
					? state.telemetry
					: createInitialTelemetryState(),
		notifications,
		fenceStatus:
			typeof snap.fenceStatus === "string"
				? snap.fenceStatus
				: typeof (isRecord(snap.fence) ? snap.fence.status : undefined) === "string"
					? String((snap.fence as Record<string, unknown>).status)
					: state.fenceStatus,
		streaming: isBusy,
		turnActive: isBusy,
		...surfacePatch(surface, derivedOverlays),
	});
}
