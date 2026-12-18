import { useState } from "react";
import type { ArtifactItem, SubagentRun, SubagentTranscriptResponse } from "../protocol/types";
import {
	filterChangedArtifacts,
	resolveArtifactSelection,
	summarizeSubagents,
	type ChangesState,
} from "../lib/changes";
import { CodeFrame } from "./tool/CodeFrame";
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
	selectedSubagentId,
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
	selectedSubagentId?: string | null;
	onSelectSubagent?: (id: string | null) => void;
	onSelectPath?: (path: string | null) => void;
	onFetchSubagentTranscript?: (file: string) => Promise<SubagentTranscriptResponse>;
}) {
	const [report, setReport] = useState<string | null>(null);
	const [reportLoading, setReportLoading] = useState(false);
	const [showAllSubagents, setShowAllSubagents] = useState(false);
	if (!open) return null;
	const changed = filterChangedArtifacts(artifacts);
	const summary = summarizeSubagents(subagents);
	const { item: selected, missingRequestedPath } = resolveArtifactSelection(
		changed,
		state.selectedPath,
	);
	const effectiveSelectedSubagentId =
		selectedSubagentId !== undefined
			? selectedSubagentId
			: (state.selectedSubagentId ?? null);
	const abortedCount = subagents.filter((run) => run.status === "aborted").length;
	const visibleSubagents =
		showAllSubagents || effectiveSelectedSubagentId !== null
			? subagents
			: subagents.slice(0, 8);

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
		<aside className="bg-sidebar flex w-[min(30rem,92vw)] shrink-0 flex-col border-l" aria-label="改动">
			<div className="clearlooks-chrome flex items-center gap-2 border-b px-3 py-2">
				<span className="text-sm font-medium">改动</span>
				{changed.length > 0 && (
					<span className="tool-chip">{changed.length} 个文件变更</span>
				)}
				<button
					type="button"
					onClick={onClose}
					className="clearlooks-btn text-foreground ml-auto px-2 py-0.5 text-xs"
					aria-label="关闭改动面"
				>
					关闭
				</button>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto p-3">
				{changed.length === 0 ? (
					<p className="clearlooks-subframe text-muted-foreground py-6 text-center text-xs">暂无文件改动</p>
				) : (
					<>
						<ul className="space-y-1">
							{changed.map((item) => (
								<li key={item.id}>
									<button
										type="button"
										onClick={() => onSelectPath?.(item.path ?? item.id)}
										data-active={selected?.id === item.id ? "true" : undefined}
										className="clearlooks-btn flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs"
										title={item.path ?? item.name ?? item.id}
									>
										<span className="min-w-0 flex-1 truncate font-mono">{item.path ?? item.name ?? item.id}</span>
										<span className="text-muted-foreground shrink-0">{item.kind ?? "changed"}</span>
									</button>
								</li>
							))}
						</ul>
						{missingRequestedPath && (
							<p className="text-muted-foreground mt-2 break-all text-xs">
								{missingRequestedPath} 暂无改动记录。
						</p>
						)}
						{selected && (
							<div className="mt-3">
								<ArtifactDiff artifact={selected} toolExecutions={toolExecutions} />
							</div>
						)}
					</>
				)}
				<div className="clearlooks-frame mt-4 overflow-hidden">
					<div className="clearlooks-bar flex items-center justify-between border-b px-3 py-1.5">
						<p className="text-xs font-medium">子代理</p>
						<p className="text-muted-foreground text-[11px]">
							运行中 {summary.runningCount} · 已完成 {summary.completedCount} · 失败 {summary.failedCount}
							{abortedCount > 0 ? ` · 已中止 ${abortedCount}` : ""}
						</p>
					</div>
					<div className="clearlooks-well p-2.5">
					{subagents.length > 0 && (
						<>
						<ul className="space-y-1.5">
								{visibleSubagents.map((run) => (
									<li
										key={run.id}
										data-active={effectiveSelectedSubagentId === run.id ? "true" : undefined}
										className="clearlooks-subframe bg-card flex items-center gap-2 px-2.5 py-1.5 text-xs"
										>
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
										<button
											type="button"
										onClick={() =>
											onSelectSubagent?.(
												effectiveSelectedSubagentId === run.id ? null : run.id,
											)
										}
										className="min-w-0 flex-1 truncate text-left"
										title={run.description || run.id}
										aria-pressed={effectiveSelectedSubagentId === run.id}
										>
										{run.description || run.id}
										</button>
									<span className="text-muted-foreground shrink-0">
										{run.status === "running" ? "运行中" : run.status === "completed" ? "已完成" : run.status === "failed" ? "失败" : "已中止"}
									</span>
									{run.status !== "running" && run.sessionFile && onFetchSubagentTranscript && (
										<button
											type="button"
											onClick={() => void openReport(run)}
											className="clearlooks-btn text-brand shrink-0 px-2 py-0.5 text-[11px]"
										>
											查看报告
										</button>
						)}
								</li>
							))}
						</ul>
							{subagents.length > 8 && effectiveSelectedSubagentId === null && (
										<button
											type="button"
									onClick={() => setShowAllSubagents((current) => !current)}
									className="clearlooks-btn text-brand mt-2 px-2 py-0.5 text-[11px]"
									aria-expanded={showAllSubagents}
										>
									{showAllSubagents ? "收起其余子代理" : `展开其余 ${subagents.length - 8} 条`}
										</button>
				)}
					</>
					)}
					{subagents.length === 0 && (
						<p className="text-muted-foreground py-2 text-center text-xs">暂无子代理记录</p>
					)}
					{reportLoading && <p className="text-muted-foreground mt-2 text-xs">加载报告…</p>}
					{report && (
						<div className="clearlooks-subframe mt-2 overflow-hidden">
							<div className="clearlooks-bar text-muted-foreground border-b px-3 py-1 text-[11px] font-medium">
								子代理报告
							</div>
							<pre className="tool-terminal clearlooks-well border-0 rounded-none max-h-64 overflow-auto p-2.5 font-mono text-[11px] whitespace-pre-wrap">
								{report}
							</pre>
						</div>
					)}
					</div>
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
	if (typeof artifact.content === "string") {
		const hasComparableDiff =
			typeof artifact.previous === "string" && artifact.previous !== artifact.content;
		return (
			<CodeFrame
				code={artifact.content}
				lang={artifact.path?.split(".").pop() || "text"}
				header={
					<>
						<span className="truncate font-mono font-medium">{artifact.path || "当前内容"}</span>
						<span className="tool-chip">{hasComparableDiff ? "先前 → 当前" : "当前内容"}</span>
					</>
				}
			/>
		);
	}
	return <p className="text-muted-foreground text-xs">该改动暂无可对比的差异内容。</p>;
}
