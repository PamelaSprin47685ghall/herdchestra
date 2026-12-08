// Async coroutine behind the `js` tool.
//
// Sandwich pattern (AGENTS.md Guide 4):
//   1. Synchronous pre-check (`station.beginJsCall(ctx)`) freezes the turn capability set.
//   2. Sandboxed VM execution races `beat.closing` / `beat.steerClosing`.
//   3. Control calls (`todo`, `break`) and host tools share one admission funnel.

import vm from "node:vm";
import { coerceComplex } from "../primitives.mjs";
import { renderYamlView } from "../yaml-view.mjs";
import { errorResult, textResult } from "../results.mjs";
import { JS_INTERRUPTED, JS_STEERED, createBeat } from "../domain/beat.mjs";
import { endsScopeTurn, isStewardControl } from "./control-ticket.mjs";

export const REPL_ECHO =
	"> await AsyncFunction('api', 'state', 'inputs', code)(api, state, inputs)";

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

function attachPreservedReads(text, calls, { body, succeeded }) {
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
			`[AUTO-PRESERVED read RESULT (${label}) — script returned another value or failed after reading]\n${content}`,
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

function unwrapResult(res) {
	const text = (res?.content ?? []).map((part) => part?.text ?? "").join("\n");
	if (res?.isError) {
		const error = new Error(text || "Tool call failed");
		error.code = res?.details?.code;
		throw error;
	}
	if (res?.details && Object.hasOwn(res.details, "result")) return res.details.result;
	return text;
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

	const toolNames = Array.isArray(projection?.tools) ? projection.tools : [];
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
	const beat = createBeat({ signal });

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
				entry.isError = true;
				entry.resultText = String(error?.message ?? error);
				beat.endOp(op);
				refreshState();
				throw error;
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
			let value;
			try {
				value = unwrapResult(raw);
			} catch (error) {
				entry.isError = true;
				entry.resultText = String(error?.message ?? error);
				throw error;
			}
			entry.isError = false;
			entry.resultText =
				typeof value === "string"
					? value
					: renderYamlView(value, {
							depth: Number.POSITIVE_INFINITY,
							maxStringLength: Number.POSITIVE_INFINITY,
						});
			const outputValue =
				name === "read" &&
				typeof value === "string" &&
				typeof args?.path === "string" &&
				args.path.trim() !== ""
					? `[read ${args.path.trim()}]\n${value}`
					: value;
			outputs.push(outputValue);
			return value;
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
		beat.abortParks?.();
		beat.dispose();
	}

	const details = {
		...(controlDetails ?? {}),
		...(terminalDetails ?? {}),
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

	if (interrupted && !softSteerAfterHalt) {
		const reason = beat.details.reason ?? "explicit";
		const text = attachPreservedReads(
			`${REPL_ECHO}\nbeat interrupted (${reason}) before the script finished.`,
			calls,
			{ body: "", succeeded: false },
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
			{ body: "", succeeded: false },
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
		});
		return {
			isError: true,
			content: [{ type: "text", text }],
			details: { ...details, code: JS_STEERED },
		};
	}

	const value = outcome?.ok === true ? outcome.value : undefined;
	const body = failed
		? `Uncaught ${outcome.error?.name ?? "Error"}: ${outcome.error?.message ?? String(outcome.error)}`
		: formatReplValue(value, outputs);
	const text = attachPreservedReads(`${REPL_ECHO}\n${body}`, calls, {
		body,
		succeeded: !failed,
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
