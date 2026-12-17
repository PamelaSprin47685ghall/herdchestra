// Async coroutine for one asynchronous subscope lifecycle.
//
// 1. Waits for the parent's fork-point PrefixPointer (captured at the parent's
//    context hook once the todo tool ends, or at agent_end/session_stop fallback).
// 2. Opens an independent omp sub-session (separate JSONL, zero copied parent history).
// 3. Drives the subscope birth prompt and up to 2 break nudges if the worker stops early.
// 4. Delivers the settled relax rules, cleaned transplant messages, and prose
//    summary back via the injected callback and disposes cleanly.

import { roleSpec } from "../domain/roles.mjs";
import { buildWorkerTransplantMessages } from "../domain/transplant.mjs";
import { composeWorkerReport, extractWorkerProseList } from "../domain/worker-report.mjs";

function readWorkerSessionMessages(session) {
	const live = session?.agent?.state?.messages;
	if (Array.isArray(live) && live.some((message) => message?.role === "assistant")) {
		return live;
	}
	try {
		const branch = session?.sessionManager?.getBranch?.();
		if (Array.isArray(branch)) {
			const fromBranch = branch
				.filter((entry) => entry?.type === "message" && entry.message)
				.map((entry) => entry.message);
			if (fromBranch.some((message) => message?.role === "assistant")) {
				return fromBranch;
			}
		}
	} catch {
		// Ignore sessionManager read failures during settlement.
	}
	return Array.isArray(live) ? live : [];
}

function breakNudgeFor(role) {
	return `Use yield({ data, error, key, relax }) to exit ${roleSpec(role).label}. Report the result and any unfinished work.`;
}

function turnFailureOf(session, label = "QA") {
	const state = session?.agent?.state;
	const explicitStop = typeof state?.stopReason === "string"
		? state.stopReason
		: typeof state?.lastStopReason === "string"
			? state.lastStopReason
			: null;
	const messages = Array.isArray(state?.messages) ? state.messages : null;
	const tail = messages && messages.length > 0 ? messages[messages.length - 1] : null;
	const lastAssistant = tail?.role === "assistant" ? tail : null;

	const stopReason =
		explicitStop ??
		(typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : null);
	const errorMessage =
		typeof lastAssistant?.errorMessage === "string" && lastAssistant.errorMessage.trim() !== ""
			? lastAssistant.errorMessage.trim()
			: typeof state?.error === "string" && state.error.trim() !== ""
				? state.error.trim()
				: null;

	if (errorMessage) {
		return stopReason
			? `${label} stopped with reason "${stopReason}": ${errorMessage}`
			: `${label} failed: ${errorMessage}`;
	}
	if (stopReason !== null && stopReason !== "stop" && stopReason !== "end" && stopReason !== "toolUse") {
		return `${label} stopped with reason "${stopReason}"`;
	}
	return null;
}

function abortPromise(signal) {
	if (!signal) return new Promise(() => {});
	if (signal.aborted) return Promise.resolve({ aborted: true, reason: signal.reason });
	return new Promise((resolve) => {
		signal.addEventListener(
			"abort",
			() => resolve({ aborted: true, reason: signal.reason }),
			{ once: true },
		);
	});
}

function sendPrompt(session, text) {
	const options = { synthetic: true, attribution: "agent", userInitiated: false };
	if (typeof session?.prompt === "function") return session.prompt(text, options);
	if (typeof session?.agent?.prompt === "function") return session.agent.prompt(text, options);
	throw new Error("QA sub-session exposes no prompt() method.");
}

