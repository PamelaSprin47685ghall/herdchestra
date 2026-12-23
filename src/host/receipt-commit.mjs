// Commit console capability receipts before the host sends an LLM request.
//
// Because each asynchronous QA sub-session owns an independent SessionManager
// and prepends the parent's lazy prefix only inside `pi.on("context")`, both
// parent and child sessions commit receipts purely against their own journals.
// For StewardStation, any pending fork-point disk pointer is captured BEFORE
// committing the parent's new receipt so QA receives the exact clean fork slice.

import { isDeepStrictEqual } from "node:util";
import { messagesOf } from "./adapter.mjs";
import { rememberSession, sessionMatchesContext } from "./capture.mjs";
import { record } from "./diagnostics.mjs";

const RECEIPT_COMMIT_SLOT = Symbol.for("herdchestra.receipt-commit.v1");

const INPUT_ROLES = new Set(["user", "developer", "custom", "fileMention", "hookMessage"]);

const SCOPE_HINT = "herdchestra.work-scope-hint";
const SCOPE_HINT_TEXT = "When no work scope is active, consider entering one before starting work.";

// Append only on entry to the outside state. A previous note is historical:
// never move it, nor repeat it inside an active sync or worker scope.
function workScopeHint(registration, station, prefix) {
	const mode = station?.stewardMode?.();
	const outside = mode === "native" || mode === "dispatch";
	const wasInside = registration.wasInside === true;
	registration.wasInside = mode === "sync" || mode === "worker";
	if (!outside || (!wasInside && prefix.some(x => x.role === "custom" && x.customType === SCOPE_HINT))) {
		return null;
	}
	return {
		role: "custom", customType: SCOPE_HINT, content: SCOPE_HINT_TEXT,
		display: false, attribution: "agent", timestamp: Date.now(),
	};
}

function sameMessage(left, right) {
	if (left === right) return true;
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}

