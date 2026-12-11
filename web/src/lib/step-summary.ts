import type { StepSegment } from "./build-steps";
import { describeTool } from "../protocol/tool-view";

export interface StepSummary {
	total: number;
	thinking: number;
	tools: number;
	label: string;
}

const KIND_LABEL: Record<string, string> = {
	read: "读",
	write: "写",
	edit: "改",
	bash: "命令",
	eval: "执行",
	search: "搜",
	web: "网",
	workflow: "工作流",
	todo: "待办",
	task: "子任务",
	ask: "询问",
	generic: "工具",
};

/** 过程折叠头的一行摘要：总数 + 思考数 + 按工具kind计数。纯函数。 */
export function summarizeSteps(segments: readonly StepSegment[]): StepSummary {
	let total = 0;
	let thinking = 0;
	let tools = 0;
	const counts = new Map<string, number>();
	for (const segment of segments) {
		for (const step of segment.steps) {
			total++;
			if (step.kind === "thinking") {
				thinking++;
				continue;
			}
			if (step.kind === "tool") {
				tools++;
				const view = describeTool(step.tool);
				const label = KIND_LABEL[view.kind] ?? "工具";
				counts.set(label, (counts.get(label) ?? 0) + 1);
			}
		}
	}
	const parts: string[] = [`${total} 步`];
	if (thinking > 0) parts.push(`${thinking} 思考`);
	for (const [label, count] of counts) parts.push(`${count} ${label}`);
	return { total, thinking, tools, label: total ? parts.join(" · ") : "" };
}
