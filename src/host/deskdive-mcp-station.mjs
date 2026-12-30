// Pure sync Rich Station for DeskDive MCP auto-mount lifecycle.

export const DESKDIVE_MCP_SERVER_NAME = "deskdive";

const IDLE = Object.freeze({ state: "idle", epoch: 0, binaryPath: null, reason: null, skipped: false });
const UNAVAILABLE = new Set(["unavailable", "no-binary", "no-o2ctl"]);

export function createDeskDiveMcpStation(deps = {}) {
	const onMount = typeof deps.onMount === "function" ? deps.onMount : null;
	const onDispose = typeof deps.onDispose === "function" ? deps.onDispose : null;
	const sessions = new WeakMap();

	const snap = (e) => e ? Object.freeze({ state: e.state, epoch: e.epoch, binaryPath: e.binaryPath, reason: e.reason, skipped: e.skipped }) : IDLE;
	const ensure = (mgr) => {
		let e = sessions.get(mgr);
		if (!e) { e = { ...IDLE }; sessions.set(mgr, e); }
		return e;
	};

	function getState(mgr) {
		return !mgr || typeof mgr !== "object" ? IDLE : snap(sessions.get(mgr));
	}

	function ensureMounted(mgr, opts = {}) {
		if (!mgr || typeof mgr !== "object") return { started: false, state: "idle", epoch: 0 };
		const cur = sessions.get(mgr);
		if (cur && (cur.state === "mounting" || cur.state === "mounted")) {
			return { started: false, state: cur.state, epoch: cur.epoch };
		}
		if (opts?.enabled === false) {
			return { started: false, state: cur ? cur.state : "idle", epoch: cur ? cur.epoch : 0, disabled: true };
		}
		const entry = ensure(mgr);
		entry.state = "mounting";
		entry.epoch += 1;
		entry.reason = null;
		entry.skipped = false;
		const nextEpoch = entry.epoch;
		const spec = {
			serverName: DESKDIVE_MCP_SERVER_NAME,
			binaryPath: typeof opts?.binaryPath === "string" && opts.binaryPath ? opts.binaryPath : null,
		};
		if (onMount) onMount(mgr, nextEpoch, spec);
		return { started: true, state: "mounting", epoch: nextEpoch };
	}

	function reconcileMount(mgr, epoch, result) {
		if (!mgr || typeof mgr !== "object") return { kind: "missing" };
		const entry = sessions.get(mgr);
		if (!entry) return { kind: "missing" };
		if (typeof epoch === "number" && epoch !== entry.epoch) return { kind: "stale", epoch: entry.epoch };
		if (result?.ok) {
			const alreadyMounted = Boolean(result.alreadyMounted);
			entry.state = "mounted";
			if (typeof result.binaryPath === "string" && result.binaryPath) entry.binaryPath = result.binaryPath;
			entry.skipped = alreadyMounted;
			entry.reason = null;
			return { kind: "mounted", alreadyMounted, epoch: entry.epoch };
		}
		const reason = typeof result?.reason === "string" && result.reason ? result.reason : "mount-failed";
		if (UNAVAILABLE.has(reason)) {
			entry.state = "unavailable";
			entry.reason = reason;
			entry.skipped = false;
			return { kind: "unavailable", reason, epoch: entry.epoch };
		}
		entry.state = "failed";
		entry.reason = reason;
		entry.skipped = false;
		return { kind: "failed", reason, epoch: entry.epoch };
	}

	function shutdownSession(mgr) {
		if (!mgr || typeof mgr !== "object") return { disposed: false, epoch: 0 };
		const entry = sessions.get(mgr);
		let nextEpoch = 0;
		if (entry) {
			entry.state = "idle";
			entry.epoch += 1;
			entry.binaryPath = null;
			entry.reason = null;
			entry.skipped = false;
			nextEpoch = entry.epoch;
		}
		if (onDispose) onDispose(mgr, nextEpoch);
		return { disposed: true, epoch: nextEpoch };
	}

	return { getState, ensureMounted, reconcileMount, shutdownSession };
}
