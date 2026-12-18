import {
	FileDiffIcon,
	GitForkIcon,
	MoonIcon,
	PanelLeftIcon,
	PanelLeftOpenIcon,
	SunIcon,
} from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@herd/deer-flow-ui/ui/tooltip";
import type { ConnectionState } from "../protocol/client";
import { selectModeStatus, selectUsage } from "../protocol/store";
import type { WebState } from "../protocol/types";
import { formatContextTooltip, formatModeBadge } from "../lib/shell-view";

const CONNECTION_LABEL: Record<ConnectionState, string> = {
	connecting: "连接中",
	connected: "已连接",
	reconnecting: "重连中",
	unauthorized: "未解锁",
	offline: "离线",
};

export function TopHeader({
	state,
	connection,
	theme,
	sidebarOpen,
	changesOpen,
	changedCount,
	runningSubagents,
	onMenu,
	onToggleSidebar,
	onToggleTheme,
	onToggleChanges,
}: {
	state: WebState;
	connection: ConnectionState;
	theme: "dark" | "light";
	sidebarOpen: boolean;
	changesOpen: boolean;
	changedCount: number;
	runningSubagents: number;
	onMenu: () => void;
	onToggleSidebar: () => void;
	onToggleTheme: () => void;
	onToggleChanges: () => void;
}) {
	const usage = selectUsage(state);
	const goal = selectModeStatus(state.modes, "goal");
	const loop = selectModeStatus(state.modes, "loop");
	const plan = selectModeStatus(state.modes, "plan");
	const goalBadge = formatModeBadge("goal", goal);
	const loopBadge = formatModeBadge("loop", loop);
	const planBadge = formatModeBadge("plan", plan);
	const busy = state.streaming || Boolean(state.meta.busy);
	const cwd = state.session?.cwd ?? state.liveSession.session?.cwd ?? "";
	const split = cwd.lastIndexOf("/");
	const base = split >= 0 ? cwd.slice(split + 1) : cwd;
	const linking = connection === "connecting" || connection === "reconnecting";
	const tone =
		connection === "connected"
			? "green"
			: linking
				? "orange"
				: "red";
	const usageKnown =
		usage.tokens !== null ||
		usage.contextWindow !== null ||
		usage.input > 0 ||
		usage.output > 0 ||
		usage.cacheRead > 0 ||
		usage.cacheWrite > 0 ||
		usage.cost !== null;
	const fill = usageKnown ? Math.min(100, Math.max(usage.percent, usage.percent > 0 ? 2 : 0)) : 0;
	const percentOnFill = fill > 50;

	return (
		<header className="clearlooks-chrome bg-background/95 flex shrink-0 items-center gap-1.5 border-b px-3 py-1.5 md:px-4">
			<button
				type="button"
				className="clearlooks-btn inline-flex size-7 items-center justify-center md:hidden"
				onClick={onMenu}
				aria-label="打开会话列表"
			>
				<PanelLeftIcon className="size-4" />
			</button>
			{!sidebarOpen && (
				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							className="clearlooks-btn hidden size-7 items-center justify-center md:inline-flex"
							onClick={onToggleSidebar}
							aria-label="展开侧边栏"
						>
							<PanelLeftOpenIcon className="size-4" />
						</button>
					</TooltipTrigger>
					<TooltipContent>展开侧边栏</TooltipContent>
				</Tooltip>
			)}
			<Tooltip>
				<TooltipTrigger asChild>
					<span className="flex shrink-0 items-center outline-none" tabIndex={0} aria-label={CONNECTION_LABEL[connection]}>
						<span data-tone={tone} className={`bot-dot size-2 rounded-full ${busy || linking ? "animate-pulse" : ""}`} />
					</span>
				</TooltipTrigger>
				<TooltipContent>
					{CONNECTION_LABEL[connection]}
					{busy ? " · 工作中" : ""}
				</TooltipContent>
			</Tooltip>
			<div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" title={cwd || undefined}>
				{base && <span className="min-w-0 truncate text-xs font-medium">{base}</span>}
				{planBadge && (
					<span className="tool-chip shrink-0">{planBadge}</span>
				)}
				{goalBadge && (
					<span className="tool-chip shrink-0">{goalBadge}</span>
				)}
				{loopBadge && (
					<span className="tool-chip shrink-0">{loopBadge}</span>
				)}
			</div>
			{runningSubagents > 0 && (
				<button
					type="button"
					onClick={onToggleChanges}
					data-tone="green"
					data-interactive="true"
					className="clearlooks-btn bot-surface inline-flex h-7 shrink-0 items-center gap-1 px-2 text-[11px] font-medium"
					title="查看子代理状态与改动"
				>
					<GitForkIcon className="size-3 animate-pulse" />
					<span>{runningSubagents} 运行中</span>
				</button>
			)}
			<Tooltip>
				<TooltipTrigger asChild>
					<div className="hidden cursor-default items-center gap-1.5 sm:flex">
						<span className="text-muted-foreground shrink-0 text-[10px]">上下文</span>
						<div className="clearlooks-progress relative h-4 w-20 overflow-hidden xl:w-24">
							<div
								className={`clearlooks-progress-fill h-full rounded-[3px] transition-all ${!usageKnown ? "bg-transparent" : usage.percent > 85 ? "bg-[var(--bot-red-dot)]" : usage.percent > 65 ? "bg-[var(--bot-orange-dot)]" : "bg-primary"}`}
								style={{ width: `${fill}%` }}
							/>
							<span
								className={`absolute top-1/2 -translate-y-1/2 text-[10px] font-medium tabular-nums ${
									percentOnFill ? "text-primary-foreground" : "text-muted-foreground"
								}`}
								style={
									percentOnFill
										? { right: `calc(${100 - Math.min(fill, 100)}% + 5px)` }
										: { left: `min(calc(${fill}% + 5px), calc(100% - 1.5rem))` }
								}
							>
								{usageKnown ? `${usage.percent}%` : "—"}
							</span>
						</div>
					</div>
				</TooltipTrigger>
				<TooltipContent>
					<div className="text-xs">{formatContextTooltip(usageKnown ? usage : null)}</div>
				</TooltipContent>
			</Tooltip>
			<Tooltip>
				<TooltipTrigger asChild>
					<button
						type="button"
						className="clearlooks-btn inline-flex size-7 items-center justify-center"
						onClick={onToggleTheme}
						aria-label="切换主题"
					>
						{theme === "dark" ? (
							<SunIcon className="size-3.5" />
						) : (
							<MoonIcon className="size-3.5" />
						)}
					</button>
				</TooltipTrigger>
				<TooltipContent>切换主题</TooltipContent>
			</Tooltip>
			<button
				type="button"
				data-active={changesOpen ? "true" : undefined}
				className="clearlooks-btn inline-flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium"
				onClick={onToggleChanges}
				aria-label="切换改动面"
			>
				<FileDiffIcon className="size-3.5" />
				<span className="hidden md:inline">改动</span>
				{changedCount > 0 && (
					<span className="tool-chip font-serif text-[10px] tabular-nums">{changedCount}</span>
				)}
			</button>
		</header>
	);
}
