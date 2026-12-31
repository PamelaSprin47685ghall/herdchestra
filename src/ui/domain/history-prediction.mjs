import { isPredictionDiagnostic } from "../../shared/prediction-diagnostic.mjs";
import { isReply, timestampMs } from "./session-activity.mjs";
import { REPLY_TIMING } from "./reply-timing.mjs";

export const HISTORY_PURPOSE = "herd-history-prediction";

export function safePrediction(text) {
	return typeof text === "string" && text.length <= 500 && text.trim() &&
		!text.includes("NO_PREDICTION") && !/^\s*[!$/]|[\u0000-\u001f\u007f]/u.test(text) ? text : null;
}

function parseOffer(raw) {
	if (typeof raw !== "string" || raw.includes("$$")) return null;
	return safePrediction(raw.trim().replace(/^(?:"([^"]*)"|“([^“”]*)”|`([^`]*)`)$/, "$1$2$3").trim());
}

// Only the final visible, successful assistant turn on the selected branch.
// Settings, names and session_exit metadata do not change the conversation.
export function historyAnchor(branch) {
	for (let i = branch.length - 1; i >= 0; i--) {
		const row = branch[i];
		if (["compaction", "branch_summary", "reset_boundary"].includes(row.type)) return;
		if (row.type === "custom_message" && !row.excludeFromContext &&
			!["advisor", "eval-state-context"].includes(row.customType)) return;
		if (row.message?.role === "custom" && ["advisor", "eval-state-context"].includes(row.message.customType)) continue;
		if (row.type !== "message" || row.message?.excludeFromContext) continue;
		if (row.id && isReply(row.message) && row.message.stopReason === "stop") return row;
		return;
	}
}

function native(row) {
	return row.type === "model_usage" && row.purpose === "composer-prediction";
}

// A side turn may finish after the UI appends timing. OMP attaches usage to
// the original reply and records the timing row as activeLeafId. Never search
// arbitrary siblings or cross a message boundary to restore an older offer.
export function predictionPlan(branch, entries, replyId) {
	const reply = historyAnchor(branch);
	if (!reply || reply.id !== replyId) return;
	const tail = branch.slice(branch.lastIndexOf(reply) + 1);
	let usage = tail.findLast(row => native(row) || (row.type === "model_usage" && row.purpose === HISTORY_PURPOSE));
	if (!usage) {
		const timing = tail.find(row => row.type === "custom" && row.customType === REPLY_TIMING &&
			row.parentId === reply.id && row.data?.role === "assistant" && row.data.outcome === "completed" &&
			row.data.timestamp && row.data.timestamp === timestampMs(reply.message.timestamp));
		if (timing?.id) {
			usage = entries.findLast(row => native(row) && row.parentId === reply.id && row.activeLeafId === timing.id);
		}
	}
	if (usage?.purpose === HISTORY_PURPOSE) {
		// A journal is not scoped to an effort or prompt. Only a valid offer
		// can bypass the per-configuration attempt files.
		const text = usage.completion?.offered === false ? null : generatedOffer(usage.stopReason, usage.completion?.reply);
		return { cached: true, text: text || null };
	}
	if (usage?.stopReason === "stop") {
		const raw = usage.completion?.reply;
		if (usage.completion?.offered === false || typeof raw !== "string") return { text: null };
		return { text: parseOffer(raw) };
	}
	return { generate: true };
}

// History cache protocol: false is retryable, null is a completed turn
// without a suggestion. Leave OMP's native prediction path unchanged.
export function generatedOffer(stopReason, raw) {
	if (stopReason !== "stop" || isPredictionDiagnostic(raw)) return false;
	return parseOffer(raw);
}

export function cachedOffer(value) {
	return isPredictionDiagnostic(value) ? null : safePrediction(value);
}
