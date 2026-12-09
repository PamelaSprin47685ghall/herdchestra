import {
	CheckCircle2Icon,
	CpuIcon,
	GitForkIcon,
	Loader2Icon,
	XCircleIcon,
	BanIcon,
} from "lucide-react";
import { StreamingIndicator } from "@herd/deer-flow-ui/workspace/streaming-indicator";
import type { SubagentRun } from "../protocol/types";

function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s";
	if (ms < 1000) return `${ms}ms`;
	const sec = ms / 1000;
	return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
}

function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "";
	if (tokens < 1000) return `${Math.floor(tokens)}tok`;
	return `${(tokens / 1000).toFixed(1)}k tok`;
}

function StatusDot({ status }: { status: SubagentRun["status"] }) {
	if (status === "running") {
		return <Loader2Icon className="size-3 shrink-0 animate-spin text-sky-500" />;
	}
	if (status === "completed") {
		return <CheckCircle2Icon className="size-3 shrink-0 text-emerald-500" />;
	}
	if (status === "aborted") {
		return <BanIcon className="text-muted-foreground size-3 shrink-0" />;
	}
	return <XCircleIcon className="text-destructive size-3 shrink-0" />;
}

export function SubagentStrip({
	subagents,
	selectedId,
	onSelect,
}: {
	subagents: SubagentRun[];
	selectedId?: string | null;
	onSelect: (id: string) => void;
}) {
	if (!subagents.length) return null;
	const running = subagents.filter((item) => item.status === "running");
	const visible = [...running, ...subagents.filter((item) => item.status !== "running").slice(-4)];

	return (
		<div className="mx-auto w-full max-w-[var(--chat-max-w)] px-4 pb-1.5">
			<div className="bg-card/85 flex flex-wrap items-center gap-1.5 rounded-xl border px-3 py-1.5 shadow-xs backdrop-blur">
				<span className="text-muted-foreground mr-1 inline-flex items-center gap-1.5 text-[11px] font-medium">
					<GitForkIcon className="text-brand size-3.5" />
					{running.length > 0 ? (
						<>
							<span>{running.length} 并发子会话</span>
							<StreamingIndicator size="sm" className="ml-0.5" />
						</>
					) : (
						<span>{subagents.length} 子会话</span>
					)}
				</span>
				{visible.map((run) => {
					const active =
						run.id === selectedId ||
						(typeof selectedId === "string" &&
							["qa-", "devops-", "steward-"].some((prefix) => run.id === `${prefix}${selectedId}`));
					const tokenLabel = formatTokens(run.tokens);
					const latestTool =
						run.currentTool ??
						run.recentTools?.[run.recentTools.length - 1]?.name;
					return (
						<button
							key={run.id}
							type="button"
							onClick={() => onSelect(run.id)}
							title={`${run.id} (${run.agent})\n${run.task || run.description}`}
							className={`inline-flex max-w-[19rem] items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
								active
									? "border-brand bg-accent text-accent-foreground font-medium"
									: run.status === "running"
										? "border-sky-500/35 bg-sky-500/8 text-foreground hover:bg-sky-500/15"
										: "border-border bg-muted/45 text-muted-foreground hover:bg-muted hover:text-foreground"
							}`}
						>
							<StatusDot status={run.status} />
							<span className="truncate font-mono">{run.id}</span>
							{latestTool && run.status === "running" && (
								<span className="text-muted-foreground hidden items-center gap-0.5 font-mono text-[10px] sm:inline-flex">
									<CpuIcon className="size-2.5" />
									{latestTool}
								</span>
							)}
							{run.toolCount > 0 && (
								<span className="text-muted-foreground/80 font-mono text-[10px] tabular-nums">
									{run.toolCount}t
								</span>
							)}
							{tokenLabel && (
								<span className="text-muted-foreground/75 hidden font-mono text-[10px] tabular-nums md:inline">
									{tokenLabel}
								</span>
							)}
							{run.durationMs > 0 && (
								<span className="text-muted-foreground/75 font-mono text-[10px] tabular-nums">
									{formatDuration(run.durationMs)}
								</span>
							)}
						</button>
					);
				})}
			</div>
		</div>
	);
}
