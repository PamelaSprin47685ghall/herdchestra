import type { ServerFrame, SurfaceDocument, WebState } from "./types";
import {
	applySurfaceOps,
	createSurfaceDocument,
	normalizeOverlays,
	overlaysFromDocument,
} from "./surface";
import { asNumber, asString, isRecord } from "./guards";
export {
	selectDisplayGroups,
	selectUsage,
	selectModelKey,
	selectModeStatus,
	selectWorkingText,
} from "./selectors";
export type { UsageView } from "./selectors";
import {
	normalizeDraft,
	normalizeFrame,
	normalizeSession,
	replaceCatalog,
} from "./reducers/normalize";
import { liveCommit } from "./reducers/live";
import { applyDelta } from "./reducers/transcript";
import { reduceSnapshot, surfacePatch } from "./reducers/snapshot";
import { reduceSubagentDelta, reduceSubagentSnapshot } from "./reducers/subagent";
import { createInitialTelemetryState, reduceFrame } from "./reducers/frames";
export { renderIndexes } from "./reducers/live";
import { MessageLog } from "./message-log";

export type { RenderIndexes } from "./reducers/live";

export function createInitialWebState(): WebState {
	const emptyMessages = MessageLog.empty();
	return {
		transcriptSeq: 0,
		subagentViews: {},
		streamRev: 0,
		streamDirtyFrom: 0,
		commands: {},
		session: null,
		liveSession: { messages: emptyMessages, session: null },
		messages: emptyMessages,
		streaming: false,
		todos: [],
		todoPhases: [],
		todoBudget: [],
		queue: { steering: [], followUp: [] },
		models: [],
		model: null,
		thinkingLevel: null,
		thinkingLevels: [],
		modes: {},
		meta: {},
		usage: null,
		draft: { rev: 0, text: "", origin: "tui" },
		completion: { open: false, prefix: "", items: [], selectedIndex: -1, enterAccepts: false },
		openInteractions: [],
		resolvedInteractions: {},
		interactionErrors: {},
		surfaceDoc: {},
		surface: createSurfaceDocument(),
		overlays: [],
		hasLiveOverlay: false,
		notifications: [],
		fenceStatus: null,
		sessions: [],
		subagents: [],
		toolExecutions: {},
		widgets: {},
		telemetry: createInitialTelemetryState(),
	};
}

export function reduceWebState(state: WebState, rawFrame: ServerFrame): WebState {
	const frame = normalizeFrame(rawFrame);
	const next = reduceWebStateInner(state, frame);
	if (frame.type === "snapshot") {
		const seq = asNumber(frame.seq);
		if (seq !== undefined) return { ...next, transcriptSeq: seq };
	}
	return next;
}

function reduceWebStateInner(state: WebState, frame: ServerFrame): WebState {
	const activeId = state.liveSession.session?.id;
	if (
		frame.type !== "session.select" &&
		frame.type !== "session.switched" &&
		typeof frame.sessionId === "string" &&
		activeId &&
		frame.sessionId !== activeId
	) {
		return state;
	}
	const pure = reduceFrame(state, frame);
	if (pure !== undefined) return pure;
	switch (frame.type) {
		case "manager.session_renamed": {
			const { id, title } = frame;
			if (typeof id !== "string" || typeof title !== "string" || !title) return state;
			const sessions = state.sessions.map(item => item.id === id ? { ...item, title } : item);
			if (state.liveSession.session?.id !== id) return { ...state, sessions };
			const session = { ...state.liveSession.session, title };
			return { ...state, sessions, session, liveSession: { ...state.liveSession, session }, meta: { ...state.meta, title } };
		}
		case "manager.sessions":
			return Array.isArray(frame.sessions)
				? { ...state, sessions: replaceCatalog(state.sessions, frame.sessions) }
				: state;

		case "manager.instance_gone": {
			const fresh = createInitialWebState();
			return {
				...fresh,
				sessions: state.sessions,
				notifications: state.notifications,
			};
		}

		case "session.select": {
			const id = asString(frame.sessionId);
			if (!id) return state;
			const session = { id, title: typeof frame.title === "string" ? frame.title : null };
			const fresh = createInitialWebState();
			return {
				...fresh,
				models: state.models,
				sessions: state.sessions,
				notifications: state.notifications,
				session,
				liveSession: { session, messages: fresh.messages },
			};
		}

		case "snapshot":
			return reduceSnapshot(state, frame);

		case "transcript.delta":
			return applyDelta(state, frame);

		case "subagent.snapshot":
			return reduceSubagentSnapshot(state, frame);

		case "subagent.delta":
			return reduceSubagentDelta(state, frame);

		case "completion.state": {
			const raw: Record<string, unknown> = frame;
			// No extra truncation here: the bridge already caps the list, and a
			// second, smaller cap made the menu disagree with the TUI about which
			// commands exist.
			const items = Array.isArray(raw.items)
				? raw.items.filter(isRecord).map((item) => ({
						value: asString(item.value),
						label: asString(item.label ?? item.value),
						description: typeof item.description === "string" ? item.description : undefined,
						hint: typeof item.hint === "string" ? item.hint : undefined,
						disabled: item.disabled === true,
					}))
				: [];
			const selectedIndex = asNumber(raw.selectedIndex);
			return {
				...state,
				completion: {
					open: raw.open === true,
					prefix: asString(raw.prefix),
					sourceText: typeof raw.sourceText === "string" ? raw.sourceText : undefined,
					items,
					selectedIndex:
						typeof selectedIndex === "number" && selectedIndex >= 0 && selectedIndex < items.length
							? selectedIndex
							: -1,
					enterAccepts: raw.enterAccepts === true,
				},
			};
		}

		case "draft.sync": {
			const rev = asNumber(frame.rev) ?? 0;
			if (rev <= state.draft.rev) return state;
			return { ...state, draft: normalizeDraft(frame, state.draft) };
		}

		case "surface.frame":
			// 前端已删 TUI 镜面：安全丢弃，不改核心状态。
			return state;
		case "session.switched": {
			if (isRecord(frame.snapshot)) {
				const fresh = createInitialWebState();
				const seeded: WebState = {
					...fresh,
					models: state.models,
					sessions: state.sessions,
					notifications: state.notifications,
				};
				return reduceWebState(seeded, {
					type: "snapshot",
					...frame.snapshot,
				} as ServerFrame);
			}
			const session = normalizeSession(frame.session);
			return liveCommit(state, session ? { session } : {}, {
				subagents: [],
				subagentViews: {},
				openInteractions: [],
				telemetry: createInitialTelemetryState(),
			});
		}

		default:
			return state;
	}
}

export function frameToast(frame: ServerFrame): { level: string; message: string } | null {
	const normalized = normalizeFrame(frame);
	if (normalized.type !== "toast") return null;
	const message = asString(normalized.message);
	return message ? { level: asString(normalized.level, "info"), message } : null;
}

export function frameType(frame: ServerFrame): string {
	const normalized = normalizeFrame(frame);
	return typeof normalized.type === "string" ? normalized.type : "unknown";
}
