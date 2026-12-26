// The TUI fence captures the live InteractiveMode (shell, reactive surface,
// and built-in Composer) and decorates the host UI dialog/status methods.
const CAPTURE = Symbol.for("herd.omp.ui.interactiveModeCapture");
const DIALOG_OPTION_INDEX = {
	select: 2,
	confirm: 2,
	input: 2,
	editor: 2,
	askDialog: 1,
	formDialog: 1,
	declinableFormDialog: 1,
	approve: 1,
};
const ONE_WAY = ["notify", "setStatus", "setWidget", "setTitle", "setWorkingMessage"];

let lastCapture = null;
let lastNotified = null;
const captureListeners = new Set();

export function getLastCapture() {
	return lastCapture;
}

export function subscribeComposerCapture(listener) {
	captureListeners.add(listener);
	return () => captureListeners.delete(listener);
}

function captureSnapshot(instance) {
	if (!instance || typeof instance !== "object") return null;
	const shell = instance.shell ?? null;
	const surface = instance.surface ?? shell?.surface ?? null;
	const composer = instance.composer ?? null;
	return { mode: instance, shell, surface, composer };
}

export function publishCapture(value) {
	lastCapture = value;
	const changed =
		lastNotified?.mode !== value?.mode ||
		lastNotified?.shell !== value?.shell ||
		lastNotified?.surface !== value?.surface ||
		lastNotified?.composer !== value?.composer;
	if (changed) {
		lastNotified = value;
		for (const listener of captureListeners) {
			try {
				listener(value);
			} catch {
				// A listener must not break the host lifecycle.
			}
		}
	}
	try {
		const state = value?.mode?.constructor?.prototype?.[CAPTURE];
		state?.callback?.(value);
	} catch {
		// An onCaptured hook must not break the host lifecycle either.
	}
}

function findDescriptor(proto, key) {
	for (let cursor = proto; cursor && cursor !== Object.prototype; cursor = Object.getPrototypeOf(cursor)) {
		const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
		if (descriptor) return { owner: cursor, descriptor };
	}
	return null;
}

export function installInteractiveModeCapture({ InteractiveModeClass, onCaptured } = {}) {
	if (!InteractiveModeClass?.prototype) return { installed: false };
	const proto = InteractiveModeClass.prototype;
	let state = Object.hasOwn(proto, CAPTURE) ? proto[CAPTURE] : undefined;
	if (!state) {
		state = { callback: undefined };
		Object.defineProperty(proto, CAPTURE, { value: state, configurable: true });
		for (const method of ["initHooksAndCustomTools", "setWorkingMessage"]) {
			const original = proto[method];
			if (typeof original !== "function") continue;
			Object.defineProperty(proto, method, {
				configurable: true,
				writable: true,
				value: function (...args) {
					publishCapture(captureSnapshot(this));
					return original.apply(this, args);
				},
			});
		}
		const expanded = findDescriptor(proto, "toolOutputExpanded");
		if (expanded?.descriptor.configurable && typeof expanded.descriptor.get === "function") {
			const originalGet = expanded.descriptor.get;
			Object.defineProperty(proto, "toolOutputExpanded", {
				...expanded.descriptor,
				get() {
					const result = originalGet.call(this);
					publishCapture(captureSnapshot(this));
					return result;
				},
			});
		}
	}
	state.callback = onCaptured;
	return {
		installed: true,
		uninstall() {
			state.callback = undefined;
		},
	};
}

/**
 * Synchronously capture the live InteractiveMode bound to `ui` via the side-effect-free
 * `getToolsExpanded()` query, which reads `InteractiveMode.prototype.toolOutputExpanded`.
 */
export function probeInteractiveMode(ui) {
	try {
		ui?.getToolsExpanded?.();
	} catch {
		// Probing is opportunistic; pre-captured instances remain available.
	}
	return lastCapture;
}

const DIALOG_WRAPPER = Symbol.for("herd.omp.ui.dialogWrapper");
const ONE_WAY_WRAPPER = Symbol.for("herd.omp.ui.oneWayWrapper");

function combineSignal(...signals) {
	const present = signals.filter(Boolean);
	if (present.length === 0) return undefined;
	if (present.length === 1) return present[0];
	return AbortSignal.any(present);
}

