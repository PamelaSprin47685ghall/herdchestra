import type { ArtifactItem, SubagentRun, ToolExecution } from "../protocol/types";
import { describeTool, lineDiff, type EditView } from "../protocol/tool-view";

export interface ChangesState {
	open: boolean;
	selectedPath: string | null;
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

/** 单个文件的差异视图：优先真实 edit view，其次用快照里的 previous/content 现算。 */
export interface ArtifactDiff {
	view: EditView | null;
	added: number;
	removed: number;
	/** true = 直接来自工具执行（未截断，最可信）；false = 由快照重建或只有统计 */
	exact: boolean;
}

function findEditView(
	artifact: ArtifactItem,
	toolExecutions: Record<string, ToolExecution>,
): EditView | null {
	if (!artifact.path) return null;
	for (const tool of Object.values(toolExecutions)) {
		const view = describeTool(tool);
		if (view.kind === "edit" && view.path === artifact.path) return view;
	}
	return null;
}

function languageOf(artifact: ArtifactItem): string {
	if (typeof artifact.language === "string" && artifact.language) return artifact.language;
	const name = artifact.path ?? artifact.name ?? "";
	const index = name.lastIndexOf(".");
	return index >= 0 ? name.slice(index + 1) : "text";
}

function statsOf(artifact: ArtifactItem): { added: number; removed: number } | null {
	const diff = artifact.diff;
	if (!diff || typeof diff !== "object" || Array.isArray(diff)) return null;
	const added = typeof diff.added === "number" ? diff.added : null;
	const removed = typeof diff.removed === "number" ? diff.removed : null;
	if (added === null && removed === null) return null;
	return { added: added ?? 0, removed: removed ?? 0 };
}

/** 文件末尾的换行不算一行内容，否则每个文件都会多出一条空行。 */
function trimFinalNewline(text: string): string {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}

export function buildArtifactDiff(
	artifact: ArtifactItem,
	toolExecutions: Record<string, ToolExecution>,
): ArtifactDiff {
	const fromTool = findEditView(artifact, toolExecutions);
	if (fromTool) {
		return {
			view: fromTool,
			added: fromTool.diff.added,
			removed: fromTool.diff.removed,
			exact: true,
		};
	}
	const stat = statsOf(artifact);
	const before = typeof artifact.previous === "string" ? artifact.previous : null;
	const after = typeof artifact.content === "string" ? artifact.content : null;
	if (before === null && after === null) {
		return { view: null, added: stat?.added ?? 0, removed: stat?.removed ?? 0, exact: false };
	}
	const oldText = trimFinalNewline(before ?? "");
	const newText = trimFinalNewline(after ?? "");
	const diff = lineDiff(oldText, newText);
	const path = artifact.path ?? artifact.name ?? artifact.id;
	const view: EditView = {
		kind: "edit",
		id: artifact.id,
		name: artifact.kind === "write" ? "write" : "edit",
		status: "completed",
		isError: artifact.isError === true,
		title: path,
		path,
		language: languageOf(artifact),
		oldText,
		newText,
		diff,
	};
	// 快照里的 content 可能被上游截断；此时统计值比行数更接近真实，取较大者。
	const added = stat ? Math.max(stat.added, diff.added) : diff.added;
	const removed = stat ? Math.max(stat.removed, diff.removed) : diff.removed;
	return { view, added, removed, exact: false };
}

/** 列表行的改动徽标：新增文件 A、删除 D、其余 M。 */
export function artifactBadge(artifact: ArtifactItem): "A" | "D" | "M" {
	if (artifact.kind === "write" && typeof artifact.previous !== "string") return "A";
	if (typeof artifact.content !== "string" && typeof artifact.previous === "string") return "D";
	return "M";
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
