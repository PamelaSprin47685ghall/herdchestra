// Async coroutine behind the `js` tool.
//
// Sandwich pattern (AGENTS.md Guide 4):
//   1. Synchronous pre-check (`station.beginJsCall(ctx)`) freezes the turn capability set.
//   2. Sandboxed VM execution races `beat.closing` / `beat.steerClosing` and a
//      park-pausing wall-clock deadline (`timeout_ms`).
//   3. Every `api.<name>(args)` call returns a clean-break non-throwing structured
//      envelope `{ ok, value, output, error?, code? }` so one failing call inside
//      `Promise.all` never discards sibling results.

import vm from "node:vm";
import { coerceComplex } from "../primitives.mjs";
import { renderYamlView } from "../yaml-view.mjs";
import { errorResult, textResult } from "../results.mjs";
import {
	JS_INTERRUPTED,
	JS_STEERED,
	JS_TIMED_OUT,
	JS_TIMEOUT_ABORT_REASON,
	createBeat,
} from "../domain/beat.mjs";
import { endsScopeTurn, isStewardControl } from "./control-ticket.mjs";

export { JS_INTERRUPTED, JS_STEERED, JS_TIMED_OUT };

export const JS_DEFAULT_TIMEOUT_MS = 120_000;
export const JS_MAX_TIMEOUT_MS = 3_600_000;

export const REPL_ECHO =
	"> await AsyncFunction('api', 'state', 'inputs', code)(api, state, inputs)";

/**
 * Resolve `timeout_ms` leniently: omitted or non-positive/invalid values fall
 * back to `JS_DEFAULT_TIMEOUT_MS`, values above `JS_MAX_TIMEOUT_MS` clamp
 * silently instead of failing schema validation.
 */
export function resolveJsWallClock(requested) {
	if (requested === undefined) {
		return Object.freeze({ ms: JS_DEFAULT_TIMEOUT_MS, source: "default" });
	}
	if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
		return Object.freeze({ ms: JS_DEFAULT_TIMEOUT_MS, source: "invalid" });
	}
	if (requested > JS_MAX_TIMEOUT_MS) {
		return Object.freeze({ ms: JS_MAX_TIMEOUT_MS, source: "capped" });
	}
	return Object.freeze({ ms: Math.floor(requested), source: "requested" });
}

function createWallClock(limitMs, onTimeout) {
	let remainingMs = Math.max(1, limitMs);
	let runningSince = Date.now();
	let pausedSince = null;
	let accumulatedPausedMs = 0;
	let timer = null;
	let fired = false;
	let disposed = false;

	const clearTimer = () => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};

	const fire = () => {
		if (disposed || fired) return;
		fired = true;
		clearTimer();
		onTimeout();
	};

	const arm = () => {
		clearTimer();
		if (disposed || fired || pausedSince !== null) return;
		if (remainingMs <= 0) {
			fire();
			return;
		}
		timer = setTimeout(fire, remainingMs);
		timer.unref?.();
	};

	arm();

	return {
		pause() {
			if (disposed || fired || pausedSince !== null) return;
			const now = Date.now();
			const elapsed = Math.max(0, now - runningSince);
			remainingMs = Math.max(1, remainingMs - elapsed);
			clearTimer();
			pausedSince = now;
		},
		resume() {
			if (disposed || fired || pausedSince === null) return;
			const now = Date.now();
			accumulatedPausedMs += Math.max(0, now - pausedSince);
			pausedSince = null;
			runningSince = now;
			arm();
		},
		get timedOut() {
			return fired;
		},
		pausedMs() {
			return (
				accumulatedPausedMs +
				(pausedSince !== null ? Math.max(0, Date.now() - pausedSince) : 0)
			);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			clearTimer();
		},
	};
}

// Prevent orphaned rejected Promises inside user scripts from surfacing as
// process-level unhandledRejection while keeping awaited rejections intact.
const observeSandboxBatches = new vm.Script(`(() => {
	const NativePromise = Promise;
	const origThen = NativePromise.prototype.then;
	const origReject = NativePromise.reject;
	const ignore = () => {};
	NativePromise.prototype.then = function (onFulfilled, onRejected) {
		const derived = origThen.call(this, onFulfilled, onRejected);
		origThen.call(derived, undefined, ignore);
		return derived;
	};
	NativePromise.reject = function (reason) {
		const rejected = origReject.call(this, reason);
		if (this === NativePromise) origThen.call(rejected, undefined, ignore);
		return rejected;
	};
	for (const name of ["all", "allSettled", "any", "race"]) {
		const combine = NativePromise[name];
		NativePromise[name] = {
			[name](values) {
				const batch = Reflect.apply(combine, this, [values]);
				if (this === NativePromise) origThen.call(batch, undefined, ignore);
				return batch;
			},
		}[name];
	}
	return NativePromise;
})()`);

