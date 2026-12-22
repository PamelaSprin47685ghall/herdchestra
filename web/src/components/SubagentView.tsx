import { ArrowLeftIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import type { SubagentRun, SubagentTranscriptView } from "../protocol/types";
import { ConversationView } from "./ConversationView";

const STATUS_LABEL: Record<SubagentRun["status"], string> = {
	running: "运行中",
	completed: "已完成",
	failed: "失败",
	aborted: "已中止",
};

export function SubagentView({
	run,
	view,
	cwd,
	connected = true,
	onBackToMain,
	onRetry,
	onInspectSubagent,
}: {
	run: SubagentRun;
	view?: SubagentTranscriptView;
	cwd?: string | null;
	connected?: boolean;
	onBackToMain: () => void;
	onRetry?: () => void;
	onInspectSubagent?: (scopeId: string) => void;
}) {
	const dotTone =
		run.status === "running" || run.status === "completed"
			? "green"
			: run.status === "aborted"
				? "orange"
				: "red";
	const title = run.description || run.agent || run.id;
	const loaded = view?.loaded === true;
	const busy = Boolean(view?.busy) || run.status === "running";

	return (
		<section
			className="flex min-h-0 flex-1 flex-col overflow-hidden p-3 md:p-4"
			aria-label={`子代理 ${title}`}
		>
			<div className="clearlooks-frame mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col overflow-hidden">
				<div className="clearlooks-bar flex flex-wrap items-center gap-2 border-b px-3 py-2">
					<button
						type="button"
						onClick={onBackToMain}
						className="clearlooks-btn inline-flex h-7 items-center gap-1 px-2 text-xs font-medium"
					>
						<ArrowLeftIcon className="size-3.5" />
						<span>主会话</span>
					</button>
					<span
						data-tone={dotTone}
						className={`bot-dot size-2 shrink-0 rounded-full ${run.status === "running" ? "animate-pulse" : ""}`}
					/>
					<span className="min-w-0 truncate text-sm font-medium" title={title}>
						{title}
					</span>
					{run.agent && <span className="tool-chip shrink-0">{run.agent}</span>}
					<span className="tool-chip shrink-0">{STATUS_LABEL[run.status]}</span>
					<div className="text-muted-foreground ml-auto flex flex-wrap items-center gap-2 text-[11px] tabular-nums">
						{typeof run.toolCount === "number" && run.toolCount > 0 && (
							<span>{run.toolCount} 工具</span>
						)}
						{typeof run.tokens === "number" && run.tokens > 0 && (
							<span>{run.tokens} tokens</span>
						)}
					</div>
				</div>
				<div className="clearlooks-well flex min-h-0 flex-1 flex-col overflow-hidden">
					{loaded ? (
						<ConversationView
							key={run.id}
							messages={view!.messages}
							toolExecutions={view!.toolExecutions}
							streaming={Boolean(view!.busy)}
							streamRev={view!.streamRev}
							streamDirtyFrom={view!.streamDirtyFrom}
							submitSeq={0}
							cwd={cwd}
							hasMoreHistory={false}
							onInspectSubagent={onInspectSubagent}
						/>
					) : (
						<div
							className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-3 p-8 text-xs"
							role="status"
						>
							{connected ? (
								<>
									<span className="inline-flex items-center gap-2">
										<Loader2Icon className="size-4 animate-spin" />
										<span>正在加载子代理对话…</span>
									</span>
									{onRetry && (
										<button
											type="button"
											onClick={onRetry}
											className="clearlooks-btn text-brand inline-flex h-7 items-center gap-1 px-2 text-xs font-medium"
										>
											<RefreshCwIcon className="size-3" />
											<span>重新加载</span>
										</button>
									)}
								</>
							) : (
								<span>连接已断开，暂时无法读取子代理对话。</span>
							)}
						</div>
					)}
				</div>
			</div>
		</section>
	);
}
