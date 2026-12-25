// Each probe travels on an existing authenticated workbench WebSocket.
// Only the manager measures time. The browser echoes a sequence number.
export function createNetworkProbes(history, send, report, {
	clock = () => performance.now(), schedule = setTimeout, cancel = clearTimeout,
} = {}) {
	const connections = new Map();
	function record(route, event) {
		try { history.record(route, event); }
		catch (error) { report("network-history", error); }
	}
	function pause(state) {
		state.visible = false;
		state.pending = null;
		state.previous = null;
		cancel(state.timeout);
		cancel(state.timer);
	}
	function expire(state) {
		state.pending = null;
		state.previous = null;
		record(state.route, { timeout: true });
	}
	function probe(ws, state) {
		if (!state.visible) return;
		const seq = ++state.seq;
		state.pending = { seq, start: clock() };
		state.next = clock() + 30_000;
		state.timeout = schedule(() => {
			if (state.pending?.seq === seq) expire(state);
		}, 8_000);
		state.timer = schedule(() => probe(ws, state), 30_000);
		send(ws, { type: "network.probe", seq });
	}
	return {
		open(ws) {
			const route = history?.route(ws.data.sessionHost);
			if (!route) return;
			connections.set(ws, { route, visible: false, seq: 0, next: 0, pending: null, previous: null });
			send(ws, { type: "network.ready" });
		},
		handle(ws, frame) {
			if (frame.type !== "network.visibility" && frame.type !== "network.pong") return false;
			const state = connections.get(ws);
			if (!state) return true;
			if (frame.type === "network.visibility") {
				if (frame.visible === false) pause(state);
				if (frame.visible === true && !state.visible) {
					state.visible = true;
					const wait = state.next - clock();
					if (wait > 0) state.timer = schedule(() => probe(ws, state), wait);
					else probe(ws, state);
				}
			} else if (state.pending && frame.seq === state.pending.seq) {
				cancel(state.timeout);
				const elapsed = clock() - state.pending.start;
				if (elapsed >= 8_000) expire(state);
				else {
					const latency = Math.max(0, Math.round(elapsed));
					const delta = state.previous === null ? null : Math.abs(latency - state.previous);
					record(state.route, { latency, delta });
					state.previous = latency;
					state.pending = null;
				}
			}
			return true;
		},
		close(ws, code) {
			const state = connections.get(ws);
			if (!state) return;
			if (state.visible && ![1000, 1001, 1008, 4401].includes(code)) record(state.route, { drop: true });
			pause(state);
			connections.delete(ws);
		},
		dispose() {
			for (const state of connections.values()) pause(state);
			connections.clear();
		},
	};
}
