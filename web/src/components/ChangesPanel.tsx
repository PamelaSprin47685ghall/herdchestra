import { useEffect, useRef, useState } from "react";
import type {
	ArtifactItem,
	SubagentRun,
	SubagentTranscriptResponse,
	ToolExecution,
} from "../protocol/types";
import {
	filterChangedArtifacts,
	resolveArtifactPresentation,
	resolveArtifactSelection,
	summarizeSubagents,
	type ChangesState,
} from "../lib/changes";
import { CodeFrame } from "./tool/CodeFrame";
import { DiffView } from "./tool/DiffView";

type ChangesPanelProps = {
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
};

type ReportView = { runId: string; label: string; text: string; failed?: boolean };
type ReportLoading = { runId: string; label: string };

const ARTIFACT_KIND_COPY: Record<string, string> = {
	edit: "修改",
	write: "写入",
	create: "新建",
	delete: "删除",
	rename: "重命名",
	apply_patch: "补丁",
	changed: "改动",
};

function artifactKindLabel(kind: string | null | undefined): string {
	const normalized = typeof kind === "string" ? kind.trim().toLowerCase() : "";
	return ARTIFACT_KIND_COPY[normalized] ?? "改动";
}

/** 改动面：只列 changed 文件点开看 diff；附子代理摘要（运行中/已完成可见 + 查看报告入口）。 */
export function ChangesPanel(props: ChangesPanelProps) {
	if (!props.open) return null;
	return <ChangesPanelBody {...props} />;
}

