import type { ArtifactItem, DiffStat, SubagentRun, ToolExecution } from "../protocol/types";
import {
  describeTool,
  languageFor,
  lineDiff,
  type EditView,
  type ToolView,
  type WriteView,
} from "../protocol/tool-view";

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

export type ArtifactToolMatch = EditView | WriteView;

function latestMatchingView(view: ToolView, path: string): ToolView | null {
	if ((view.kind === "edit" || view.kind === "write") && view.path === path) {
		return view;
	}
	if (view.kind === "eval" && view.children?.length) {
		for (let index = view.children.length - 1; index >= 0; index -= 1) {
			const hit = latestMatchingView(view.children[index], path);
			if (hit) return hit;
		}
	}
	return null;
}

/**
 * Newest settled edit/write view for the artifact's path.
 *
 * `toolExecutions` preserves chronological insertion order, so a reverse scan
 * returns the latest call instead of the first one. Failed or still-running
 * calls do not describe the current file and are skipped. The artifact list
 * can hold its first-seen item after hydration, so the newest settled tool view
 * wins for edit/write artifacts; other artifact kinds fall back to their own
 * payload.
 */
export function selectLatestArtifactTool(
	artifact: ArtifactItem,
	toolExecutions: Record<string, ToolExecution>,
): ArtifactToolMatch | null {
	const path = artifact.path;
	if (!path) return null;
	if (artifact.kind && artifact.kind !== "edit" && artifact.kind !== "write") return null;
	const tools = Object.values(toolExecutions);
	for (let index = tools.length - 1; index >= 0; index -= 1) {
		const hit = latestMatchingView(describeTool(tools[index]), path);
		if (!hit) continue;
		if (hit.status !== "completed" || hit.isError) continue;
		if (hit.kind === "edit" || hit.kind === "write") return hit;
	}
	return null;
}

export type ArtifactPresentation =
	| { kind: "diff"; key: string; view: EditView }
	| { kind: "code"; key: string; label: string; text: string; language: string }
	| { kind: "diff-text"; key: string; text: string }
	| { kind: "diff-stat"; key: string; added: number | null; removed: number | null; hunks: number }
	| { kind: "empty" };

function artifactLanguage(artifact: ArtifactItem): string {
	return artifact.language && artifact.language !== "text"
		? artifact.language
		: languageFor(artifact.path);
}

function editViewFromArtifact(
	artifact: ArtifactItem,
	oldText: string,
	newText: string,
): EditView {
	return {
		kind: "edit",
		id: artifact.id,
		name: "edit",
		status: "completed",
		isError: false,
		title: artifact.path ?? artifact.name ?? artifact.id,
		path: artifact.path,
		language: artifactLanguage(artifact),
		oldText,
		newText,
		diff: lineDiff(oldText, newText),
	};
}

/**
 * Resolve what the changes panel can truthfully render for an artifact.
 * Precedence: newest settled tool view -> artifact content (+previous diff)
 * -> artifact diff (text or stat) -> previous-only content -> empty.
 * Labels always match the payload actually rendered.
 */
export function resolveArtifactPresentation(
	artifact: ArtifactItem,
	toolExecutions: Record<string, ToolExecution>,
): ArtifactPresentation {
	const latest = selectLatestArtifactTool(artifact, toolExecutions);
	if (latest?.kind === "edit") {
		return {
			kind: "diff",
			key: `tool:${latest.id}:${artifact.path ?? ""}`,
			view: latest,
		};
	}
	if (latest?.kind === "write") {
		return {
			kind: "code",
			key: `tool:${latest.id}:${artifact.path ?? ""}`,
			label: latest.name === "apply_patch" ? "补丁内容" : "当前内容",
			text: latest.content,
			language: latest.language || artifactLanguage(artifact),
		};
	}
	if (typeof artifact.content === "string") {
		if (typeof artifact.previous === "string" && artifact.previous !== artifact.content) {
			return {
				kind: "diff",
				key: `artifact:${artifact.id}:diff`,
				view: editViewFromArtifact(artifact, artifact.previous, artifact.content),
			};
		}
		return {
			kind: "code",
			key: `artifact:${artifact.id}:content`,
			label: artifact.kind === "edit" && artifact.previous === undefined ? "补丁内容" : "当前内容",
			text: artifact.content,
			language: artifactLanguage(artifact),
		};
	}
	const diff = artifact.diff;
	if (typeof diff === "string" && diff.trim()) {
		return { kind: "diff-text", key: `artifact:${artifact.id}:diff-text`, text: diff };
	}
	if (diff && typeof diff === "object") {
		const stat = diff as DiffStat;
		const added = typeof stat.added === "number" && Number.isFinite(stat.added) ? stat.added : null;
		const removed =
			typeof stat.removed === "number" && Number.isFinite(stat.removed) ? stat.removed : null;
		const hunks = Array.isArray(stat.hunks) ? stat.hunks.length : 0;
		if (added !== null || removed !== null || hunks > 0) {
			return {
				kind: "diff-stat",
				key: `artifact:${artifact.id}:diff-stat`,
				added,
				removed,
				hunks,
			};
		}
	}
	if (typeof artifact.previous === "string") {
		return {
			kind: "code",
			key: `artifact:${artifact.id}:previous`,
			label: "先前内容（无当前内容）",
			text: artifact.previous,
			language: artifactLanguage(artifact),
		};
	}
	return { kind: "empty" };
}
