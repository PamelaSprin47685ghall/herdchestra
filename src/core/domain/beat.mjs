// Concurrent interrupt state machine for one `js` tool call.
// Pure synchronous state and Promise manipulation (zero async/await).

export const TOOL_INTERRUPT_ABORT_REASON = Symbol.for("pi-agent-core.tool-interrupt");
export const JS_TIMEOUT_ABORT_REASON = Symbol.for("herdchestra.js-timeout");

export const BEAT_CLOSED = "BEAT_CLOSED";
export const BEAT_NO_MORE_WAITS = "BEAT_NO_MORE_WAITS";
export const BEAT_STEERED = "BEAT_STEERED";
export const JS_INTERRUPTED = "JS_INTERRUPTED";
export const JS_STEERED = "JS_STEERED";
export const JS_TIMED_OUT = "JS_TIMED_OUT";

const PARK_TOOLS = new Set(["wait", "ask"]);

export function opClassOf(name) {
	return PARK_TOOLS.has(name) ? "park" : "work";
}

export function isSoftAbort(reason) {
	return reason === TOOL_INTERRUPT_ABORT_REASON;
}

export function isTimeoutAbort(reason) {
	return reason === JS_TIMEOUT_ABORT_REASON;
}

export function beatError(code, message) {
	const error = new Error(`${code}: ${message}`);
	error.code = code;
	return error;
}

function describeReason(reason) {
	if (reason === TOOL_INTERRUPT_ABORT_REASON) return "tool-interrupt";
	if (reason === JS_TIMEOUT_ABORT_REASON) return "timeout";
	if (reason && typeof reason === "object") {
		if (typeof reason.message === "string" && reason.message !== "") return reason.message;
		if (typeof reason.name === "string" && reason.name !== "") return reason.name;
	}
	return String(reason ?? "aborted");
}

export function createBeat({ signal = null, onParkChange = null } = {}) {
	const ops = new Map();
	const details = {
		decision: null,
		reason: null,
		abortReason: null,
		inFlight: [],
		lateCalls: 0,
		orphanWork: 0,
	};
	let closed = false;
	let parksAllowed = true;
	let activeParks = 0;
	let seq = 0;
	let resolveClosing = null;
	const closing = new Promise((resolve) => {
		resolveClosing = resolve;
	});
	let resolveSteerClosing = null;
	const steerClosing = new Promise((resolve) => {
		resolveSteerClosing = resolve;
	});
	let detach = null;

	function notifyParkDelta(delta) {
		const previous = activeParks;
		activeParks = Math.max(0, activeParks + delta);
		if (previous === 0 && activeParks > 0) {
			onParkChange?.(true);
		} else if (previous > 0 && activeParks === 0) {
			onParkChange?.(false);
		}
	}

	function finishOp(op) {
		if (!op || op.done) return;
		op.done = true;
		ops.delete(op.id);
		if (op.cls === "park") notifyParkDelta(-1);
	}

	function inFlight() {
		return [...ops.values()]
			.filter((op) => !op.done)
			.map((op) => ({ name: op.name, cls: op.cls }));
	}

	function waitForLiveWork() {
		const live = [...ops.values()].filter((op) => !op.done && op.cls === "work");
		details.orphanWork = live.length;
		if (live.length === 0) {
			details.orphanWork = 0;
			return Promise.resolve();
		}
		return Promise.allSettled(live.map((op) => op.promise).filter(Boolean)).then(waitForLiveWork);
	}

	function decide(reason) {
		if (details.decision !== null) return details.decision;
		const explicit = !isSoftAbort(reason);
		details.reason = isTimeoutAbort(reason) ? "timeout" : explicit ? "explicit" : "soft";
		details.abortReason = describeReason(reason);
		details.inFlight = inFlight();
		const hasWork = details.inFlight.some((op) => op.cls === "work");
		const decision = explicit || !hasWork ? "interrupt" : "steer";
		details.decision = decision;
		if (decision === "interrupt") {
			closed = true;
			parksAllowed = false;
			for (const op of ops.values()) {
				if (!op.done) op.controller.abort(reason);
			}
			if (explicit) resolveClosing({ decision });
			else setTimeout(() => resolveClosing({ decision }), 0);
		} else {
			parksAllowed = false;
			for (const op of ops.values()) {
				if (!op.done && op.cls === "park") op.controller.abort(reason);
			}
			void waitForLiveWork().then(() => {
				setTimeout(() => resolveSteerClosing({ steered: true }), 0);
			});
		}
		return decision;
	}

	if (signal) {
		if (signal.aborted) {
			decide(signal.reason);
		} else {
			const onAbort = () => decide(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			detach = () => signal.removeEventListener?.("abort", onAbort);
		}
	}

	return {
		details,
		closing,
		steerClosing,

		get decision() {
			return details.decision;
		},

		get closed() {
			return closed;
		},

		get activeParks() {
			return activeParks;
		},

		rejectIfClosed(name) {
			if (closed) {
				details.lateCalls += 1;
				throw beatError(BEAT_CLOSED, `api.${name} was called after the beat closed.`);
			}
			if (!parksAllowed) {
				if (opClassOf(name) === "park") {
					throw beatError(BEAT_NO_MORE_WAITS, `api.${name} would park after a steer.`);
				}
				throw beatError(
					BEAT_STEERED,
					`api.${name} was called after a steer; only work already in flight may finish.`,
				);
			}
		},

		beginOp(name) {
			this.rejectIfClosed(name);
			const cls = opClassOf(name);
			const op = {
				id: `${name}#${seq++}`,
				name,
				cls,
				controller: new AbortController(),
				promise: null,
				entry: null,
				done: false,
			};
			ops.set(op.id, op);
			if (cls === "park") notifyParkDelta(1);
			return op;
		},

		attach(op, promise, entry) {
			op.promise = Promise.resolve(promise);
			op.entry = entry;
			return op.promise;
		},

		endOp(op) {
			finishOp(op);
		},

		sealOps(reason = null) {
			for (const op of [...ops.values()]) {
				if (op.entry && op.entry.resultText === undefined) {
					op.entry.isError = true;
					op.entry.resultText =
						reason ??
						`${op.name} interrupted (${details.abortReason ?? "aborted"}) before it returned`;
				}
				finishOp(op);
			}
		},

		abortParks(reason = new Error("BEAT_EXITED")) {
			parksAllowed = false;
			for (const op of [...ops.values()]) {
				if (!op.done && op.cls === "park") {
					finishOp(op);
					op.controller.abort(reason);
				}
			}
		},

		waitForWork: waitForLiveWork,

		hasInFlightOps() {
			return [...ops.values()].some((op) => !op.done);
		},

		dispose() {
			detach?.();
			detach = null;
		},
	};
}
