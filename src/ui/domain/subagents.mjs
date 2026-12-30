// Pure synchronous subagent run ledger for independent QA / task sub-sessions.
//
// Consumes official omp `task:subagent:lifecycle` and `task:subagent:progress`
// event payloads without importing any orchestration core module.
// Invariants:
// - Terminal states (`completed`, `aborted`, `failed`) never regress back to `running`
//   on late out-of-order progress frames.
// - Bounded to MAX_SUBAGENTS: evicts the oldest terminal runs first and never drops
//   an active `running` subagent unless the entire capacity is running.

export const MAX_SUBAGENTS = 64;
const MAX_RECENT_TOOLS = 6;

const TERMINAL_STATUSES = new Set(["completed", "aborted", "failed"]);

function cleanString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function nonNegativeInt(value, fallback = 0) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.floor(value)
		: fallback;
}

function normalizeRecentTools(raw, fallback = []) {
	if (!Array.isArray(raw)) {
		return Array.isArray(fallback) ? fallback.map((item) => ({ ...item })) : [];
	}
	const out = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const name = cleanString(item.name) ?? cleanString(item.tool);
		if (!name) continue;
		const status =
			item.status === "failed" || item.status === "completed"
				? item.status
				: item.status === "running"
					? "running"
					: item.isError === true
						? "failed"
						: typeof item.endMs === "number"
							? "completed"
							: "running";
		out.push(Object.freeze({ name, status }));
	}
	return Object.freeze(out.slice(-MAX_RECENT_TOOLS));
}

function normalizeLifecycleStatus(raw) {
	if (raw === "completed" || raw === "done" || raw === "success") return "completed";
	if (raw === "aborted" || raw === "cancelled" || raw === "canceled") return "aborted";
	if (raw === "failed" || raw === "error") return "failed";
	return "running";
}

function freezeRun(run) {
	return Object.freeze({ ...run });
}

function enforceCapacity(list) {
	if (list.length <= MAX_SUBAGENTS) return list;
	const next = [...list];
	while (next.length > MAX_SUBAGENTS) {
		const terminalIdx = next.findIndex((item) => TERMINAL_STATUSES.has(item.status));
		if (terminalIdx >= 0) {
			next.splice(terminalIdx, 1);
		} else {
			// All entries are running; keep the most recent MAX_SUBAGENTS.
			next.shift();
		}
	}
	return next;
}

export function createSubagentRegistry() {
	return Object.freeze([]);
}

export function listSubagents(list) {
	return Array.isArray(list) ? list.map((item) => ({ ...item })) : [];
}

export function applySubagentLifecycle(list, event, now = Date.now()) {
	const current = Array.isArray(list) ? list : [];
	if (!event || typeof event !== "object") {
		return { list: current, subagent: null };
	}
	const id = cleanString(event.id) ?? cleanString(event.scopeId);
	if (!id) {
		return { list: current, subagent: null };
	}
	const timestamp = Number.isFinite(now) ? now : Date.now();
	const index = current.findIndex((item) => item.id === id);
	const existing = index >= 0 ? current[index] : null;

	const nextStatus = normalizeLifecycleStatus(event.status);
	const status =
		existing && TERMINAL_STATUSES.has(existing.status) && nextStatus === "running"
			? existing.status
			: nextStatus;

	const startedAt = existing?.startedAt ?? timestamp;
	const durationMs =
		typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0
			? Math.floor(event.durationMs)
			: existing
				? Math.max(existing.durationMs ?? 0, Math.max(0, timestamp - startedAt))
				: 0;

	const record = freezeRun({
		id,
		agent: cleanString(event.agent) ?? existing?.agent ?? "subagent",
		model: cleanString(event.model) ?? existing?.model,
		description: cleanString(event.description) ?? existing?.description ?? id,
		task: cleanString(event.task) ?? existing?.task ?? cleanString(event.description) ?? "",
		status,
		sessionFile: cleanString(event.sessionFile) ?? cleanString(event.file) ?? existing?.sessionFile,
		parentToolCallId: cleanString(event.parentToolCallId) ?? existing?.parentToolCallId,
		currentTool: TERMINAL_STATUSES.has(status)
			? undefined
			: cleanString(event.currentTool) ?? existing?.currentTool,
		recentTools: normalizeRecentTools(event.recentTools, existing?.recentTools ?? []),
		toolCount: existing?.toolCount ?? 0,
		tokens: existing?.tokens ?? 0,
		durationMs,
		startedAt,
		updatedAt: timestamp,
		detached: event.detached === true || existing?.detached === true,
	});

	const next = [...current];
	if (index >= 0) next[index] = record;
	else next.push(record);

	return {
		list: Object.freeze(enforceCapacity(next)),
		subagent: record,
	};
}

