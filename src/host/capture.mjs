// Minimal host capture for omp: binds live AgentSession instances to their
// SessionManager and intercepts explicit USER_ABORT at AgentSession.prototype.abort.

import { getProcessRegistry } from "./process-registry.mjs";

const RUNNER_GETTER_PATCH = Symbol.for("herdchestra.runner-getter-patch.v1");
const ABORT_PATCH = Symbol.for("herdchestra.abort-patch.v1");

const USER_INTERRUPT_REASONS = new Set([
	"Interrupted by user",
	"Stopped by parent agent",
]);

function freshCaptureState() {
	return {
		installed: false,
		error: null,
		sessions: new WeakMap(),
		managerSessions: new WeakMap(),
		sessionRefs: new WeakMap(),
		suppressedAborts: new WeakMap(),
		abortListeners: new Set(),
		seams: { runnerGetter: false, abort: false },
	};
}

function state() {
	return getProcessRegistry().captureState(freshCaptureState);
}

function isObject(value) {
	return value !== null && (typeof value === "object" || typeof value === "function");
}

function safeRead(target, key) {
	if (!isObject(target)) return undefined;
	try {
		return target[key];
	} catch {
		return undefined;
	}
}

function readAgentId(target) {
	try {
		const getId = safeRead(target, "getAgentId");
		const id = typeof getId === "function" ? getId.call(target) : null;
		if (typeof id === "string" && id !== "") return id;
	} catch {
		// Fall through to object property.
	}
	const id = safeRead(safeRead(target, "agent"), "id") ?? safeRead(target, "agentId");
	return typeof id === "string" && id !== "" ? id : null;
}

export function sessionMatchesContext(session, context) {
	if (!isObject(session)) return false;
	const expected = readAgentId(context);
	const actual = readAgentId(session);
	return expected === null || actual === null || actual === expected;
}

export function rememberSession(session) {
	if (!isObject(session)) return;
	const captured = state();
	captured.sessions.set(session, session);
	const manager = safeRead(session, "sessionManager");
	let ref = captured.sessionRefs.get(session);
	if (!ref || ref.manager !== manager) {
		ref = { session: new WeakRef(session), manager };
		captured.sessionRefs.set(session, ref);
	}
	if (isObject(manager)) {
		let bucket = captured.managerSessions.get(manager);
		if (!bucket) {
			bucket = new Set();
			captured.managerSessions.set(manager, bucket);
		}
		bucket.add(ref);
	}
}

function sessionByManager(manager, expectedAgentId) {
	if (!isObject(manager)) return null;
	const captured = state();
	const refs = captured.managerSessions.get(manager);
	if (!refs) return null;
	const live = [];
	const matched = [];
	for (const ref of refs) {
		const session = ref.session.deref();
		if (
			!session ||
			safeRead(session, "sessionManager") !== ref.manager ||
			captured.sessionRefs.get(session) !== ref
		) {
			refs.delete(ref);
			continue;
		}
		live.push(session);
		if (expectedAgentId !== null && readAgentId(session) === expectedAgentId) {
			matched.push(session);
		}
	}
	if (matched.length === 1) return matched[0];
	if (matched.length > 1 || live.length !== 1) return null;
	const sole = live[0];
	return expectedAgentId === null || readAgentId(sole) === null ? sole : null;
}

export function sessionFor(context) {
	if (!isObject(context)) return null;
	const direct = state().sessions.get(context);
	if (direct === context) return direct;
	const explicit = safeRead(context, "session");
	if (sessionMatchesContext(explicit, context)) return explicit;
	const manager = safeRead(context, "sessionManager") ?? context;
	return sessionByManager(manager, readAgentId(context));
}

export function isUserAbortOptions(options) {
	if (!options || typeof options !== "object") return false;
	if (options.deliverQueuedMessages === true) return false;
	return USER_INTERRUPT_REASONS.has(options.reason);
}

export function runWithoutUserAbortCapture(session, fn) {
	if (!isObject(session) || typeof fn !== "function") {
		return typeof fn === "function" ? fn() : undefined;
	}
	const captured = state();
	if (!(captured.suppressedAborts instanceof WeakMap)) {
		captured.suppressedAborts = new WeakMap();
	}
	const depth = captured.suppressedAborts.get(session) ?? 0;
	captured.suppressedAborts.set(session, depth + 1);
	try {
		return fn();
	} finally {
		const next = (captured.suppressedAborts.get(session) ?? 1) - 1;
		if (next > 0) captured.suppressedAborts.set(session, next);
		else captured.suppressedAborts.delete(session);
	}
}

function isAbortCaptureSuppressed(session) {
	const map = state().suppressedAborts;
	return map instanceof WeakMap && (map.get(session) ?? 0) > 0;
}

export function registerUserAbortListener(listener) {
	if (typeof listener !== "function") return () => {};
	const listeners = state().abortListeners;
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function notifyUserAbort(session, evidence) {
	for (const listener of [...state().abortListeners]) {
		try {
			listener(session, evidence);
		} catch {
			// Never block the host's own abort unwind.
		}
	}
}

export function captureDiagnosis() {
	const captured = state();
	const missing = [];
	if (!captured.seams.runnerGetter) missing.push("extensionRunner");
	return {
		ok: missing.length === 0 && captured.error === null,
		missing,
		error: captured.error,
	};
}

export function installRunnerCapture(AgentSession) {
	const captured = state();
	if (typeof AgentSession !== "function" || !AgentSession.prototype) {
		captured.error = "AgentSession is unavailable from the host package";
		return captureDiagnosis();
	}
	const prototype = AgentSession.prototype;

	if (!Object.hasOwn(prototype, ABORT_PATCH) && typeof prototype.abort === "function") {
		const originalAbort = prototype.abort;
		Object.defineProperty(prototype, ABORT_PATCH, { value: true });
		Object.defineProperty(prototype, "abort", {
			value: function abort(options, ...rest) {
				rememberSession(this);
				if (!isAbortCaptureSuppressed(this) && isUserAbortOptions(options)) {
					notifyUserAbort(this, {
						kind: "USER_ABORT",
						source: "session-abort",
						reason: options.reason,
					});
				}
				return Reflect.apply(originalAbort, this, [options, ...rest]);
			},
			writable: true,
			configurable: true,
		});
		captured.seams.abort = true;
	} else if (Object.hasOwn(prototype, ABORT_PATCH)) {
		captured.seams.abort = true;
	}

	if (!Object.hasOwn(prototype, RUNNER_GETTER_PATCH)) {
		const descriptor = Object.getOwnPropertyDescriptor(prototype, "extensionRunner");
		if (descriptor && typeof descriptor.get === "function") {
			Object.defineProperty(prototype, RUNNER_GETTER_PATCH, { value: true });
			Object.defineProperty(prototype, "extensionRunner", {
				...descriptor,
				get() {
					const runner = Reflect.apply(descriptor.get, this, []);
					rememberSession(this);
					return runner;
				},
			});
			captured.seams.runnerGetter = true;
			captured.error = null;
		} else {
			captured.error = "AgentSession.prototype.extensionRunner getter is unavailable";
		}
	} else {
		captured.seams.runnerGetter = true;
		captured.error = null;
	}

	captured.installed = true;
	return captureDiagnosis();
}
