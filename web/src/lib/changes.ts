import type { ArtifactItem, SubagentRun } from "../protocol/types";

export interface ChangesState {
	open: boolean;
	selectedPath: string | null;
	selectedSubagentId?: string | null;
}

export function createInitialChangesState(): ChangesState {
	return { open: false, selectedPath: null };
}

export function openChangesPanel(
	state: ChangesState,
	path?: string | null,
): ChangesState {
	return {
		...state,
		open: true,
		selectedPath: path ?? state.selectedPath,
	};
}

export function openChangesSubagent(
	state: ChangesState,
	subagentId?: string | null,
): ChangesState {
	return {
		...state,
		open: true,
		selectedSubagentId:
			subagentId === undefined ? (state.selectedSubagentId ?? null) : subagentId,
	};
}

export function closeChangesPanel(state: ChangesState): ChangesState {
	return { ...state, open: false };
}

export function isChangedArtifact(artifact: ArtifactItem): boolean {
	return (
		artifact.kind === "edit" ||
		artifact.kind === "write" ||
		(artifact.diff !== null && artifact.diff !== undefined) ||
		typeof artifact.previous === "string"
	);
}

/** 改动面只列真正changed的文件（edit/write/diff/带previous），只读文件不进面。 */
export function filterChangedArtifacts(
	artifacts: readonly ArtifactItem[],
): ArtifactItem[] {
	return artifacts.filter(isChangedArtifact);
}

/**
 * Resolve the artifact the panel should show for an explicit selection.
 * A specified path that is not in the changed list is reported as missing
 * instead of silently falling back to the first changed file.
 */
export function resolveArtifactSelection(
	changed: readonly ArtifactItem[],
	selectedPath: string | null,
): { item: ArtifactItem | null; missingRequestedPath: string | null } {
	if (selectedPath === null) {
		return { item: changed[0] ?? null, missingRequestedPath: null };
	}
	const item =
		changed.find((artifact) => artifact.path === selectedPath) ??
		changed.find((artifact) => artifact.id === selectedPath) ??
		null;
	return {
		item,
		missingRequestedPath: item ? null : selectedPath,
	};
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
