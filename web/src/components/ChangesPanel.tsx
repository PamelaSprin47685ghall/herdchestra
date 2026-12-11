import { useState } from "react";
import type { ArtifactItem, SubagentRun, SubagentTranscriptResponse } from "../protocol/types";
import {
	filterChangedArtifacts,
	summarizeSubagents,
	type ChangesState,
} from "../lib/changes";
import { DiffView } from "./tool/DiffView";
import { describeTool, type EditView } from "../protocol/tool-view";
import type { ToolExecution } from "../protocol/types";

/** 改动面：只列 changed 文件点开看 diff；附子代理摘要（运行中/已完成可见 + 查看报告入口）。 */
export function ChangesPanel({
	open,
	onClose,
	state,
	artifacts,
	subagents,
	toolExecutions,
	onSelectSubagent,
	onSelectPath,
	onFetchSubagentTranscript,
}: {
	open: boolean;
	onClose: () => void;
	state: ChangesState;
	artifacts: readonly ArtifactItem[];
	subagents: readonly SubagentRun[];
	toolExecutions: Record<string, ToolExecution>;
	onSelectSubagent?: (id: string) => void;
	onSelectPath?: (path: string | null) => void;
	onFetchSubagentTranscript?: (file: string) => Promise<SubagentTranscriptResponse>;
}) {
	const [report, setReport] = useState<string | null>(null);
	const [reportLoading, setReportLoading] = useState(false);
	if (!open) return null;
	const changed = filterChangedArtifacts(artifacts);
	const summary = summarizeSubagents(subagents);
	const selected =
		changed.find((item) => item.path === state.selectedPath) ??
		changed.find((item) => item.id === state.selectedPath) ??
		changed[0] ??
		null;

	const openReport = async (run: (typeof subagents)[number]) => {
		if (!run.sessionFile || !onFetchSubagentTranscript) return;
		setReportLoading(true);
		try {
			const res = await onFetchSubagentTranscript(run.sessionFile);
			const texts = res.messages
				.map((m) => m.text ?? m.blocks?.map((b) => ("text" in b ? b.text : "")).join("") ?? "")
				.filter(Boolean);
			setReport(texts.join("\n") || "（无文本报告）");
		} catch {
			setReport("报告加载失败");
		} finally {
			setReportLoading(false);
		}
	};

	return (
		<aside className="bg-card flex w-[min(30rem,92vw)] shrink-0 flex-col border-l" aria-label="改动">
			<div className="flex items-center gap-2 border-b px-3 py-2">
				<span className="text-sm font-medium">改动</span>
				<span className="text-muted-foreground text-xs">{changed.length} 个文件变更</span>
				<button
					type="button"
					onClick={onClose}
					className="text-muted-foreground hover:text-foreground ml-auto text-xs"
					aria-label="关闭改动面"
				>
					关闭
				</button>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
				{changed.length === 0 ? (
					<p className="text-muted-foreground py-6 text-center text-xs">暂无文件改动</p>
				) : (
					<>
						<ul className="space-y-1">
							{changed.map((item) => (
								<li key={item.id}>
									<button
										type="button"
										onClick={() => onSelectPath?.(item.path ?? item.id)}
										className="hover:bg-muted flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs"
										title={item.path ?? item.name ?? item.id}
									>
										<span className="min-w-0 flex-1 truncate font-mono">{item.path ?? item.name ?? item.id}</span>
										<span className="text-muted-foreground shrink-0">{item.kind ?? "changed"}</span>
									</button>
								</li>
							))}
						</ul>
						{selected && (
							<div className="mt-3">
								<ArtifactDiff artifact={selected} toolExecutions={toolExecutions} />
							</div>
						)}
					</>
				)}
				<div className="mt-4 border-t pt-3">
					<p className="text-xs font-medium">子代理</p>
					<p className="text-muted-foreground mt-1 text-xs">
						运行中 {summary.runningCount} · 已完成 {summary.completedCount} · 失败 {summary.failedCount}
					</p>
					{subagents.length > 0 && (
						<ul className="mt-2 space-y-1">
							{subagents.slice(0, 8).map((run) => (
								<li key={run.id} className="flex items-center gap-2 text-xs">
									<span
										data-tone={
											run.status === "running" || run.status === "completed"
												? "green"
												: run.status === "aborted"
													? "orange"
													: "red"
										}
										className={`bot-dot size-1.5 shrink-0 rounded-full ${
											run.status === "running" ? "animate-pulse" : ""
										}`}
									/>
									<span className="min-w-0 flex-1 truncate" title={run.description || run.id}>
										{run.description || run.id}
									</span>
									<span className="text-muted-foreground shrink-0">
										{run.status === "running" ? "运行中" : run.status === "completed" ? "已完成" : run.status === "failed" ? "失败" : "已中止"}
									</span>
									{run.status !== "running" && run.sessionFile && onFetchSubagentTranscript && (
										<button
											type="button"
											onClick={() => void openReport(run)}
											className="text-brand shrink-0 hover:underline"
										>
											查看报告
										</button>
									)}
								</li>
							))}
						</ul>
					)}
					{reportLoading && <p className="text-muted-foreground mt-2 text-xs">加载报告…</p>}
					{report && (
						<pre className="bg-muted/40 mt-2 max-h-64 overflow-auto rounded border p-2 font-mono text-[11px] whitespace-pre-wrap">
							{report}
						</pre>
					)}
				</div>
			</div>
		</aside>
	);
}

function ArtifactDiff({
	artifact,
	toolExecutions,
}: {
	artifact: ArtifactItem;
	toolExecutions: Record<string, ToolExecution>;
}) {
	// 优先用工具执行里的真实 edit view（含完整 diff 行）；否则退回 artifact 自带 diff/previous。
	const match = Object.values(toolExecutions).find((tool) => {
		const view = describeTool(tool);
		return view.kind === "edit" && view.path === artifact.path;
	});
	if (match) {
		const view = describeTool(match);
		if (view.kind === "edit") return <DiffView view={view as EditView} />;
	}
	if (typeof artifact.previous === "string" && typeof artifact.content === "string") {
		return (
			<div className="space-y-2 font-mono text-xs">
				<p className="text-muted-foreground">先前 → 当前</p>
				<pre className="overflow-auto rounded border p-2 whitespace-pre-wrap">{artifact.content}</pre>
			</div>
		);
	}
	return <p className="text-muted-foreground text-xs">该改动暂无可对比的差异内容。</p>;
}
