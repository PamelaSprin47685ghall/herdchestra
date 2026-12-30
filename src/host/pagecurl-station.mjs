// Pure synchronous Rich Station for the DeskDive translucent page-curl overlay
// and cooperative stop lifecycle (Ticket Station Method).
// ZERO async/await, ZERO I/O, ZERO imports of other stations.

const IDLE_STATE = Object.freeze({
	state: "idle",
	epoch: 0,
	reclaimReason: null,
	overlayOpen: false,
	abortPending: false,
	skippedCount: 0,
});

export function isDeskDiveTool(toolName) {
	return typeof toolName === "string" && toolName.startsWith("mcp__deskdive_");
}

export function createPageCurlStation(deps = {}) {
	const onShow = typeof deps.onShow === "function" ? deps.onShow : null;
	const onHide = typeof deps.onHide === "function" ? deps.onHide : null;
	const onDispose = typeof deps.onDispose === "function" ? deps.onDispose : null;
	const sessions = new WeakMap();

	function ensureEntry(mgr) {
		if (!mgr || typeof mgr !== "object") return null;
		let entry = sessions.get(mgr);
		if (!entry) {
			entry = { ...IDLE_STATE };
			sessions.set(mgr, entry);
		}
		return entry;
	}

	function snapshot(entry) {
		if (!entry) return IDLE_STATE;
		return Object.freeze({
			state: entry.state,
			epoch: entry.epoch,
			reclaimReason: entry.reclaimReason,
			overlayOpen: entry.overlayOpen,
			abortPending: entry.abortPending,
			skippedCount: entry.skippedCount,
		});
	}

	function getState(mgr) {
		if (!mgr || typeof mgr !== "object") return IDLE_STATE;
		return snapshot(sessions.get(mgr) ?? null);
	}

	function checkToolSkip(mgr, _toolName) {
		if (!mgr || typeof mgr !== "object") return { skip: false };
		const entry = sessions.get(mgr);
		if (!entry || entry.state !== "stop_pending") {
			return { skip: false };
		}
		entry.skippedCount += 1;
		const detail = entry.reclaimReason ? " (" + entry.reclaimReason + ")" : "";
		return {
			skip: true,
			reason: "Skipped: user reclaimed control via page-curl" + detail,
			epoch: entry.epoch,
		};
	}

	function onToolCall(mgr, toolName) {
		// Phase 1: Compute
		if (!mgr || typeof mgr !== "object") return { skip: false, activated: false, epoch: 0 };
		let entry = sessions.get(mgr);

		if (entry && entry.state === "stop_pending") {
			entry.skippedCount += 1;
			const detail = entry.reclaimReason ? " (" + entry.reclaimReason + ")" : "";
			return {
				skip: true,
				reason: "Skipped: user reclaimed control via page-curl" + detail,
				epoch: entry.epoch,
			};
		}

		if (!isDeskDiveTool(toolName)) {
			return { skip: false, activated: false, epoch: entry ? entry.epoch : 0 };
		}

		// Phase 2: Commit
		entry = ensureEntry(mgr);
		const shouldActivate = entry.state === "idle";
		if (shouldActivate) {
			entry.state = "active";
			entry.epoch += 1;
			entry.reclaimReason = null;
			entry.overlayOpen = true;
			entry.abortPending = false;
		}
		const nextEpoch = entry.epoch;

		// Phase 3: Tail-position dispatch
		if (shouldActivate && onShow) {
			onShow(mgr, nextEpoch, (reclaimEpoch, reason) => {
				reclaimControl(mgr, { epoch: reclaimEpoch, reason });
			});
		}

		return { skip: false, activated: shouldActivate, epoch: nextEpoch };
	}

	function reclaimControl(mgr, opts = {}) {
		// Phase 1: Compute
		if (!mgr || typeof mgr !== "object") return { kind: "missing" };
		const entry = sessions.get(mgr);
		if (!entry) return { kind: "missing" };
		const expectedEpoch = opts.epoch;
		if (typeof expectedEpoch === "number" && expectedEpoch !== entry.epoch) {
			return { kind: "stale", epoch: entry.epoch };
		}
		if (entry.state !== "active") {
			return { kind: "ignored", state: entry.state, epoch: entry.epoch };
		}

		// Phase 2: Commit
		const reason = typeof opts.reason === "string" && opts.reason ? opts.reason : "click";
		entry.state = "stop_pending";
		entry.epoch += 1;
		entry.reclaimReason = reason;
		entry.overlayOpen = false;
		entry.abortPending = true;
		const nextEpoch = entry.epoch;

		// Phase 3: Tail-position dispatch
		if (onHide) {
			onHide(mgr, nextEpoch);
		}

		return { kind: "reclaimed", reason, epoch: nextEpoch };
	}

	function consumePendingAbort(mgr) {
		if (!mgr || typeof mgr !== "object") return { abort: false };
		const entry = sessions.get(mgr);
		if (!entry || entry.state !== "stop_pending" || !entry.abortPending) {
			return { abort: false };
		}
		const reason = entry.reclaimReason ?? "click";
		entry.state = "idle";
		entry.epoch += 1;
		entry.reclaimReason = null;
		entry.overlayOpen = false;
		entry.abortPending = false;
		return { abort: true, reason, epoch: entry.epoch };
	}

	function onAgentEnd(mgr) {
		if (!mgr || typeof mgr !== "object") return { hid: false, state: "idle", epoch: 0 };
		const entry = sessions.get(mgr);
		if (!entry) return { hid: false, state: "idle", epoch: 0 };

		const wasOpen = entry.overlayOpen;
		const wasNonIdle = entry.state !== "idle";
		if (!wasNonIdle && !wasOpen) {
			return { hid: false, state: entry.state, epoch: entry.epoch };
		}

		entry.state = "idle";
		entry.epoch += 1;
		entry.reclaimReason = null;
		entry.overlayOpen = false;
		entry.abortPending = false;
		const nextEpoch = entry.epoch;

		if (wasOpen && onHide) {
			onHide(mgr, nextEpoch);
		}
		return { hid: wasOpen, state: "idle", epoch: nextEpoch };
	}

	function shutdownSession(mgr) {
		if (!mgr || typeof mgr !== "object") return { disposed: false, epoch: 0 };
		const entry = sessions.get(mgr);
		let nextEpoch = 0;
		if (entry) {
			entry.state = "idle";
			entry.epoch += 1;
			entry.reclaimReason = null;
			entry.overlayOpen = false;
			entry.abortPending = false;
			nextEpoch = entry.epoch;
		}

		if (onDispose) {
			onDispose(mgr, nextEpoch);
		}
		return { disposed: true, epoch: nextEpoch };
	}

	return {
		getState,
		checkToolSkip,
		onToolCall,
		reclaimControl,
		consumePendingAbort,
		onAgentEnd,
		shutdownSession,
	};
}
