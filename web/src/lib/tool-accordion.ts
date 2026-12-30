import type { ToolExecution } from "../protocol/types";

export interface ToolAccordionItem {
	key: string;
	hasResult: boolean;
}

/**
 * Two-mode single-open tool accordion state:
 * - `follow` (自动跟踪态): always tracks the latest tool with a result; any manual pin is discarded.
 * - `review` (回顾态): completely ignores automatic open/close as new tools or results arrive,
 *   keeping the user's chosen `pinnedKey` (or `null` when explicitly collapsed).
 */
export type ToolAccordionState =
	| { mode: "follow" }
	| { mode: "review"; pinnedKey: string | null };

export const INITIAL_TOOL_ACCORDION: ToolAccordionState = { mode: "follow" };

export type ToolAccordionEvent =
	| {
			type: "toggle";
			key: string;
			nextOpen: boolean;
			items: readonly ToolAccordionItem[];
	  }
	| { type: "reach_bottom" }
	| { type: "resume_follow" };

function hasNonEmptyPayload(value: unknown): boolean {
	if (value === undefined || value === null) return false;
	if (typeof value === "string") return value.trim().length > 0;
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		if (typeof record.output === "string") return record.output.trim().length > 0;
		if (typeof record.text === "string") return record.text.trim().length > 0;
		if (Array.isArray(record.content)) return record.content.length > 0;
		return Object.keys(record).length > 0;
	}
	return true;
}

/**
 * Whether a tool call already has a result (or live output) worth expanding:
 * - settled (`completed` / `failed` / `error`) or `isError` -> true
 * - `running` with no result / partialResult yet -> false (newest stays collapsed, previous stays open)
 * - `running` with live partial output -> true
 */
export function toolHasResult(tool: ToolExecution): boolean {
	if (tool.status !== "running") return true;
	if (tool.isError) return true;
	return hasNonEmptyPayload(tool.result) || hasNonEmptyPayload(tool.partialResult);
}

/**
 * Latest tool in execution order that already has a result, or `null` if none yet.
 * - newest has no result -> previous (次新) with result is selected; newest stays collapsed.
 * - newest has a result -> newest is selected; all older tools collapse.
 */
export function defaultOpenToolKey(items: readonly ToolAccordionItem[]): string | null {
	for (let i = items.length - 1; i >= 0; i -= 1) {
		if (items[i].hasResult) return items[i].key;
	}
	return null;
}

/**
 * Resolve the single currently open tool key (`openCount <= 1` by construction):
 * - In `follow` mode: strictly driven by `defaultOpenToolKey(items)`.
 * - In `review` mode: strictly driven by `state.pinnedKey`, ignoring all incoming tool updates.
 */
export function resolveOpenToolKey(
	items: readonly ToolAccordionItem[],
	state: ToolAccordionState,
): string | null {
	if (state.mode === "follow") return defaultOpenToolKey(items);
	if (state.pinnedKey === null) return null;
	return items.some((item) => item.key === state.pinnedKey) ? state.pinnedKey : null;
}

/**
 * Pure transition between `follow` (自动跟踪态) and `review` (回顾态):
 * - Reaching bottom manually / pressing End / explicit resume -> `follow`.
 * - Expanding the latest tool or the current auto-target tool -> `follow` (intent to resume live tracking).
 * - Manually expanding any older tool, or manually collapsing -> `review`.
 */
export function reduceToolAccordion(
	_state: ToolAccordionState,
	event: ToolAccordionEvent,
): ToolAccordionState {
	if (event.type === "reach_bottom" || event.type === "resume_follow") {
		return INITIAL_TOOL_ACCORDION;
	}
	const { key, nextOpen, items } = event;
	const latestKey = items[items.length - 1]?.key ?? null;
	const autoKey = defaultOpenToolKey(items);
	if (nextOpen && (key === latestKey || (autoKey !== null && key === autoKey))) {
		return INITIAL_TOOL_ACCORDION;
	}
	return {
		mode: "review",
		pinnedKey: nextOpen ? key : null,
	};
}
