import type { StepSegment } from "./build-steps";
import { describeTool } from "../protocol/tool-view";

export interface StepSummary {
	total: number;
	thinking: number;
	tools: number;
	/** 完整标签，含「N 步」前缀。 */
	label: string;
	/** 明细部分，「N 步」之后的片段。调用方已自行展示步数时用它，避免重复。 */
	detail: string;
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
	const parts: string[] = [];
	if (thinking > 0) parts.push(`${thinking} 思考`);
	for (const [label, count] of counts) parts.push(`${count} ${label}`);
	const detail = total ? parts.join(" · ") : "";
	return {
		total,
		thinking,
		tools,
		label: total ? [`${total} 步`, ...parts].join(" · ") : "",
		detail,
	};
}