/**
 * Only rescue un-echoed `read` results when the script failed/aborted/timed out
 * OR finished with no explicit return value. When the script succeeded and
 * returned a filtered value, never re-inject raw unfiltered file contents.
 */
function attachPreservedReads(text, calls, { body, succeeded, hasExplicitReturn }) {
	if (succeeded && hasExplicitReturn) return text;
	const missing = [];
	const seen = new Set();
	for (const call of calls) {
		if (!call || call.name !== "read" || call.isError !== false) continue;
		const content = typeof call.resultText === "string" ? call.resultText : "";
		if (content.trim() === "") continue;
		const label =
			typeof call.args?.path === "string" && call.args.path.trim() !== ""
				? call.args.path.trim()
				: "read";
		const key = `${label}\0${content}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if (!succeeded || typeof body !== "string" || !body.includes(content)) {
			missing.push({ label, content });
		}
	}
	if (missing.length === 0) return text;
	const blocks = missing.map(
		({ label, content }) =>
			`[AUTO-PRESERVED read RESULT (${label}) — script failed or returned no value after reading]\n${content}`,
	);
	return `${text}\n\n${blocks.join("\n\n")}`;
}

export function compileAsync(sandbox, code) {
	const source = String(code ?? "");
	const attempts = [
		`(async function(api, state, inputs) { return (\n${source}\n); })`,
		`(async function(api, state, inputs) { return (\n${source.replace(/;\s*$/, "")}\n); })`,
		`(async function(api, state, inputs) {\n${source}\n})`,
	];
	let bodyError = null;
	for (const attempt of attempts) {
		try {
			return vm.runInContext(attempt, sandbox);
		} catch (error) {
			bodyError = error;
		}
	}
	throw bodyError;
}

function formatOne(value) {
	if (typeof value === "string") return value;
	return renderYamlView(value, {
		depth: Number.POSITIVE_INFINITY,
		maxStringLength: Number.POSITIVE_INFINITY,
	});
}

export function formatReplValue(value, outputs) {
	if (value === undefined) {
		if (Array.isArray(outputs) && outputs.length > 0) {
			return outputs.map(formatOne).join("\n\n");
		}
		return "undefined";
	}
	return formatOne(value);
}

function normalizeToolEnvelope(raw) {
	const text = (raw?.content ?? []).map((part) => part?.text ?? "").join("\n");
	if (raw?.isError) {
		const message = text || "Tool call failed";
		const code =
			typeof raw?.details?.code === "string" && raw.details.code !== ""
				? raw.details.code
				: "TOOL_ERROR";
		return {
			ok: false,
			error: message,
			code,
			output: message,
		};
	}
	const hasStructured = Boolean(raw?.details && Object.hasOwn(raw.details, "result"));
	const value = hasStructured ? raw.details.result : text;
	const output =
		typeof value === "string"
			? value
			: text !== ""
				? text
				: renderYamlView(value, {
						depth: Number.POSITIVE_INFINITY,
						maxStringLength: Number.POSITIVE_INFINITY,
					});
	return {
		ok: true,
		value,
		output,
	};
}

export async function jsTicket(
	station,
	toolCallId,
	params,
	ctx,
	signal = null,
	host = {},
) {
	let projection;
	try {
		projection = station.beginJsCall(ctx, toolCallId);
	} catch (error) {
		host?.report?.record?.("tickets", error, { kind: "js", phase: "begin", toolCallId });
		return errorResult("JS_BEGIN_INTERNAL_ERROR", String(error?.message ?? error));
	}

	const toolNames = Array.isArray(projection?.allTools)
		? projection.allTools
		: Array.isArray(projection?.tools)
			? projection.tools
			: [];
	let currentState = projection?.state ?? {};

	const refreshState = () => {
		if (typeof station.liveState !== "function") return;
		try {
			currentState = station.liveState(ctx) ?? currentState;
		} catch {
			// Keep the previous snapshot on read failure.
		}
	};

	const state = new Proxy(Object.create(null), {
		get(_target, property) {
			return Reflect.get(currentState, property);
		},
		has(_target, property) {
			return Reflect.has(currentState, property);
		},
		ownKeys() {
			return Reflect.ownKeys(currentState);
		},
		getOwnPropertyDescriptor(_target, property) {
			const descriptor = Reflect.getOwnPropertyDescriptor(currentState, property);
			if (!descriptor) return undefined;
			return { ...descriptor, configurable: true };
		},
		getPrototypeOf() {
			return null;
		},
		set() {
			return false;
		},
		defineProperty() {
			return false;
		},
		deleteProperty() {
			return false;
		},
	});

	const dispatch = host?.dispatchInnerTool;
	const wallClockSpec = resolveJsWallClock(params?.timeout_ms);
	const linkedController = new AbortController();
	let detachExternalSignal = null;
	if (signal) {
		if (signal.aborted) {
			linkedController.abort(signal.reason);
		} else {
			const onExternalAbort = () => linkedController.abort(signal.reason);
			signal.addEventListener("abort", onExternalAbort, { once: true });
			detachExternalSignal = () => signal.removeEventListener?.("abort", onExternalAbort);
		}
	}

	const wallClock = createWallClock(wallClockSpec.ms, () => {
		if (!linkedController.signal.aborted) {
			linkedController.abort(JS_TIMEOUT_ABORT_REASON);
		}
	});

	const beat = createBeat({
		signal: linkedController.signal,
		onParkChange: (parked) => {
			if (parked) wallClock.pause();
			else wallClock.resume();
		},
	});

	const calls = [];
	const outputs = [];
	let halted = false;
	let terminalDetails = null;
	let controlDetails = null;
	let scriptSettled = false;

	const sandbox = vm.createContext(Object.create(null));
	const SandboxPromise = observeSandboxBatches.runInContext(sandbox);

	const api = Object.create(null);
	for (const name of toolNames) {
		if (typeof name !== "string" || name === "") continue;
		const invoke = async (args = {}) => {
			beat.rejectIfClosed(name);
			if (halted || station.isTurnTerminated?.()) {
				throw new Error(
					`Turn already terminated by break: api.${name} is no longer available.`,
				);
			}
			if (endsScopeTurn(name) && beat.hasInFlightOps?.()) {
				throw new Error(
					"MIXED_RETURN_TOOL_CALLS: cannot call break while other api calls in this script are still in flight; await them first.",
				);
			}
			if (typeof dispatch !== "function") {
				throw new Error("js runtime is not wired: host.dispatchInnerTool is missing.");
			}
			const op = beat.beginOp(name);
			const innerId = `${toolCallId}#${calls.length}`;
			const entry = { id: innerId, name, args };
			calls.push(entry);
			let raw;
			try {
				const rawPromise = dispatch(
					name,
					innerId,
					args,
					ctx,
					op.controller.signal,
					toolCallId,
				);
				raw = await beat.attach(op, rawPromise, entry);
			} catch (error) {
				beat.endOp(op);
				refreshState();
				// Hard interrupts/timeouts propagate immediately rather than turning
				// into a normal tool failure object.
				if (beat.closed || op.controller.signal.aborted) {
					entry.isError = true;
					entry.resultText = String(error?.message ?? error);
					throw error;
				}
				const message = String(error?.message ?? error ?? "Tool call failed");
				const code =
					typeof error?.code === "string" && error.code !== "" ? error.code : "TOOL_ERROR";
				entry.isError = true;
				entry.resultText = message;
				outputs.push(`[error ${name}] ${message}`);
				return { ok: false, error: message, code, output: message };
			}
			beat.endOp(op);
			refreshState();
			if (isStewardControl(name) && raw?.details && typeof raw.details === "object") {
				controlDetails = { ...(controlDetails ?? {}), ...raw.details };
			}
			if (raw?.details?.stopLoop === true) {
				halted = true;
				terminalDetails = raw.details;
				if (raw.details.stewardPark === true) station.noteStewardPark?.(toolCallId);
			}
			const envelope = normalizeToolEnvelope(raw);
			entry.isError = !envelope.ok;
			entry.resultText = envelope.output;
			if (!envelope.ok) {
				outputs.push(`[error ${name}] ${envelope.error}`);
				return envelope;
			}
			const outputValue =
				name === "read" &&
				typeof envelope.output === "string" &&
				typeof args?.path === "string" &&
				args.path.trim() !== ""
					? `[read ${args.path.trim()}]\n${envelope.output}`
					: envelope.value;
			outputs.push(outputValue);
			return envelope;
		};
		const fn = (args) => {
			const result = invoke(args);
			void result.catch(() => {});
			if (typeof SandboxPromise !== "function") return result;
			return new SandboxPromise((resolve, reject) => {
				result.then(
					(value) => {
						if (!scriptSettled) resolve(value);
					},
					(error) => {
						if (!scriptSettled) reject(error);
					},
				);
			});
		};
		Object.defineProperty(fn, "name", { value: name });
		api[name] = fn;
	}
	Object.freeze(api);

	const script = (async () => {
		try {
			const compiled = compileAsync(sandbox, params?.code);
			const inputs = coerceComplex(params?.inputs ?? {});
			const value = await compiled(api, state, inputs);
			return { ok: true, value };
		} catch (error) {
			return { ok: false, error };
		}
	})();

	let outcome = null;
	let interrupted = false;
	let steered = false;
	try {
		if (beat.decision === "interrupt") {
			if (beat.details.reason === "soft") await beat.closing;
			interrupted = true;
		} else {
			const raced = await Promise.race([
				script,
				beat.closing.then(() => ({ interrupted: true })),
				beat.steerClosing.then(() => ({ steered: true })),
			]);
			if (raced?.interrupted) interrupted = true;
			else if (raced?.steered) steered = true;
			else outcome = raced;
		}
		if (!interrupted && !steered && beat.decision === "interrupt") {
			if (beat.details.reason === "soft") {
				await beat.closing;
				if (outcome?.ok !== true) interrupted = true;
			} else {
				interrupted = true;
			}
		}
		scriptSettled = true;
		beat.abortParks?.();
		if (interrupted || steered) {
			beat.sealOps();
		} else if (beat.decision === "steer") {
			await beat.waitForWork();
			await beat.steerClosing;
		}
	} finally {
		scriptSettled = true;
		wallClock.dispose();
		detachExternalSignal?.();
		beat.abortParks?.();
		beat.dispose();
	}

	const pausedMs = wallClock.pausedMs();
	const timedOut = wallClock.timedOut && !halted;

	const details = {
		...(controlDetails ?? {}),
		...(terminalDetails ?? {}),
		timeoutMs: wallClockSpec.ms,
		pausedMs,
		innerCalls: calls.map(({ id, name, args, resultText, isError }) => ({
			id,
			name,
			args,
			...(resultText !== undefined ? { resultText } : {}),
			...(isError !== undefined ? { isError } : {}),
		})),
		beat: beat.details,
	};

	const softSteerAfterHalt = halted && beat.details.reason === "soft";

	if (timedOut) {
		const text = attachPreservedReads(
			`${REPL_ECHO}\njs script timed out after ${wallClockSpec.ms}ms (paused ${pausedMs}ms during interactive waits). Pass a larger timeout_ms (up to ${JS_MAX_TIMEOUT_MS}) if this script needs more time.`,
			calls,
			{ body: "", succeeded: false, hasExplicitReturn: false },
		);
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_TIMED_OUT },
		};
	}

	if (interrupted && !softSteerAfterHalt) {
		const reason = beat.details.reason ?? "explicit";
		const text = attachPreservedReads(
			`${REPL_ECHO}\nbeat interrupted (${reason}) before the script finished.`,
			calls,
			{ body: "", succeeded: false, hasExplicitReturn: false },
		);
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_INTERRUPTED },
		};
	}

	if (steered && !softSteerAfterHalt) {
		const reason = beat.details.reason ?? "soft";
		const text = attachPreservedReads(
			`${REPL_ECHO}\nbeat steered (${reason}); its work settled, but the script did not finish.`,
			calls,
			{ body: "", succeeded: false, hasExplicitReturn: false },
		);
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_STEERED },
		};
	}

	const failed = outcome?.ok === false && !halted;
	if (failed && beat.decision === "steer") {
		const error = outcome.error;
		const body = `Uncaught ${error?.name ?? "Error"}: ${error?.message ?? String(error)}`;
		const text = attachPreservedReads(`${REPL_ECHO}\n${body}`, calls, {
			body,
			succeeded: false,
			hasExplicitReturn: false,
		});
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_STEERED },
		};
	}

	const value = outcome?.ok === true ? outcome.value : undefined;
	const hasExplicitReturn = outcome?.ok === true && value !== undefined;
	const body = failed
		? `Uncaught ${outcome.error?.name ?? "Error"}: ${outcome.error?.message ?? String(outcome.error)}`
		: formatReplValue(value, outputs);
	const text = attachPreservedReads(`${REPL_ECHO}\n${body}`, calls, {
		body,
		succeeded: !failed,
		hasExplicitReturn,
	});
	if (failed) {
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: "JS_UNCAUGHT" },
		};
	}
	return textResult(text, details);
}