function normalizedTimestamp(value) {
	if (Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

function toolCallIds(message) {
	const ids = new Set();
	if (!Array.isArray(message?.content)) return ids;
	for (const block of message.content) {
		if (block?.type === "toolCall" && typeof block.id === "string") ids.add(block.id);
	}
	return ids;
}

function committedToolCallIds(prefix) {
	for (let index = prefix.length - 1; index >= 0; index -= 1) {
		if (prefix[index]?.role === "assistant") return toolCallIds(prefix[index]);
	}
	return new Set();
}

function journalOmits(message) {
	if (message?.excludeFromContext === true) return true;
	const custom = message?.role === "custom" || message?.role === "hookMessage";
	return (
		custom &&
		(message.customType === "vibe-mode-context" ||
			message.customType === "plan-mode-context" ||
			message.customType === "prewalk-plan")
	);
}

function samePersistedMessage(live, committed) {
	if (live === committed) return true;
	if (!live || !committed || live.role !== committed.role) return false;
	if (isDeepStrictEqual(live, committed)) return true;
	if (live.role === "compactionSummary" || live.role === "branchSummary") {
		return (
			normalizedTimestamp(live.timestamp) === normalizedTimestamp(committed.timestamp) &&
			live.summary === committed.summary
		);
	}
	if (live.role === "assistant") {
		return (
			Number.isFinite(committed.timestamp) &&
			live.timestamp === committed.timestamp &&
			live.provider === committed.provider &&
			live.model === committed.model &&
			(live.responseId ?? "") === (committed.responseId ?? "") &&
			live.stopReason === committed.stopReason &&
			isDeepStrictEqual(live.content, committed.content)
		);
	}
	if (live.role === "toolResult") {
		return (
			live.timestamp === committed.timestamp &&
			live.toolCallId === committed.toolCallId &&
			live.toolName === committed.toolName &&
			isDeepStrictEqual(live.content, committed.content)
		);
	}
	if (INPUT_ROLES.has(live.role)) {
		if ((live.role === "custom" || live.role === "hookMessage") && live.customType !== committed.customType) {
			return false;
		}
		if (normalizedTimestamp(live.timestamp) !== normalizedTimestamp(committed.timestamp)) return false;
		return isDeepStrictEqual(live.content, committed.content) || sameMessage(live.content, committed.content);
	}
	return false;
}

function locateCommittedTail(messages, tail) {
	let end = messages.lastIndexOf(tail);
	if (end >= 0) return end;
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (samePersistedMessage(messages[index], tail)) return index;
	}
	return -1;
}

/**
 * Partition the live loop context into the already-persisted prefix and
 * trailing uncommitted turn inputs (which the host persists after prepare).
 */
export function splitCommittedAndPending(messages, committed) {
	const live = Array.isArray(messages) ? messages : [];
	const persisted = Array.isArray(committed) ? committed : [];

	let end = -1;
	if (persisted.length > 0) {
		end = locateCommittedTail(live, persisted.at(-1));
		if (end < 0) {
			let anchor = persisted.length - 1;
			while (anchor >= 0 && journalOmits(persisted[anchor])) anchor -= 1;
			if (anchor >= 0) end = locateCommittedTail(live, persisted[anchor]);
		}
	}

	const prefix = live.slice(0, end + 1);
	const tail = live.slice(end + 1);

	const pending = [];
	let activeFrame = null;
	let sawInput = false;
	let frameInFlight = false;
	let priorToolIds = null;

	for (const message of tail) {
		const role = message?.role;
		if (role === "assistant") {
			activeFrame = toolCallIds(message);
			if (message.stopReason !== "aborted" && message.stopReason !== "error") {
				frameInFlight = true;
			}
			continue;
		}
		if (role === "toolResult") {
			const id = message?.toolCallId;
			if (activeFrame !== null && typeof id === "string" && activeFrame.has(id)) {
				continue;
			}
			if (!sawInput) {
				priorToolIds ??= committedToolCallIds(prefix);
				if (typeof id === "string" && priorToolIds.has(id)) {
					frameInFlight = true;
					continue;
				}
			}
			frameInFlight = true;
			continue;
		}
		if (INPUT_ROLES.has(role)) {
			sawInput = true;
			activeFrame = null;
			pending.push(message);
			continue;
		}
		frameInFlight = true;
	}

	return { prefix, pending, frameInFlight };
}

function appendReceiptToSession(session, receipt) {
	const manager = session?.sessionManager;
	const live = messagesOf(session);
	if (live && live.some((item) => sameMessage(item, receipt))) {
		return true;
	}
	if (typeof manager?.appendMessage !== "function") return false;
	manager.appendMessage(receipt);
	if (live && Object.isExtensible(live)) {
		live.push(receipt);
	}
	return true;
}

async function runPreparation(registration, signal, context) {
	if (signal?.aborted || !registration.active) return;
	if (!Array.isArray(context?.messages)) return;

	const { session, station: initialStation, ctx, capturePointer, prepareChild } = registration.binding;
	let station = initialStation;
	if (!station && typeof prepareChild === "function") {
		station = (await prepareChild(signal)) ?? registration.binding.station ?? null;
	}
	const committed = messagesOf(session) ?? [];
	const split = splitCommittedAndPending(context.messages, committed);

	if (split.frameInFlight) {
		record("context", "Deferred receipt commit for in-flight tool frame.");
		return;
	}

	// Capture fork-point disk pointers for pending async QA scopes BEFORE
	// committing the parent's new mode receipt, so QA inherits the exact clean
	// parent prefix without any parent-only DEVOPS/STEWARD receipt tail.
	if (
		typeof station?.hasPendingPrefixCaptures === "function" &&
		station.hasPendingPrefixCaptures() &&
		typeof capturePointer === "function"
	) {
		station.capturePendingPrefixes(
			() =>
				capturePointer(
					ctx,
					split.prefix,
					station.parkedGoalIds,
				),
			ctx,
		);
	}

	const previous = split.prefix.at(-1) ?? null;
	const receipt = station?.prepareReceipt?.(ctx, previous, split.prefix) ?? null;
	let nextMessages = context.messages;

	const additions = [receipt, workScopeHint(registration, station, split.prefix)]
		.filter(note => note && note !== previous && !sameMessage(previous, note));
	for (const note of additions) {
		try {
			if (!appendReceiptToSession(session, note)) {
				record("context", "Ephemeral receipt used because sessionManager cannot append.");
			}
		} catch (error) {
			record("context", error, { phase: "receipt-commit", ephemeral: true });
		}
	}
	if (additions.length) nextMessages = [...split.prefix, ...additions, ...split.pending];

	// For asynchronous QA sub-sessions (WorkerStation), prepend the lazily
	// materialized parent prefix here BEFORE omp's emitContext runs so omp treats
	// the inherited prefix as genuine persistent history rather than marking it
	// per-call (preserving DateCwdReminder placement and KV cache breakpoints),
	// while keeping the child JSONL on disk completely free of parent history.
	if (typeof station?.composeContext === "function") {
		nextMessages = station.composeContext(nextMessages);
	}

	if (nextMessages !== context.messages) {
		context.messages = nextMessages;
	}
}

/**
 * Install one removable before-model-call hook per agent.
 * Re-calling on the same agent updates the station/context binding cleanly.
 */
export function installReceiptCommit(session, { station = null, ctx, capturePointer = null, prepareChild = null } = {}) {
	const agent = session?.agent;
	if (typeof agent?.addBeforeModelCallHook !== "function") {
		return () => {};
	}
	if (typeof station?.prepareReceipt !== "function" && typeof prepareChild !== "function") {
		return () => {};
	}
	if (!sessionMatchesContext(session, ctx)) {
		return () => {};
	}

	rememberSession(session);
	const binding = { session, station, ctx, capturePointer, prepareChild };
	const installed = agent[RECEIPT_COMMIT_SLOT];
	if (installed?.active) {
		installed.binding = binding;
		return installed.remove;
	}

	const registration = { active: true, binding, remove: null };
	let detach = null;

	registration.remove = () => {
		if (!registration.active) return;
		registration.active = false;
		try {
			detach?.();
		} finally {
			if (agent[RECEIPT_COMMIT_SLOT] === registration) {
				delete agent[RECEIPT_COMMIT_SLOT];
			}
		}
	};

	Object.defineProperty(agent, RECEIPT_COMMIT_SLOT, { value: registration, configurable: true });
	detach = agent.addBeforeModelCallHook((signal, context) => {
		if (!registration.active) return undefined;
		const settle = registration.binding.session?.settleInFlightMessagePersistence;
		return Promise.resolve(typeof settle === "function" ? settle.call(registration.binding.session) : undefined)
			.then(() => runPreparation(registration, signal, context))
			.catch((error) => {
				record("context", error, { phase: "prepare" });
			});
	});

	return registration.remove;
}
