import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { ArtifactItem, SubagentRun, SubagentTranscriptResponse, ToolExecution } from "../protocol/types";
import {
	artifactBadge,
	buildArtifactDiff,
	filterChangedArtifacts,
	summarizeSubagents,
	type ChangesState,
} from "../lib/changes";
import { DiffView } from "./tool/DiffView";

/** 改动面：按文件逐行展开 diff（Codex 式）；附子代理摘要。 */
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
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const changed = useMemo(() => filterChangedArtifacts(artifacts), [artifacts]);
	const rows = useMemo(
		() => changed.map((item) => ({ item, diff: buildArtifactDiff(item, toolExecutions) })),
		[changed, toolExecutions],
	);
	const summary = summarizeSubagents(subagents);
	const selected =
		changed.find((item) => item.path === state.selectedPath) ??
		changed.find((item) => item.id === state.selectedPath) ??
		changed[0] ??
		null;
	const totals = rows.reduce(
		(acc, row) => ({ added: acc.added + row.diff.added, removed: acc.removed + row.diff.removed }),
		{ added: 0, removed: 0 },
	);

	if (!open) return null;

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
		<aside className="bg-sidebar flex w-[min(42rem,94vw)] shrink-0 flex-col border-l" aria-label="改动">
			<div className="clearlooks-chrome flex items-center gap-2 border-b px-3 py-2">
				<span className="text-sm font-medium">改动</span>
				<span className="tool-chip">{changed.length} 个文件变更</span>
				{changed.length > 0 && (
					<span className="tool-chip font-mono text-[11px]" aria-label="汇总行数">
						<span style={{ color: "var(--diff-add-fg)" }}>+{totals.added}</span>{" "}
						<span style={{ color: "var(--diff-del-fg)" }}>−{totals.removed}</span>
					</span>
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
					<ul className="clearlooks-frame divide-border/60 divide-y overflow-hidden">
						{rows.map(({ item, diff }) => {
								const path = item.path ?? item.name ?? item.id;
								const slash = path.lastIndexOf("/");
								const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
								const base = slash >= 0 ? path.slice(slash + 1) : path;
								// 选中即展开（首屏不需要等副作用），用户手动折叠后以折叠为准。
								const isOpen = expanded[item.id] ?? selected?.id === item.id;
								const badge = artifactBadge(item);
								return (
									<li key={item.id} data-open={isOpen ? "true" : undefined}>
										<button
											type="button"
											onClick={() => {
												onSelectPath?.(item.path ?? item.id);
												setExpanded((prev) => ({ ...prev, [item.id]: !isOpen }));
											}}
											data-active={selected?.id === item.id ? "true" : undefined}
											aria-expanded={isOpen}
											className="clearlooks-btn flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs"
											title={path}
										>
											<ChevronRight
												className={`text-muted-foreground size-3 shrink-0 transition-transform ${
													isOpen ? "rotate-90" : ""
												}`}
											/>
											<span
												className="shrink-0 font-mono text-[11px] font-semibold"
												style={{
													color:
														badge === "A"
															? "var(--diff-add-fg)"
															: badge === "D"
																? "var(--diff-del-fg)"
																: "var(--muted-foreground)",
												}}
											>
												{badge}
											</span>
											<span className="min-w-0 flex-1 truncate font-mono">
												{dir && <span className="text-muted-foreground">{dir}</span>}
												<span>{base}</span>
											</span>
											<span
												className="shrink-0 font-mono text-[11px]"
												style={{ color: "var(--diff-add-fg)" }}
											>
												+{diff.added}
											</span>
											<span
												className="shrink-0 font-mono text-[11px]"
												style={{ color: "var(--diff-del-fg)" }}
											>
												−{diff.removed}
											</span>
										</button>
										{isOpen && (
											<div className="clearlooks-well border-t">
												{diff.view ? (
													<DiffView view={diff.view} embedded />
												) : (
													<p className="text-muted-foreground px-3 py-2 text-[11px]">
														该文件只有行数统计，没有可显示的差异内容。
													</p>
												)}
											</div>
										)}
									</li>
								);
							})}
					</ul>
				)}
				<div className="clearlooks-frame mt-4 overflow-hidden">
					<div className="clearlooks-bar flex items-center justify-between border-b px-3 py-1.5">
						<p className="text-xs font-medium">子代理</p>
						<p className="text-muted-foreground text-[11px]">
							运行中 {summary.runningCount} · 已完成 {summary.completedCount} · 失败 {summary.failedCount}
						</p>
					</div>
					<div className="clearlooks-well p-2.5">
					{subagents.length > 0 && (
						<ul className="space-y-1.5">
							{subagents.slice(0, 8).map((run) => (
								<li key={run.id} className="clearlooks-subframe bg-card flex items-center gap-2 px-2.5 py-1.5 text-xs">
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
											className="clearlooks-btn text-brand shrink-0 px-2 py-0.5 text-[11px]"
										>
											查看报告
										</button>
									)}
								</li>
							))}
						</ul>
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
