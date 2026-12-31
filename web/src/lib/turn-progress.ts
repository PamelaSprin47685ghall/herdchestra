import { argsOf } from "../protocol/tool-view";
import type { ToolExecution, WebState } from "../protocol/types";

export type ProgressTarget = "steps" | "interaction";
export type TurnProgress = { text: string; target?: ProgressTarget };

function toolLabel(tool: ToolExecution): string {
	const args = argsOf(tool);
	const path = typeof args.path === "string" ? args.path : "";
	const command = typeof args.command === "string" ? args.command : "";
	switch (tool.name) {
		case "read": return `正在读取 ${path || "文件"}`;
		case "edit": return `正在编辑 ${path || "文件"}`;
		case "write": return `正在写入 ${path || "文件"}`;
		case "bash":
		case "shell": return `正在执行 ${command || "命令"}`;
		default: return `正在执行 ${tool.name || "工具"}`;
	}
}

export function selectTurnProgress(state: WebState): TurnProgress | null {
	if (state.meta.readOnlyHistory || !state.liveSession.session) return null;
	if (state.openInteractions.length) return { text: "等待你确认", target: "interaction" };
	if (!(state.turnActive ?? state.streaming)) return null;
	const tools = Object.values(state.toolExecutions).filter(tool => tool.status === "running" && !tool.preparing);
	if (tools.length) {
		const text = tools.length === 1 ? toolLabel(tools[0]).replace(/\s+/g, " ").trim() : `正在执行 ${tools.length} 项操作`;
		return { text, target: "steps" };
	}
	const last = state.messages.at(-1);
	const block = last?.role === "assistant" && last.streaming ? last.blocks?.at(-1) : undefined;
	if (block?.type === "text" && block.text.trim()) return { text: "正在生成回复…" };
	if (block?.type === "thinking") return { text: "正在思考…" };
	const working = state.meta.setWorkingMessage;
	return { text: typeof working === "string" && working.trim() ? working.trim() : "正在处理…" };
}
