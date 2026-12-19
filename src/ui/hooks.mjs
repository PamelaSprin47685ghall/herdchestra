// Mechanical event forwarding for omp hooks and native subagent telemetry.
// Every handler is isolated so an error never tears down the host session.

const LIFECYCLE_CHANNEL = "task:subagent:lifecycle";
const PROGRESS_CHANNEL = "task:subagent:progress";
const TELEMETRY_PREFIX_CHANNEL = "herd:telemetry:prefix";
const TELEMETRY_LEDGER_CHANNEL = "herd:telemetry:ledger";

function availableThinkingLevels(ctx) {
	try {
		const levels = ctx?.session?.getAvailableEffortSelectors?.();
		if (Array.isArray(levels) && levels.length > 0) {
			return levels.filter((level) => typeof level === "string");
		}
		const model = ctx?.models?.current?.();
		if (model && typeof model === "object" && model.reasoning === false) return [];
		return undefined;
	} catch {
		return undefined;
	}
}

function isValidModelValue(value) {
	if (typeof value === "string") return value.trim() !== "";
	if (!value || typeof value !== "object") return false;
	return (
		typeof value.id === "string" ||
		typeof value.modelId === "string" ||
		typeof value.model === "string"
	);
}

function currentModelOf(event, ctx) {
	if (isValidModelValue(event?.model)) return event.model;
	if (isValidModelValue(ctx?.model)) return ctx.model;
	const current = ctx?.models?.current?.();
	if (isValidModelValue(current)) return current;
	return null;
}

function modelPatch(event, ctx, pi) {
	const model = currentModelOf(event, ctx);
	const patch = model !== null ? { model } : {};
	const level = currentThinkingLevelOf(event, pi);
	if (level !== undefined) patch.thinkingLevel = level;
	const levels = availableThinkingLevels(ctx);
	if (levels !== undefined) patch.thinkingLevels = levels;
	return patch;
}

function currentThinkingLevelOf(event, pi) {
	return (
		event?.level ??
		event?.thinkingLevel ??
		pi?.getThinkingLevel?.() ??
		undefined
	);
}

function thinkingPatch(event, ctx, pi) {
	const level = currentThinkingLevelOf(event, pi);
	const patch = {};
	if (level !== undefined) patch.thinkingLevel = level;
	const levels = availableThinkingLevels(ctx);
	if (levels !== undefined) patch.thinkingLevels = levels;
	return patch;
}

const EVENT_MAP = {
	agent_start: (event, _ctx, station) => station.onAgentEvent?.(event),
	agent_end: (event, _ctx, station) => station.onAgentEvent?.(event),
	message_start: (event, _ctx, station) => station.onAgentEvent?.(event),
	message_update: (event, _ctx, station) => station.onAgentEvent?.(event),
	message_end: (event, _ctx, station) => station.onAgentEvent?.(event),
	tool_execution_start: (event, _ctx, station) => station.onAgentEvent?.(event),
	tool_execution_update: (event, _ctx, station) => station.onAgentEvent?.(event),
	tool_execution_end: (event, _ctx, station) => station.onAgentEvent?.(event),
	queue_update: (event, _ctx, station) => station.onQueueUpdate?.(event),
	todo_reminder: (event, _ctx, station) => station.onTodoUpdate?.(event?.todos ?? event),
	todo_auto_clear: (_event, _ctx, station) => station.onTodoUpdate?.([]),
	model_change: (event, ctx, station, pi) => station.onMetaUpdate?.(modelPatch(event, ctx, pi)),
	model_changed: (event, ctx, station, pi) => station.onMetaUpdate?.(modelPatch(event, ctx, pi)),
	model_select: (event, ctx, station, pi) => station.onMetaUpdate?.(modelPatch(event, ctx, pi)),
	thinking_level_change: (event, ctx, station, pi) =>
		station.onMetaUpdate?.(thinkingPatch(event, ctx, pi)),
	thinking_level_changed: (event, ctx, station, pi) =>
		station.onMetaUpdate?.(thinkingPatch(event, ctx, pi)),
	mode_changed: (event, _ctx, station) => station.onMetaUpdate?.({ modes: event?.state ?? event }),
	notice: (event, _ctx, station) =>
		station.onNotify?.(event?.message ?? event, event?.level ?? "info"),
	plan_review_requested: (event, _ctx, station) => station.onPlanReviewRequested?.(event),
	plan_review_resolved: (event, _ctx, station) => station.onPlanReviewResolved?.(event),
	session_switch: (event, ctx, station) => station.onSessionSwitch?.(ctx, event),
	session_clear: (event, ctx, station) => station.onSessionClear?.(ctx, event),
	session_branch: (event, ctx, station) => station.onSessionBranch?.(ctx, event),
	session_tree: (event, ctx, station) => station.onSessionBranch?.(ctx, event),
};

