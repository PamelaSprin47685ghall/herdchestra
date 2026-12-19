import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeftIcon, GitForkIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import type { SubagentRun, SubagentTranscriptResponse } from "../protocol/types";

type ReportView = { runId: string; text: string; failed?: boolean };

const STATUS_LABEL: Record<SubagentRun["status"], string> = {
	running: "运行中",
	completed: "已完成",
	failed: "失败",
	aborted: "已中止",
};

export function SubagentView({
	run,
	onBackToMain,
	onFetchSubagentTranscript,
}: {
	run: SubagentRun;
	onBackToMain: () => void;
	onFetchSubagentTranscript?: (file: string) => Promise<SubagentTranscriptResponse>;
}) {
	const [report, setReport] = useState<ReportView | null>(null);
	const [loading, setLoading] = useState(false);
	const requestRef = useRef(0);
	const mountedRef = useRef(true);

	const loadReport = useCallback(async () => {
		if (!run.sessionFile || !onFetchSubagentTranscript) return;
		const generation = ++requestRef.current;
		setLoading(true);
		try {
			const res = await onFetchSubagentTranscript(run.sessionFile);
			if (!mountedRef.current || generation !== requestRef.current) return;
			const texts = res.messages
				.map((m) => m.text ?? m.blocks?.map((b) => ("text" in b ? b.text : "")).join("") ?? "")
				.filter(Boolean);
			setReport({ runId: run.id, text: texts.join("\n") || "该子代理没有返回文本报告。" });
		} catch (error) {
			if (!mountedRef.current || generation !== requestRef.current) return;
			const reason = error instanceof Error && error.message ? error.message : "未知错误";
			setReport({ runId: run.id, text: `报告加载失败：${reason}`, failed: true });
		} finally {
			if (mountedRef.current && generation === requestRef.current) setLoading(false);
		}
	}, [run.id, run.sessionFile, onFetchSubagentTranscript]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			requestRef.current += 1;
		};
	}, []);

	useEffect(() => {
		setReport(null);
		setLoading(false);
		requestRef.current += 1;
		if (run.sessionFile && onFetchSubagentTranscript) {
			void loadReport();
		}
	}, [run.id, run.sessionFile, onFetchSubagentTranscript, loadReport]);

	const dotTone = run.status === "running" || run.status === "completed" ? "green" : run.status === "aborted" ? "orange" : "red";
	const currentReport = report && report.runId === run.id ? report : null;
	const hasReportSource = Boolean(run.sessionFile && onFetchSubagentTranscript);
	const title = run.description || run.agent || run.id;

	return (
		<section className="flex min-h-0 flex-1 flex-col overflow-hidden p-3 md:p-4" aria-label={`子代理 ${title}`}>
			<div className="clearlooks-frame mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col overflow-hidden">
				<div className="clearlooks-bar flex flex-wrap items-center gap-2 border-b px-3 py-2">
					<button type="button" onClick={onBackToMain} className="clearlooks-btn inline-flex h-7 items-center gap-1 px-2 text-xs font-medium">
						<ArrowLeftIcon className="size-3.5" />
						<span>主会话</span>
					</button>
					<span data-tone={dotTone} className={`bot-dot size-2 shrink-0 rounded-full ${run.status === "running" ? "animate-pulse" : ""}`} />
					<span className="min-w-0 truncate text-sm font-medium" title={title}>{title}</span>
					{run.agent && <span className="tool-chip shrink-0">{run.agent}</span>}
					<span className="tool-chip shrink-0">{STATUS_LABEL[run.status]}</span>
					<div className="text-muted-foreground ml-auto flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
						{typeof run.toolCount === "number" && run.toolCount > 0 && <span>{run.toolCount} 工具</span>}
						{typeof run.tokens === "number" && run.tokens > 0 && <span>{run.tokens} tokens</span>}
						{hasReportSource && (
							<button type="button" disabled={loading} onClick={() => void loadReport()} className="clearlooks-btn text-brand inline-flex h-7 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50">
								<RefreshCwIcon className={`size-3 ${loading ? "animate-spin" : ""}`} />
								<span>刷新</span>
							</button>
						)}
					</div>
				</div>
				<div className="clearlooks-well min-h-0 flex-1 overflow-y-auto p-3 md:p-4">
					{run.task && (
						<div className="clearlooks-subframe mb-3 overflow-hidden">
							<div className="clearlooks-bar text-muted-foreground border-b px-3 py-1 text-[11px] font-medium">任务</div>
							<p className="p-3 text-xs leading-relaxed whitespace-pre-wrap">{run.task}</p>
						</div>
					)}
					{run.currentTool && (
						<p className="text-muted-foreground mb-3 flex items-center gap-1.5 text-xs">
							<GitForkIcon className="size-3.5 shrink-0" />
							<span>当前工具：{run.currentTool}</span>
						</p>
					)}
					{loading && (
						<p className="text-muted-foreground flex items-center gap-2 py-6 text-xs" role="status">
							<Loader2Icon className="size-4 animate-spin" />
							<span>正在加载子代理报告…</span>
						</p>
					)}
					{!loading && currentReport && (
						<div className="clearlooks-subframe overflow-hidden" data-report-run={run.id}>
							<div className="clearlooks-bar text-muted-foreground flex items-center gap-2 border-b px-3 py-1 text-[11px] font-medium">
								<span>子代理报告</span>
								{currentReport.failed && (
									<button type="button" className="clearlooks-btn text-brand ml-auto px-2 py-0.5 text-[11px]" onClick={() => void loadReport()}>重试加载</button>
								)}
							</div>
							<pre className="tool-terminal clearlooks-well border-0 rounded-none p-3 font-mono text-xs whitespace-pre-wrap">{currentReport.text}</pre>
						</div>
					)}
					{!loading && !currentReport && !hasReportSource && (
						<p className="text-muted-foreground py-6 text-center text-xs">该子代理暂无可查看的报告文件。</p>
					)}
				</div>
			</div>
		</section>
	);
}
