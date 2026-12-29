import { isRealUser } from "../../shared/transcript-groups.mjs";
import { timestampMs } from "./session-activity.mjs";

export const REPLY_TIMING = "herd.ui.reply-timing.v1";

function anchor(message) {
	return message?.role === "assistant" || isRealUser(message);
}

// The host may assign different ids to live and persisted messages. Match only
// the nearest reply (or unanswered prompt), never search back into another turn.
export function indexTiming(entry, entries, positions, timings) {
	if (entry?.type !== "custom" || entry.customType !== REPLY_TIMING) return;
	const data = entry.data;
	const startedAt = timestampMs(data?.startedAt);
	const endedAt = timestampMs(data?.endedAt);
	if (!startedAt || !endedAt || endedAt < startedAt ||
		!["completed", "aborted", "failed"].includes(data.outcome)) return;
	for (let i = positions.length - 1; i >= 0; i--) {
		const at = positions[i];
		const message = entries[at]?.message;
		if (!anchor(message)) continue;
		if (data.role === message.role && data.timestamp && data.timestamp === timestampMs(message.timestamp)) {
			timings.set(at, { startedAt, endedAt, outcome: data.outcome });
		}
		break;
	}
}

// One clock per bridge. Tool calls and steering can create several assistant
// messages and display pages inside a single host run.
export function createReplyClock(now = Date.now) {
	let startedAt;
	let retryStart;
	let aborted = false;
	let hasMessage = false;
	return {
		reset() {
			startedAt = retryStart = undefined;
			aborted = hasMessage = false;
		},
		retry() {
			startedAt ??= retryStart;
		},
		elapsed() {
			return startedAt == null ? null : Math.max(0, now() - startedAt);
		},
		observe(event, messages) {
			if (event.type === "agent_start") {
				startedAt ??= now();
				retryStart = undefined;
			}
			if (startedAt == null) return;
			if (event.type === "message_end" && anchor(event.message)) {
				hasMessage = true;
				aborted = event.message.stopReason === "aborted";
			}
			if (event.type !== "agent_end" || event.willContinue || event.awaitingAsyncWork) return;
			const start = startedAt;
			const tail = event.messages?.at(-1);
			const stop = aborted || tail?.stopReason === "aborted" || event.aborted === true;
			const at = hasMessage || anchor(tail) ? messages.findLastIndex(anchor) : -1;
			startedAt = undefined;
			aborted = hasMessage = false;
			if (at < 0) return;
			const target = messages[at];
			const outcome = stop ? "aborted" : target.replyFailure ? "failed" : "completed";
			const timing = { startedAt: start, endedAt: Math.max(start, now()), outcome };
			// Some hosts announce auto_retry_start just after the failed settlement.
			retryStart = outcome === "failed" ? start : undefined;
			messages[at] = { ...target, replyTiming: timing };
			const timestamp = timestampMs(target.timestamp);
			if (timestamp) return { ...timing, role: target.role, timestamp };
		},
	};
}
