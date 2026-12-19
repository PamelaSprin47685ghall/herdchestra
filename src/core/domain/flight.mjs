// Pure synchronous state machine for the outer Steward's logical phase and park/wake lock.
//
// All dispatched scopes run asynchronously in independent sub-sessions.
// Outer Steward is either actively dispatching (`"dispatch"`) or parked waiting
// for running subscopes (`"parked"`), and only the first ready arrival claims
// the single wake right.

export function createFlightState() {
	return Object.freeze({ phase: "dispatch", wakePending: false });
}

export function claimWake(state, hasReady, { sync = false } = {}) {
	const current = state ?? createFlightState();
	const eligible = sync === true || current.phase === "parked";
	if (hasReady !== true || !eligible || current.wakePending === true) {
		return { ok: false, state: current };
	}
	return {
		ok: true,
		state: Object.freeze({ phase: current.phase, wakePending: true }),
	};
}

export function resumeDispatch() {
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
	{
		completeGoal = false,
		sync = false,
		goalActive = false,
		hostAwaitingAsyncWork = false,
		readyCount = 0,
		runningCount = 0,
	} = {},
) {
	const current = state ?? createFlightState();
	if (readyCount > 0) {
		return { action: "drain", state: current };
	}
	if (runningCount > 0 || (completeGoal === true && hostAwaitingAsyncWork === true)) {
		return {
			action: "park",
			forwardGoalCompletion: false,
			state: Object.freeze({ phase: "parked", wakePending: false }),
		};
	}
	if (completeGoal === true) {
		return { action: "complete-goal", forwardGoalCompletion: true, state: current };
	}
	if (hostAwaitingAsyncWork === true) {
		return { action: "await-host", state: current };
	}
	if (sync) {
		return {
			action: "nudge",
			reason: "No background work can wake you. Continue in sync or yield to MAIN when this role is finished.",
			state: current,
		};
	}
	if (goalActive === true) {
		return {
			action: "nudge",
			reason: "No subscope can wake you. Keep working or complete the Goal.",
			state: current,
		};
	}
	return { action: "stop", state: current };
}
