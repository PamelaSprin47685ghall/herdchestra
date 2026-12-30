import type { SubagentRun } from "../protocol/types";

export interface SubagentsPanelState {
	open: boolean;
	selectedSubagentId: string | null;
}

export function createInitialSubagentsPanelState(): SubagentsPanelState {
	return { open: false, selectedSubagentId: null };
}

export function openSubagentsPanel(
	state: SubagentsPanelState,
	subagentId?: string | null,
): SubagentsPanelState {
	return {
		...state,
		open: true,
		selectedSubagentId:
			subagentId === undefined ? state.selectedSubagentId : subagentId,
	};
}

export function closeSubagentsPanel(state: SubagentsPanelState): SubagentsPanelState {
	return { ...state, open: false };
}

export interface SubagentSummary {
	runningCount: number;
	completedCount: number;
	failedCount: number;
	latestId: string | null;
}

function timeOf(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : -Infinity;
}

/**
 * 三态计数独立；latest 决胜：updatedAt 最大 > startedAt 最大 > 数组靠后。
 * aborted 不计入三态计数，但可成为 latest（完成态可达不吞没）。
 */
export function summarizeSubagents(
	subagents: readonly SubagentRun[],
): SubagentSummary {
	let runningCount = 0;
	let completedCount = 0;
	let failedCount = 0;
	let latestId: string | null = null;
	let bestUpdated = -Infinity;
	let bestStarted = -Infinity;
	for (const item of subagents) {
		if (item.status === "running") runningCount += 1;
		else if (item.status === "completed") completedCount += 1;
		else if (item.status === "failed") failedCount += 1;
		const updated = timeOf(item.updatedAt);
		const started = timeOf(item.startedAt);
		if (
			latestId === null ||
			updated > bestUpdated ||
			(updated === bestUpdated && started >= bestStarted)
		) {
			bestUpdated = updated;
			bestStarted = started;
			latestId = item.id;
		}
	}
	return { runningCount, completedCount, failedCount, latestId };
}