/**
 * Race the TUI dialog against the web one. Only the loser is aborted: the
 * native caller gets an abort signal combined with the original one, while the
 * web request gets its own signal. Cancelling every pending interaction (as a
 * blanket `bridge.cancel()` would) breaks a second dialog that is merely
 * queued behind this one.
 */
function wrapDialog(name, optionIndex, native, bridge) {
	return async function herdDialog(...args) {
		if (!bridge?.hasClient?.()) return native.apply(this, args);
		const options = args[optionIndex];
		if (options?.signal?.aborted) return native.apply(this, args);
		const nativeAbort = new AbortController();
		const webAbort = new AbortController();
		const nativeArgs = args.slice();
		nativeArgs[optionIndex] = {
			...(options ?? {}),
			signal: combineSignal(options?.signal, nativeAbort.signal),
		};
		const nativePromise = Promise.resolve()
			.then(() => native.apply(this, nativeArgs))
			.then(
				(value) => ({ source: "native", ok: true, value }),
				(error) => ({ source: "native", ok: false, error }),
			);
		const webPromise = Promise.resolve()
			.then(() => bridge.request(name, args, { signal: combineSignal(options?.signal, webAbort.signal) }))
			.then(
				(value) => ({ source: "web", ok: true, value }),
				(error) => ({ source: "web", ok: false, error }),
			);
		const first = await Promise.race([nativePromise, webPromise]);
		if (first.ok) {
			if (first.source === "web") nativeAbort.abort();
			else webAbort.abort();
			return first.value;
		}
		const second = await (first.source === "web" ? nativePromise : webPromise);
		if (second.ok) {
			if (second.source === "web") nativeAbort.abort();
			else webAbort.abort();
			return second.value;
		}
		nativeAbort.abort();
		webAbort.abort();
		throw first.error ?? second.error;
	};
}

// OMP 19 gives each extension an Object.create(sessionUI) view with its own
// setWidget. Tools read the session UI directly, so shadowing a method on the
// view misses the tool. Never decorate shared class or built-in prototypes.
function uiMethodOwner(ui, name) {
	if (Object.hasOwn(ui, name)) return ui;
	const host = Object.getPrototypeOf(ui);
	if (!host || host === Object.prototype || Object.hasOwn(host, "constructor")) return null;
	if (!Object.hasOwn(ui, "setWidget") || !Object.hasOwn(host, "setOwnedWidget")) return null;
	return host;
}

function wrapMirror(name, native, bridge) {
	return function herdOneWay(...args) {
		const result = native.apply(this, args);
		try {
			bridge?.mirror?.(name, args);
		} catch {
			// Mirroring is best-effort.
		}
		return result;
	};
}

export function decorateUiContext({ ui, mode, isSubagent, bridge } = {}) {
	if (!ui || mode !== "tui" || isSubagent) return { installed: false };
	const installed = [];
	const restores = [];
	for (const name of [...Object.keys(DIALOG_OPTION_INDEX), ...ONE_WAY]) {
		const owner = uiMethodOwner(ui, name);
		if (!owner) continue;
		const descriptor = Object.getOwnPropertyDescriptor(owner, name);
		if (!descriptor || typeof descriptor.value !== "function") continue;
		if (!descriptor.writable && !descriptor.configurable) continue;
		const dialog = Object.hasOwn(DIALOG_OPTION_INDEX, name);
		const marker = dialog ? DIALOG_WRAPPER : ONE_WAY_WRAPPER;
		const native = descriptor.value[marker] ?? descriptor.value;
		const wrapped = dialog
			? wrapDialog(name, DIALOG_OPTION_INDEX[name], native, bridge)
			: wrapMirror(name, native, bridge);
		Object.defineProperty(wrapped, marker, { value: native });
		Object.defineProperty(owner, name, { ...descriptor, value: wrapped });
		restores.push(() => {
			if (Object.getOwnPropertyDescriptor(owner, name)?.value === wrapped) {
				Object.defineProperty(owner, name, { ...descriptor, value: native });
			}
		});
		installed.push(name);
	}
	return {
		installed,
		ok: installed.some((name) => Object.hasOwn(DIALOG_OPTION_INDEX, name)),
		dispose() {
			for (const restore of restores) restore();
		},
	};
}
