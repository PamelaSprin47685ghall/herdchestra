import type { StepSegment } from "./build-steps";
import { describeTool } from "../protocol/tool-view";

export interface StepSummary {
	total: number;
	thinking: number;
	tools: number;
	byKind: Record<string, number>;
	label: string;
}

const KIND_LABELS: Array<[string, string]> = [
	["read", "读"],
	["edit", "改"],
	["write", "写"],
	["bash", "终端"],
	["search", "搜"],
	["workflow", "工作流"],
	["eval", "脚本"],
	["task", "子任务"],
	["web", "联网"],
];

/**
 * Compress a turn's processing segments into a compact editorial summary,
 * e.g. `6 步 · 2 读 · 1 改 · 1 终端 · 2 工作流`.
 */
export function summarizeSteps(segments: readonly StepSegment[]): StepSummary {
	let total = 0;
	let thinking = 0;
	let tools = 0;
	const byKind: Record<string, number> = {};

	for (const segment of segments ?? []) {
		for (const step of segment.steps ?? []) {
			total += 1;
			if (step.kind === "thinking") {
				thinking += 1;
			} else if (step.kind === "tool") {
				tools += 1;
				const view = describeTool(step.tool);
				byKind[view.kind] = (byKind[view.kind] ?? 0) + 1;
			}
		}
	}

	if (total === 0) {
		return { total: 0, thinking: 0, tools: 0, byKind, label: "" };
	}

	const parts: string[] = [];
	if (thinking > 0) parts.push(`${thinking} 思考`);
	for (const [kind, name] of KIND_LABELS) {
		const count = byKind[kind];
		if (count && count > 0) parts.push(`${count} ${name}`);
	}

	const suffix = parts.length > 0 ? ` · ${parts.slice(0, 4).join(" · ")}` : "";
	return {
		total,
		thinking,
		tools,
		byKind,
		label: `${total} 步${suffix}`,
	};
}