function ChangesPanelBody({
	onClose,
	state,
	artifacts,
	subagents,
	toolExecutions,
	selectedSubagentId,
	onSelectSubagent,
	onSelectPath,
	onFetchSubagentTranscript,
}: ChangesPanelProps) {
	const [report, setReport] = useState<ReportView | null>(null);
	const [reportLoading, setReportLoading] = useState<ReportLoading | null>(null);
	const [showAllSubagents, setShowAllSubagents] = useState(false);
	const reportRequest = useRef(0);
	const mountedRef = useRef(true);

	const changed = filterChangedArtifacts(artifacts);
	const summary = summarizeSubagents(subagents);
	const failedRun = report?.failed
		? subagents.find((run) => run.id === report.runId)
		: undefined;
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

	const previousSelectionRef = useRef<string | null>(effectiveSelectedSubagentId);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			reportRequest.current += 1;
		};
	}, []);

	// Selection changed: drop a report (or in-flight load) that belongs to another run.
	useEffect(() => {
		if (previousSelectionRef.current === effectiveSelectedSubagentId) return;
		previousSelectionRef.current = effectiveSelectedSubagentId;
		if (report && report.runId !== effectiveSelectedSubagentId) {
			reportRequest.current += 1;
			setReport(null);
		}
		if (reportLoading && reportLoading.runId !== effectiveSelectedSubagentId) {
			reportRequest.current += 1;
			setReportLoading(null);
		}
	}, [effectiveSelectedSubagentId, report, reportLoading]);

	// Session switch / history prune: the owning run is gone, so is its report.
	useEffect(() => {
		if (report && !subagents.some((run) => run.id === report.runId)) {
			reportRequest.current += 1;
			setReport(null);
		}
		if (reportLoading && !subagents.some((run) => run.id === reportLoading.runId)) {
			reportRequest.current += 1;
			setReportLoading(null);
		}
	}, [subagents, report, reportLoading]);

	const openReport = async (run: SubagentRun) => {
		if (!run.sessionFile || !onFetchSubagentTranscript) return;
		const generation = ++reportRequest.current;
		const label = run.description || run.id;
		setReport(null);
		setReportLoading({ runId: run.id, label });
		try {
			const res = await onFetchSubagentTranscript(run.sessionFile);
			if (!mountedRef.current || generation !== reportRequest.current) return;
			const texts = res.messages
				.map((m) => m.text ?? m.blocks?.map((b) => ("text" in b ? b.text : "")).join("") ?? "")
				.filter(Boolean);
			setReport({ runId: run.id, label, text: texts.join("\n") || "该子代理没有返回文本报告。" });
		} catch (error) {
			if (!mountedRef.current || generation !== reportRequest.current) return;
			const reason = error instanceof Error && error.message ? error.message : "未知错误";
			setReport({
				runId: run.id,
				label,
				text: `报告加载失败：${reason}`,
				failed: true,
			});
		} finally {
			if (mountedRef.current && generation === reportRequest.current) setReportLoading(null);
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
					<p className="clearlooks-subframe text-muted-foreground py-6 text-center text-xs">
						当前会话还没有文件改动；编辑文件后会显示在这里。
					</p>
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
										<span className="text-muted-foreground shrink-0">
										{artifactKindLabel(item.kind)}
										</span>
									</button>
								</li>
							))}
						</ul>
						{missingRequestedPath && (
							<p className="text-muted-foreground mt-2 break-all text-xs">
								{missingRequestedPath} 没有改动记录；它可能尚未被修改，或已从改动列表中移除。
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
						{reportLoading && (
							<p className="text-muted-foreground mt-2 truncate text-xs" role="status">
								正在加载「{reportLoading.label}」的报告…
							</p>
						)}
						{report && (
							<div className="clearlooks-subframe mt-2 overflow-hidden" data-report-run={report.runId}>
								<div className="clearlooks-bar text-muted-foreground flex items-center gap-2 border-b px-3 py-1 text-[11px] font-medium">
									<span className="shrink-0">子代理报告</span>
									<span className="min-w-0 flex-1 truncate" title={report.label}>
										{report.label}
									</span>
									{report.failed && failedRun && onFetchSubagentTranscript && (
										<button
											type="button"
											className="clearlooks-btn text-brand shrink-0 px-1.5 py-0.5 text-[10px]"
											onClick={() => void openReport(failedRun)}
										>
											重试加载
										</button>
									)}
									<button
										type="button"
										className="clearlooks-btn hover:text-foreground shrink-0 px-1.5 py-0.5 text-[10px]"
										onClick={() => {
											reportRequest.current += 1;
											setReport(null);
										}}
									>
										收起报告
									</button>
								</div>
								<pre className="tool-terminal clearlooks-well border-0 rounded-none max-h-64 overflow-auto p-2.5 font-mono text-[11px] whitespace-pre-wrap">
									{report.text}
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
	const presentation = resolveArtifactPresentation(artifact, toolExecutions);
	switch (presentation.kind) {
		case "diff":
			return <DiffView key={presentation.key} view={presentation.view} />;
		case "code":
			return (
				<CodeFrame
					key={presentation.key}
					code={presentation.text}
					lang={presentation.language}
					header={
						<>
							<span className="min-w-0 truncate font-mono font-medium">
								{artifact.path || "当前内容"}
							</span>
							<span className="tool-chip">{presentation.label}</span>
						</>
					}
				/>
			);
		case "diff-text":
			return (
				<CodeFrame
					key={presentation.key}
					code={presentation.text}
					lang="diff"
					header={
						<>
							<span className="min-w-0 truncate font-mono font-medium">
								{artifact.path || "diff"}
							</span>
							<span className="tool-chip">差异文本</span>
						</>
					}
				/>
			);
		case "diff-stat":
			return (
				<section className="clearlooks-subframe overflow-hidden">
					<div className="clearlooks-bar clearlooks-code-bar flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
						<span className="min-w-0 truncate font-mono font-medium">
							{artifact.path || "diff"}
						</span>
						<span className="tool-chip">仅差异统计</span>
						{presentation.added !== null && (
							<span className="tool-chip" style={{ color: "var(--diff-add-fg)" }}>
								+{presentation.added}
							</span>
						)}
						{presentation.removed !== null && (
							<span className="tool-chip" style={{ color: "var(--diff-del-fg)" }}>
								−{presentation.removed}
							</span>
						)}
					</div>
					<div className="clearlooks-well text-muted-foreground px-3 py-2.5 text-xs">
						{presentation.hunks > 0
							? `共 ${presentation.hunks} 处变更；快照仅含统计，没有可展开的具体行文本。`
							: "快照仅含差异统计，没有可展开的具体行文本。"}
					</div>
				</section>
			);
		case "empty":
			return (
				<p className="text-muted-foreground text-xs">
					这项改动没有可展开的差异内容；可能记录了事件但未包含具体行文本。
				</p>
			);
	}
}
