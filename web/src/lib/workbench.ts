import type {
	ArtifactItem,
	OverlaySummary,
	SubagentRun,
	TelemetryState,
} from "../protocol/types";

export type WorkbenchTab = "artifacts" | "workers" | "telemetry" | "surface";
export type ArtifactFilterKind = "all" | "changed" | "read";

export const DEFAULT_WORKBENCH_WIDTH = 460;
export const MIN_WORKBENCH_WIDTH = 360;

export interface WorkbenchState {
	open: boolean;
	tab: WorkbenchTab;
	selectedArtifactPath: string | null;
	selectedSubagentId: string | null;
}

export interface WorkbenchBadges {
	artifactCount: number;
	runningWorkers: number;
	totalWorkers: number;
	overlayCount: number;
	prefixBreaks: number;
	totalActive: number;
}

export function createInitialWorkbenchState(): WorkbenchState {
	return {
		open: false,
		tab: "artifacts",
		selectedArtifactPath: null,
		selectedSubagentId: null,
	};
}

export function openArtifactInWorkbench(
	current: WorkbenchState,
	path: string,
): WorkbenchState {
	return {
		...current,
		open: true,
		tab: "artifacts",
		selectedArtifactPath: path,
	};
}

export function openSubagentInWorkbench(
	current: WorkbenchState,
	subagentId: string,
): WorkbenchState {
	return {
		...current,
		open: true,
		tab: "workers",
		selectedSubagentId: subagentId,
	};
}

export function openSurfaceInWorkbench(current: WorkbenchState): WorkbenchState {
	return {
		...current,
		open: true,
		tab: "surface",
	};
}

export function openTelemetryInWorkbench(current: WorkbenchState): WorkbenchState {
	return {
		...current,
		open: true,
		tab: "telemetry",
	};
}

export function reconcileWorkbenchOnSessionSwitch(
	current: WorkbenchState,
): WorkbenchState {
	return {
		...current,
		selectedArtifactPath: null,
		selectedSubagentId: null,
	};
}

export function deriveWorkbenchBadges({
	artifacts,
	subagents,
	overlays,
	telemetry,
}: {
	artifacts: readonly ArtifactItem[];
	subagents: readonly SubagentRun[];
	overlays: readonly OverlaySummary[];
	telemetry?: TelemetryState | null;
}): WorkbenchBadges {
	const artifactCount = artifacts.length;
	const totalWorkers = subagents.length;
	const runningWorkers = subagents.filter((item) => item.status === "running").length;
	const overlayCount = overlays.length;
	const prefixBreaks = telemetry?.prefix?.breakCount ?? 0;
	return {
		artifactCount,
		runningWorkers,
		totalWorkers,
		overlayCount,
		prefixBreaks,
		totalActive: artifactCount + totalWorkers + overlayCount,
	};
}

const WORKER_SCOPE_PREFIXES = ["qa-", "devops-", "steward-"] as const;

export function findSubagentRun(
	subagents: readonly SubagentRun[],
	selectedId: string | null | undefined,
): SubagentRun | null {
	if (!subagents.length) return null;
	if (typeof selectedId === "string" && selectedId.trim()) {
		const target = selectedId.trim();
		const exact = subagents.find((item) => item.id === target);
		if (exact) return exact;
		for (const prefix of WORKER_SCOPE_PREFIXES) {
			const withPrefix = subagents.find((item) => item.id === `${prefix}${target}`);
			if (withPrefix) return withPrefix;
			if (target.startsWith(prefix)) {
				const withoutPrefix = subagents.find((item) => item.id === target.slice(prefix.length));
				if (withoutPrefix) return withoutPrefix;
			}
		}
	}
	return subagents.find((item) => item.status === "running") ?? subagents[0] ?? null;
}

export function clampWorkbenchWidth(width: number, viewportWidth = 1440): number {
	const safeViewport =
		typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0
			? viewportWidth
			: 1440;
	const maxWidth = Math.max(420, Math.floor(safeViewport * 0.72));
	const candidate =
		typeof width === "number" && Number.isFinite(width) && width > 0
			? Math.round(width)
			: DEFAULT_WORKBENCH_WIDTH;
	return Math.max(MIN_WORKBENCH_WIDTH, Math.min(maxWidth, candidate));
}

export function isChangedArtifact(artifact: ArtifactItem): boolean {
	return (
		artifact.kind === "edit" ||
		artifact.kind === "write" ||
		(artifact.diff !== null && artifact.diff !== undefined) ||
		typeof artifact.previous === "string"
	);
}

export function filterArtifacts(
	artifacts: readonly ArtifactItem[],
	{
		filter = "all",
		query = "",
	}: {
		filter?: ArtifactFilterKind;
		query?: string;
	} = {},
): ArtifactItem[] {
	const needle = query.trim().toLowerCase();
	return artifacts.filter((item) => {
		if (filter === "changed" && !isChangedArtifact(item)) return false;
		if (filter === "read" && isChangedArtifact(item)) return false;
		if (!needle) return true;
		const haystack = `${item.path ?? ""} ${item.name ?? ""} ${item.id}`.toLowerCase();
		return haystack.includes(needle);
	});
}