export async function spawnQaTicket(
	{
		scopeId,
		role = "qa",
		task,
		birthReceipt,
		parentCapKeys = [],
		prefixReady,
		abortSignal = null,
	},
	ports = {},
) {
	const spec = roleSpec(role);
	const workerRole = spec.role;
	const roleLabel = spec.label;
	let session = null;
	let workerStation = null;
	let deliveredToParent = false;
	let detachAbort = null;

	const settle = (outcome) => {
		if (deliveredToParent) return;
		deliveredToParent = true;
		try {
			ports.deliverReport?.(scopeId, outcome);
		} catch (error) {
			ports.report?.(workerRole, error, { scopeId, phase: "deliver" });
		}
	};

	const collectSettlementArtifacts = (sessionMessages, delivered) => {
		const prose = typeof workerStation?.collectOwnProse === "function"
			? workerStation.collectOwnProse(sessionMessages)
			: extractWorkerProseList(sessionMessages, { birthReceipt, scopeId });
		const rawReport = delivered
			? (workerStation?.deliveredReport?.() ?? ports.deliveredReport?.(session) ?? "")
			: "";
		const report = composeWorkerReport({ prose, report: rawReport });
		const relaxRules =
			typeof workerStation?.relaxRulesSnapshot === "function"
				? workerStation.relaxRulesSnapshot()
				: {};
		const transplantMessages =
			typeof workerStation?.collectTransplantMessages === "function"
				? workerStation.collectTransplantMessages(sessionMessages)
				: buildWorkerTransplantMessages(sessionMessages, {
						birthReceipt,
						scopeId,
						role: workerRole,
						relaxRules,
					});
		const yieldPayload = delivered && typeof workerStation?.yieldPayload === "function"
			? workerStation.yieldPayload()
			: null;
		return { prose, report, relaxRules, transplantMessages, yieldPayload };
	};

	try {
		if (abortSignal?.aborted) {
			return { ok: true, scopeId, aborted: true, failed: true, reason: "aborted before prefix capture" };
		}

		// Wait for the parent's context hook to capture the fork-point disk pointer.
		const prefixOutcome = await Promise.race([
			Promise.resolve(prefixReady).then(
				(pointer) => ({ ok: true, pointer }),
				(error) => ({ ok: false, error }),
			),
			abortPromise(abortSignal),
		]);

		if (prefixOutcome?.aborted || abortSignal?.aborted) {
			return { ok: true, scopeId, aborted: true, failed: true, reason: "aborted while awaiting prefix" };
		}
		if (!prefixOutcome?.ok || !prefixOutcome.pointer) {
			const reason = String(prefixOutcome?.error?.message ?? prefixOutcome?.error ?? "prefix capture unavailable");
			settle({ report: "", relaxRules: {}, transplantMessages: [], failed: true, reason });
			return { ok: false, scopeId, failed: true, reason };
		}

		if (typeof ports.createSubSession !== "function") {
			const reason = "createSubSession port is unavailable";
			settle({ report: "", relaxRules: {}, transplantMessages: [], failed: true, reason });
			return { ok: false, scopeId, failed: true, reason };
		}

		const created = await ports.createSubSession({
			scopeId,
			role: workerRole,
			task,
			birthReceipt,
			parentCapKeys,
			prefixPointer: prefixOutcome.pointer,
			abortSignal,
		});

		if (!created || created.ok !== true || !created.session) {
			const reason = String(
				created?.error?.message ?? created?.detail ?? created?.reason ?? `failed to create ${roleLabel} sub-session`,
			);
			settle({ report: "", relaxRules: {}, transplantMessages: [], failed: true, reason });
			return { ok: false, scopeId, failed: true, reason };
		}

		session = created.session;
		workerStation = created.workerStation ?? null;

		if (abortSignal) {
			const onAbort = () => {
				workerStation?.markAborted?.();
				try {
					ports.abortSubSession?.(session);
				} catch (error) {
					ports.report?.(workerRole, error, { scopeId, phase: "abort" });
				}
			};
			if (abortSignal.aborted) {
				onAbort();
				return { ok: true, scopeId, aborted: true, failed: true, reason: "aborted after sub-session creation" };
			}
			abortSignal.addEventListener("abort", onAbort, { once: true });
			detachAbort = () => abortSignal.removeEventListener?.("abort", onAbort);
		}

		await sendPrompt(session, birthReceipt);

		let failed = false;
		let reason = null;
		const isDelivered = () =>
			workerStation ? workerStation.hasDelivered() : ports.hasDelivered?.(session) === true;

		while (!isDelivered()) {
			if (abortSignal?.aborted || workerStation?.isAborted?.()) {
				return { ok: true, scopeId, aborted: true, failed: true, reason: "aborted during execution" };
			}
			const failureReason = turnFailureOf(session, roleLabel);
			if (failureReason !== null) {
				failed = true;
				reason = failureReason;
				break;
			}
			const canNudge = workerStation
				? workerStation.consumeReturnNudge()
				: false;
			if (!canNudge) {
				failed = true;
				reason = `${roleLabel} stopped without calling yield; no report was published.`;
				break;
			}
			await sendPrompt(session, breakNudgeFor(workerRole));
		}

		if (abortSignal?.aborted || workerStation?.isAborted?.()) {
			return { ok: true, scopeId, aborted: true, failed: true, reason: "aborted before delivery" };
		}

		const sessionMessages = readWorkerSessionMessages(session);
		const { prose, report, relaxRules, transplantMessages, yieldPayload } = collectSettlementArtifacts(
			sessionMessages,
			isDelivered(),
		);
		settle({ report, relaxRules, transplantMessages, yieldPayload, failed, reason });
		return { ok: true, scopeId, failed, reason, report, prose, relaxRules, transplantMessages, yieldPayload };
	} catch (error) {
		if (abortSignal?.aborted || workerStation?.isAborted?.()) {
			return { ok: true, scopeId, aborted: true, failed: true, reason: "aborted" };
		}
		const reason = String(error?.message ?? error);
		ports.report?.(workerRole, error, { scopeId, phase: "run" });
		const sessionMessages = session ? readWorkerSessionMessages(session) : [];
		const { prose, report, relaxRules, transplantMessages } = collectSettlementArtifacts(
			sessionMessages,
			false,
		);
		settle({ report, relaxRules, transplantMessages, failed: true, reason });
		return { ok: false, scopeId, failed: true, reason, report, prose, relaxRules, transplantMessages };
	} finally {
		detachAbort?.();
		if (session) {
			try {
				await ports.disposeSubSession?.(session);
			} catch (error) {
				ports.report?.(workerRole, error, { scopeId, phase: "dispose" });
			}
		}
	}
}
