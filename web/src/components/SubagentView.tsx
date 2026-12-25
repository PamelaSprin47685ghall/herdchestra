import { ArrowLeftIcon, Loader2Icon, RefreshCwIcon, WifiOffIcon } from "lucide-react";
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
	pagerSlot = null,
	foldSession,
	submitSeq = 0,
	onBackToMain,
	onRetry,
	onInspectSubagent,
}: {
	run: SubagentRun;
	view?: SubagentTranscriptView;
	cwd?: string | null;
	connected?: boolean;
	pagerSlot?: HTMLElement | null;
	foldSession?: string;
	submitSeq?: number;
	onBackToMain: () => void;
	onRetry?: () => void;
	onInspectSubagent?: (scopeId: string) => void;
}) {
	const title = run.description || run.agent || run.id;
	const loaded = view?.loaded === true;
	const hasContent = Boolean(
		view && (view.messages.length > 0 || Object.keys(view.toolExecutions).length > 0),
	);

	if (loaded && hasContent) {
		return (
			<ConversationView
				key={foldSession ?? `subagent:${run.id}`}
				foldSession={foldSession}
				messages={view!.messages}
				toolExecutions={view!.toolExecutions}
				streaming={Boolean(view!.busy)}
				streamRev={view!.streamRev}
				streamDirtyFrom={view!.streamDirtyFrom}
				submitSeq={submitSeq}
				cwd={cwd}
				hasMoreHistory={false}
				pagerSlot={pagerSlot}
				onInspectSubagent={onInspectSubagent}
			/>
		);
	}

	const dotTone =
		run.status === "aborted" ? "orange" : run.status === "failed" ? "red" : "green";
	const statusHeading = !connected
		? "连接已断开"
		: loaded
			? run.status === "running"
				? "等待子代理输出"
				: "暂无对话记录"
			: "正在读取子代理对话";
	const statusDetail = !connected
		? "网络恢复后将自动重新读取该子代理的对话记录。"
		: loaded
			? run.status === "running"
				? "子代理正在启动或思考，消息与工具步骤会实时同步到这里。"
				: run.status === "failed"
					? "该子代理已结束，未记录可展示的对话内容。"
					: "该子代理未留下对话记录，你可以直接在下方发送消息继续交互。"
			: `正在同步「${title}」的历史与实时事件…`;

	return (
		<section
			className="flex min-h-0 flex-1 items-center justify-center p-4 md:p-6"
			aria-label={`子代理 ${title}`}
			role="status"
		>
			<div className="clearlooks-frame w-[min(28rem,92vw)] overflow-hidden">
				<div className="clearlooks-bar flex items-center gap-2 border-b px-3.5 py-2">
					{run.status === "running" ? (
						<Loader2Icon className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
					) : (
						<span
							data-tone={dotTone}
							className="bot-dot size-2 shrink-0 rounded-full"
							aria-hidden="true"
						/>
					)}
					<span className="min-w-0 flex-1 truncate text-xs font-medium" title={title}>
						{title}
					</span>
					{run.agent && <span className="tool-chip shrink-0">{run.agent}</span>}
					<span className="tool-chip shrink-0">{STATUS_LABEL[run.status]}</span>
				</div>
				<div className="clearlooks-well flex flex-col gap-3 p-4">
					<div className="flex items-start gap-2.5">
						{!connected ? (
							<WifiOffIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden="true" />
						) : !loaded || run.status === "running" ? (
							<Loader2Icon className="text-muted-foreground mt-0.5 size-4 shrink-0 animate-spin" aria-hidden="true" />
						) : null}
						<div className="min-w-0 flex-1">
							<p className="text-foreground text-sm font-medium">{statusHeading}</p>
							<p className="text-muted-foreground mt-1 text-xs leading-relaxed">{statusDetail}</p>
						</div>
					</div>
					<div className="flex flex-wrap items-center gap-2 pt-1">
						{connected && onRetry && (!loaded || run.status !== "running") && (
							<button
								type="button"
								onClick={onRetry}
								className="clearlooks-btn inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium"
							>
								<RefreshCwIcon className="size-3" aria-hidden="true" />
								<span>重新加载</span>
							</button>
						)}
						<button
							type="button"
							onClick={onBackToMain}
							className="clearlooks-btn inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium"
						>
							<ArrowLeftIcon className="size-3" aria-hidden="true" />
							<span>返回主会话</span>
						</button>
					</div>
				</div>
			</div>
		</section>
	);
}
