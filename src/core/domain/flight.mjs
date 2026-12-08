// Pure synchronous state machine for the outer Steward's logical phase and park/wake lock.
//
// Sync scopes (investigate / develop) live purely as logical phases in the same main
// session. Only an idle outer Steward with running async work may park, and only the
// first ready arrival claims the single wake right.

export function createFlightState() {
	return Object.freeze({ phase: "dispatch", wakePending: false });
}

export function isSyncPhase(phase) {
	return phase === "investigate" || phase === "develop";
}

export function enterSyncScope(state, role) {
	const current = state ?? createFlightState();
	if (current.phase !== "dispatch") {
		return { ok: false, state: current };
	}
	if (role !== "steward" && role !== "devops") {
		return { ok: false, state: current };
	}
	const nextPhase = role === "devops" ? "develop" : "investigate";
	return {
		ok: true,
		state: Object.freeze({ phase: nextPhase, wakePending: false }),
	};
}

export function exitSyncScope(state) {
	const current = state ?? createFlightState();
	if (!isSyncPhase(current.phase)) {
		return { ok: false, state: current };
	}
	return {
		ok: true,
		state: Object.freeze({ phase: "dispatch", wakePending: false }),
	};
}

export function claimWake(state, hasReady) {
	const current = state ?? createFlightState();
	if (hasReady !== true || current.phase !== "parked" || current.wakePending === true) {
		return { ok: false, state: current };
	}
	return {
		ok: true,
		state: Object.freeze({ phase: current.phase, wakePending: true }),
	};
}

export function resumeDispatch(state) {
	const current = state ?? createFlightState();
	if (isSyncPhase(current.phase)) {
		return { ok: false, state: current };
	}
	return {
		ok: true,
		state: Object.freeze({ phase: "dispatch", wakePending: false }),
	};
}

export function resetFlight() {
	return createFlightState();
}

export function decideStop(
	state,
	{ completeGoal = false, goalActive = false, readyCount = 0, runningCount = 0 } = {},
) {
	const current = state ?? createFlightState();
	if (isSyncPhase(current.phase)) {
		return { action: "nudge", reason: "Use break to exit this scope.", state: current };
	}
	if (readyCount > 0) {
		return { action: "drain", state: current };
	}
	if (runningCount > 0) {
		return {
			action: "park",
			forwardGoalCompletion: false,
			state: Object.freeze({ phase: "parked", wakePending: false }),
		};
	}
	if (completeGoal === true) {
		return { action: "complete-goal", forwardGoalCompletion: true, state: current };
	}
	if (goalActive === true) {
		return {
			action: "nudge",
			reason: "No async job can wake you. Keep working or complete the Goal.",
			state: current,
		};
	}
	return { action: "stop", state: current };
}
