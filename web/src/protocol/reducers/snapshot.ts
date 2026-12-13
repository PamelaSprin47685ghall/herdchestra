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
	normalizeArtifacts,
	normalizeDraft,
	normalizeInteractions,
	normalizeMessages,
	normalizeModel,
	normalizeModels,
	normalizeModes,
	normalizeNotifications,
	normalizeQueue,
	normalizeSession,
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

/**
 * A snapshot ships the live project's session list, and those entries carry a
 * path but no `cwd`. The project directory is knowable from the live session
 * (`sessionDir`), so stamp it on: without it the sidebar files the whole
 * project under "未归属项目" and the project group empties out.
 */
function withProjectCwd(
	raw: unknown,
	rawSession: unknown,
	cwd: string | null,
): unknown {
	if (!Array.isArray(raw) || !cwd || !isRecord(rawSession)) return raw;
	const dir = typeof rawSession.sessionDir === "string" ? rawSession.sessionDir : null;
	if (!dir) return raw;
	const prefix = dir.endsWith("/") ? dir : `${dir}/`;
	return raw.map((entry) => {
		if (!isRecord(entry)) return entry;
		if (typeof entry.cwd === "string" && entry.cwd) return entry;
		const path = typeof entry.path === "string" ? entry.path : "";
		if (!path.startsWith(prefix)) return entry;
		return { ...entry, cwd };
	});
}

export function reduceSnapshot(state: WebState, frame: ServerFrame): WebState {
	const snap = pickSnapshot(frame);
	const meta = metaFromSnapshot(snap, state.meta);
	const session = normalizeSession(snap.session);
	const projectSessions = withProjectCwd(snap.sessions, snap.session, session?.cwd ?? null);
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
	const nextHistory: LiveHistory | undefined = snapHistory
		? {
				hasMore: snapHistory.hasMore === true,
				oldestId: typeof snapHistory.oldestId === "string" ? snapHistory.oldestId : null,
			}
		: undefined;
	const history = nextHistory ?? (sameSession ? previousHistory : undefined);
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
	const todos = normalizeTodos(snap.todos ?? snap.todoPhases);
	const models = snap.models !== undefined ? normalizeModels(snap.models) : state.models;
	const model = normalizeModel(meta.model) ?? (models.length === 1 ? models[0] : state.model);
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
	const usage = snap.usage !== undefined ? normalizeUsage(snap.usage) : state.usage;
	const nextMeta: MetaState = {
		...meta,
		model,
		thinkingLevel:
			typeof meta.thinkingLevel === "string"
				? meta.thinkingLevel
				: typeof snap.thinkingLevel === "string"
					? snap.thinkingLevel
					: state.thinkingLevel,
		modes: normalizeModes(meta.modes ?? snap.modes ?? state.modes),
		busy: isBusy,
	};
	return liveCommit(state, { messages, session, history }, {
		todos: todos.tasks,
		todoPhases: todos.phases,
		queue: normalizeQueue(snap.queue),
		models,
		model,
		thinkingLevel: nextMeta.thinkingLevel ?? null,
		thinkingLevels: Array.isArray(meta.thinkingLevels)
			? meta.thinkingLevels
			: state.thinkingLevels,
		modes: nextMeta.modes ?? {},
		meta: nextMeta,
		usage,
		draft,
		openInteractions: interactions,
		sessions: projectSessions !== undefined ? mergeSessions(state.sessions, projectSessions) : state.sessions,
		artifacts:
			snap.artifacts !== undefined
				? normalizeArtifacts(snap.artifacts)
				: sameSession
					? state.artifacts
					: [],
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
		...surfacePatch(surface, derivedOverlays),
	});
}
