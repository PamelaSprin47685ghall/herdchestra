// Pure synchronous compaction-window tool freeze domain module.
//
// Freezes the wire `tools` declaration list on the first request of each
// compaction window (or route change) so mid-window tool additions/removals
// never invalidate the KV-cache prefix. Removed tools retain their frozen
// declaration slot; added tools stay out of the prefix; deltas are emitted
// once as a trailing `<tool-availability-update>` notice. `wait` is the
// intentional exception: Herdchestra removes it from every live/frozen list.
//
// Supports OpenAI Completions, Anthropic Messages, and OpenAI/Codex Responses.

function isRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export const REMOVED_WIRE_TOOL_NAMES = Object.freeze(new Set(["wait"]));

export function withoutRemovedWireTools(tools) {
	if (!Array.isArray(tools)) return tools;
	return tools.filter((tool) => {
		const info = inspectWireTool(tool);
		return !info || !REMOVED_WIRE_TOOL_NAMES.has(info.name);
	});
}

/**
 * Extract canonical tool name and description-stripped contract payload across
 * openai-completions, anthropic-messages, and openai-responses / codex shapes.
 */
export function inspectWireTool(tool) {
	if (!isRecord(tool)) return null;
	if (tool.type === "function" && isRecord(tool.function) && typeof tool.function.name === "string" && tool.function.name !== "") {
		const fn = { ...tool.function };
		delete fn.description;
		const contract = { ...tool, function: fn };
		return { name: tool.function.name, contract };
	}
	if (typeof tool.name === "string" && tool.name !== "") {
		const contract = { ...tool };
		delete contract.description;
		return { name: tool.name, contract };
	}
	return null;
}

function stableJson(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	const keys = Object.keys(value).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(",")}}`;
}

function indexWireTools(tools) {
	if (!Array.isArray(tools) || tools.length === 0) return null;
	const order = [];
	const byName = new Map();
	for (const tool of tools) {
		const info = inspectWireTool(tool);
		if (!info || byName.has(info.name)) return null;
		order.push(info.name);
		byName.set(info.name, {
			tool: structuredClone(tool),
			contractSig: stableJson(info.contract),
		});
	}
	return { order, byName };
}

function renderAvailabilityNotice({ added, removed, restored }) {
	const lines = ["<tool-availability-update>"];
	if (removed.length > 0) {
		lines.push(
			`Unavailable in this window (declarations kept frozen for cache stability; do not call): ${removed.join(", ")}`,
		);
	}
	if (added.length > 0) {
		lines.push(
			`Added after window start (omitted from frozen tool declarations until next compaction): ${added.join(", ")}`,
		);
	}
	if (restored.length > 0) {
		lines.push(`Available again: ${restored.join(", ")}`);
	}
	lines.push("</tool-availability-update>");
	return lines.join("\n");
}

export function createToolWindowState() {
	return {
		routeKey: null,
		order: [],
		byName: new Map(),
		toldKey: null,
		toldRemoved: [],
		everTold: false,
		pendingNotice: null,
		pendingToldKey: null,
		pendingRemoved: [],
	};
}

export function resetToolWindowState(state) {
	if (!state || typeof state !== "object") return;
	state.routeKey = null;
	state.order = [];
	state.byName = new Map();
	state.toldKey = null;
	state.toldRemoved = [];
	state.everTold = false;
	state.pendingNotice = null;
	state.pendingToldKey = null;
	state.pendingRemoved = [];
}

/**
 * Plan the wire `tools` array for one request inside a compaction window.
 * Mutates `state` synchronously (intended to live inside a Station or host guard).
 */
export function planFrozenToolWindow(state, { routeKey, tools } = {}) {
	const strippedTools = Array.isArray(tools) ? withoutRemovedWireTools(tools) : tools;
	const hadRemovedTool = Array.isArray(tools) && strippedTools.length !== tools.length;
	if (!state || typeof routeKey !== "string" || routeKey === "" || !Array.isArray(tools)) {
		return { event: "bypass", tools: strippedTools, changed: hadRemovedTool, added: [], removed: [] };
	}
	const indexed = indexWireTools(strippedTools);
	if (!indexed) {
		return { event: "bypass", tools: strippedTools, changed: hadRemovedTool, added: [], removed: [] };
	}

	const startNewWindow = (event, changed = hadRemovedTool) => {
		state.routeKey = routeKey;
		state.order = indexed.order;
		state.byName = indexed.byName;
		state.toldKey = null;
		state.toldRemoved = [];
		state.pendingNotice = null;
		state.pendingToldKey = null;
		state.pendingRemoved = [];
		return {
			event,
			tools: indexed.order.map((name) => structuredClone(indexed.byName.get(name).tool)),
			changed,
			added: [],
			removed: [],
		};
	};

	if (state.routeKey === null) {
		return startNewWindow("started");
	}
	if (state.routeKey !== routeKey) {
		return startNewWindow("reset");
	}
	if (state.order.some((name) => REMOVED_WIRE_TOOL_NAMES.has(name))) {
		return startNewWindow("reset", true);
	}

	// If any frozen inline tool changed its parameter/schema contract, reset the
	// window cleanly rather than letting the model construct stale arguments.
	for (const name of state.order) {
		const live = indexed.byName.get(name);
		const frozen = state.byName.get(name);
		if (live && frozen && live.contractSig !== frozen.contractSig) {
			return startNewWindow("reset");
		}
	}

	const removed = state.order.filter((name) => !indexed.byName.has(name)).sort();
	const added = indexed.order.filter((name) => !state.byName.has(name)).sort();
	const frozenTools = state.order.map((name) => structuredClone(state.byName.get(name).tool));
	const changed = hadRemovedTool || JSON.stringify(strippedTools) !== JSON.stringify(frozenTools);

	const devKey = JSON.stringify({ added, removed });
	const previousRemoved = new Set(state.toldRemoved);
	const restored = [...previousRemoved].filter((name) => !removed.includes(name) && indexed.byName.has(name)).sort();

	if (devKey !== state.toldKey) {
		if (added.length > 0 || removed.length > 0 || (state.everTold && restored.length > 0)) {
			state.pendingNotice = renderAvailabilityNotice({ added, removed, restored });
			state.pendingToldKey = devKey;
			state.pendingRemoved = removed;
		} else {
			state.pendingNotice = null;
			state.pendingToldKey = null;
			state.pendingRemoved = [];
		}
	} else {
		state.pendingNotice = null;
		state.pendingToldKey = null;
		state.pendingRemoved = [];
	}

	return {
		event: "continued",
		tools: frozenTools,
		changed,
		added,
		removed,
	};
}

/**
 * Consume the pending `<tool-availability-update>` notice once so subsequent
 * turns with no further deviation do not repeat it.
 */
export function consumeToolWindowNotice(state) {
	if (!state || typeof state.pendingNotice !== "string" || state.pendingNotice === "") {
		return null;
	}
	const notice = state.pendingNotice;
	state.toldKey = state.pendingToldKey;
	state.toldRemoved = Array.isArray(state.pendingRemoved) ? state.pendingRemoved.slice() : [];
	state.everTold = true;
	state.pendingNotice = null;
	state.pendingToldKey = null;
	state.pendingRemoved = [];
	return notice;
}
