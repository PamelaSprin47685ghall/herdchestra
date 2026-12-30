// One capability per activation. A stopped helper cannot publish into its
// successor, even when its stdout still contains an unread status message.
export function createCloudStation() {
	const listeners = new Set();
	let active;
	let closed = false;
	let status = Object.freeze({ state: "off", enabled: false });

	function publish(next) {
		status = Object.freeze(next);
		for (const listener of listeners) listener(status);
	}

	function retire(next) {
		const previous = active;
		active = undefined;
		previous?.abort();
		publish(next);
	}

	function onToggle(enabled, launch) {
		if (closed || Boolean(active) === enabled) return status;
		if (!enabled) {
			retire({ enabled: false, state: "off" });
			return status;
		}
		active = new AbortController();
		const { signal } = active;
		publish({ enabled: true, state: "connecting" });
		if (!signal.aborted) void launch(signal);
		return status;
	}

	function reconcile(signal, update) {
		if (active?.signal !== signal) return;
		if (update.state === "error") retire({ enabled: false, ...update });
		else publish({ enabled: true, ...update });
	}

	return {
		onToggle, reconcile,
		snapshot: () => status,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		close() {
			closed = true;
			retire({ enabled: false, state: "off" });
			listeners.clear();
		},
	};
}