export function applySubagentProgress(list, event, now = Date.now()) {
	const current = Array.isArray(list) ? list : [];
	if (!event || typeof event !== "object") {
		return { list: current, subagent: null };
	}
	const progress =
		event.progress && typeof event.progress === "object" ? event.progress : event;
	const id =
		cleanString(progress.id) ??
		cleanString(event.id) ??
		cleanString(progress.scopeId) ??
		cleanString(event.scopeId);
	if (!id) {
		return { list: current, subagent: null };
	}
	const timestamp = Number.isFinite(now) ? now : Date.now();
	const index = current.findIndex((item) => item.id === id);
	const existing = index >= 0 ? current[index] : null;

	const incomingStatus = normalizeLifecycleStatus(progress.status ?? event.status ?? "running");
	const alreadyTerminal = Boolean(existing && TERMINAL_STATUSES.has(existing.status));
	const status = alreadyTerminal && incomingStatus === "running"
		? existing.status
		: incomingStatus;

	const startedAt = existing?.startedAt ?? timestamp;
	const toolCount = Math.max(
		existing?.toolCount ?? 0,
		nonNegativeInt(progress.toolCount, existing?.toolCount ?? 0),
	);
	const tokens = Math.max(
		existing?.tokens ?? 0,
		nonNegativeInt(progress.tokens, existing?.tokens ?? 0),
	);
	const durationMs = Math.max(
		existing?.durationMs ?? 0,
		nonNegativeInt(progress.durationMs, Math.max(0, timestamp - startedAt)),
	);

	const task =
		cleanString(progress.task) ??
		cleanString(event.task) ??
		existing?.task ??
		"";
	const description =
		existing?.description ??
		cleanString(event.description) ??
		(task ? task.slice(0, 120) : id);

	const record = freezeRun({
		id,
		agent: cleanString(progress.agent) ?? cleanString(event.agent) ?? existing?.agent ?? "subagent",
		model: cleanString(progress.model) ?? cleanString(event.model) ?? existing?.model,
		description,
		task,
		status,
		sessionFile:
			cleanString(event.sessionFile) ??
			cleanString(progress.sessionFile) ??
			cleanString(event.file) ??
			existing?.sessionFile,
		parentToolCallId:
			cleanString(event.parentToolCallId) ??
			cleanString(progress.parentToolCallId) ??
			existing?.parentToolCallId,
		currentTool: TERMINAL_STATUSES.has(status)
			? undefined
			: progress.currentTool === undefined
				? undefined
				: cleanString(progress.currentTool),
		recentTools: normalizeRecentTools(
			progress.recentTools ?? event.recentTools,
			existing?.recentTools ?? [],
		),
		toolCount,
		tokens,
		durationMs,
		startedAt,
		updatedAt: timestamp,
		detached: event.detached === true || existing?.detached === true,
	});

	const next = [...current];
	if (index >= 0) next[index] = record;
	else next.push(record);

	return {
		list: Object.freeze(enforceCapacity(next)),
		subagent: record,
	};
}

export function hydrateSubagents(list, discovered, now = Date.now()) {
	const current = Array.isArray(list) ? list : [];
	if (!Array.isArray(discovered) || discovered.length === 0) {
		return Object.freeze([...current]);
	}
	const timestamp = Number.isFinite(now) ? now : Date.now();
	const next = [...current];
	const indexById = new Map(next.map((item, idx) => [item.id, idx]));

	for (const raw of discovered) {
		if (!raw || typeof raw !== "object") continue;
		const id = cleanString(raw.id) ?? cleanString(raw.scopeId);
		if (!id) continue;
		const existingIdx = indexById.get(id);
		const existing = existingIdx !== undefined ? next[existingIdx] : null;
		// Never overwrite or downgrade an active live running subagent with disk discovery.
		if (existing && existing.status === "running") continue;

		const startedAt = nonNegativeInt(raw.startedAt, existing?.startedAt ?? timestamp);
		const completedAt = nonNegativeInt(raw.completedAt, startedAt);
		const status = normalizeLifecycleStatus(raw.status ?? existing?.status ?? "completed");
		const task = cleanString(raw.task) ?? existing?.task ?? "";
		const description =
			cleanString(raw.description) ??
			existing?.description ??
			(task ? task.slice(0, 120) : id);
		const record = freezeRun({
			id,
			agent: cleanString(raw.agent) ?? cleanString(raw.role) ?? existing?.agent ?? "qa",
			model: cleanString(raw.model) ?? existing?.model,
			description,
			task,
			status,
			sessionFile: cleanString(raw.sessionFile) ?? cleanString(raw.file) ?? existing?.sessionFile,
			parentToolCallId: cleanString(raw.parentToolCallId) ?? existing?.parentToolCallId,
			currentTool: TERMINAL_STATUSES.has(status)
				? undefined
				: cleanString(raw.currentTool) ?? existing?.currentTool,
			recentTools: normalizeRecentTools(raw.recentTools, existing?.recentTools ?? []),
			toolCount: Math.max(existing?.toolCount ?? 0, nonNegativeInt(raw.toolCount, 0)),
			tokens: Math.max(existing?.tokens ?? 0, nonNegativeInt(raw.tokens, 0)),
			durationMs: Math.max(
				existing?.durationMs ?? 0,
				nonNegativeInt(raw.durationMs, Math.max(0, completedAt - startedAt)),
			),
			startedAt,
			updatedAt: Math.max(existing?.updatedAt ?? 0, completedAt || timestamp),
			detached: raw.detached !== false,
		});

		if (existingIdx !== undefined) {
			next[existingIdx] = record;
		} else {
			indexById.set(id, next.length);
			next.push(record);
		}
	}

	return Object.freeze(enforceCapacity(next));
}
