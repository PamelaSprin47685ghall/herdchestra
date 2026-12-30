import type {
	ServerFrame,
	SubagentTranscriptView,
	WebState,
} from "../types";
import { asString } from "../guards";
import { normalizeMessages, normalizeToolMap } from "./normalize";
import { MessageLog } from "../message-log";
import { applyDelta } from "./transcript";

function emptyView(): SubagentTranscriptView {
	return {
		messages: MessageLog.empty(),
		streaming: false,
		toolExecutions: {},
		busy: false,
		streamRev: 0,
		streamDirtyFrom: 0,
		loaded: false,
	};
}

export function reduceSubagentSnapshot(state: WebState, frame: ServerFrame): WebState {
	const id = asString(frame.subagentId);
	if (!id) return state;
	const messages = MessageLog.from(normalizeMessages(frame.messages));
	const tools = normalizeToolMap(frame.toolExecutions) ?? {};
	const busy = frame.busy === true;
	const previous = state.subagentViews[id];
	const view: SubagentTranscriptView = {
		messages,
		streaming: busy,
		toolExecutions: tools,
		busy,
		streamRev: (previous?.streamRev ?? 0) + 1,
		streamDirtyFrom: 0,
		loaded: true,
	};
	return { ...state, subagentViews: { ...state.subagentViews, [id]: view } };
}

export function reduceSubagentDelta(state: WebState, frame: ServerFrame): WebState {
	const id = asString(frame.subagentId);
	if (!id) return state;
	const current = state.subagentViews[id] ?? emptyView();
	// Reuse the main transcript reducer on a scoped state: the same delta
	// semantics apply to the subagent's own message sequence.
	const scoped: WebState = {
		...state,
		messages: current.messages,
		liveSession: { messages: current.messages, session: null },
		streaming: current.streaming,
		toolExecutions: current.toolExecutions,
		streamRev: current.streamRev,
		streamDirtyFrom: current.streamDirtyFrom,
		meta: { ...state.meta, busy: current.busy },
	};
	const next = applyDelta(scoped, { ...frame, type: "transcript.delta" });
	const view: SubagentTranscriptView = {
		messages: next.liveSession.messages,
		streaming: Boolean(next.streaming),
		toolExecutions: next.toolExecutions,
		busy: Boolean(next.meta.busy),
		streamRev: next.streamRev ?? current.streamRev,
		streamDirtyFrom: next.streamDirtyFrom ?? 0,
		loaded: true,
	};
	return { ...state, subagentViews: { ...state.subagentViews, [id]: view } };
}