function refreshUsage(station, adapter) {
	try {
		const usage = adapter?.contextUsage?.();
		if (usage) station.onUsageUpdate?.(usage);
	} catch {
		// Usage refresh is best-effort.
	}
}

export function wireHooks({
	pi,
	getStation,
	diagnostics,
	onSessionStart,
	onSessionShutdown,
	onSessionChange,
	getAdapter,
} = {}) {
	const guard = (event, handler) => async (...args) => {
		try {
			return await handler(...args);
		} catch (error) {
			diagnostics?.record?.(`hook:${event}`, error);
			return undefined;
		}
	};

	const busCleanups = [];
	const subscribeBus = (channel, method) => {
		const bus = pi?.events;
		if (!bus || typeof bus.on !== "function") return;
		const handler = (payload) => {
			try {
				getStation?.()?.[method]?.(payload);
			} catch (error) {
				diagnostics?.record?.(`bus:${channel}`, error);
			}
		};
		const maybeUnsub = bus.on(channel, handler);
		if (typeof maybeUnsub === "function") {
			busCleanups.push(maybeUnsub);
		} else if (typeof bus.off === "function") {
			busCleanups.push(() => bus.off(channel, handler));
		}
	};

	subscribeBus(LIFECYCLE_CHANNEL, "onSubagentLifecycle");
	subscribeBus(PROGRESS_CHANNEL, "onSubagentProgress");
	subscribeBus(TELEMETRY_PREFIX_CHANNEL, "onPrefixTelemetry");
	subscribeBus(TELEMETRY_LEDGER_CHANNEL, "onLedgerTelemetry");

	pi.on("session_start", guard("session_start", onSessionStart));
	pi.on(
		"session_shutdown",
		guard("session_shutdown", async (...args) => {
			for (const dispose of busCleanups.splice(0)) {
				try {
					dispose();
				} catch {
					// Ignore bus unsubscribe failure during shutdown.
				}
			}
			return onSessionShutdown?.(...args);
		}),
	);

	for (const [event, forward] of Object.entries(EVENT_MAP)) {
		pi.on(
			event,
			guard(event, (payload, ctx) => {
				const station = getStation?.();
				if (!station) return undefined;
				const result = forward(payload, ctx, station, pi);
				if (event === "model_changed" || event === "thinking_level_changed") {
					refreshUsage(station, getAdapter?.());
				}
				if (
					event === "session_switch" ||
					event === "session_branch" ||
					event === "session_tree" ||
					event === "session_clear"
				) {
					onSessionChange?.(ctx);
				}
				return result;
			}),
		);
	}
	for (const event of [
		"session_compact",
		"auto_compaction_end",
		"manual_compaction_end",
	]) {
		pi.on(
			event,
			guard(event, () => {
				const station = getStation?.();
				if (!station) return undefined;
				refreshUsage(station, getAdapter?.());
				return { ok: true };
			}),
		);
	}
}
