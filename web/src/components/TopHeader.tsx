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
	const percentKnown = usage.percentKnown;
	const hasUsageData =
		percentKnown ||
		usage.tokens !== null ||
		usage.contextWindow !== null ||
		usage.input > 0 ||
		usage.output > 0 ||
		usage.cacheRead > 0 ||
		usage.cacheWrite > 0 ||
		usage.cost !== null;
	const fill = percentKnown ? Math.min(100, Math.max(usage.percent, usage.percent > 0 ? 2 : 0)) : 0;
	const percentOnFill = percentKnown && fill > 50;
	const meterSeverity = !percentKnown ? "none" : usage.percent > 85 ? "red" : usage.percent > 65 ? "orange" : "normal";
	const meterFillClass = meterSeverity === "none" ? "bg-transparent" : meterSeverity === "red" ? "bg-[var(--bot-red-dot)]" : meterSeverity === "orange" ? "bg-[var(--bot-orange-dot)]" : "bg-primary";
	const meterFillStyle = theme === "dark" && (meterSeverity === "orange" || meterSeverity === "red") ? { width: `${fill}%`, backgroundColor: meterSeverity === "orange" ? "color-mix(in oklab, var(--bot-orange-dot) 78%, black)" : "color-mix(in oklab, var(--bot-red-dot) 78%, black)" } : { width: `${fill}%` };
	const meterLabelClass = percentOnFill && meterSeverity === "normal" ? "text-primary-foreground" : percentOnFill ? "" : "text-muted-foreground";
	const meterLabelStyle = percentOnFill ? { left: `calc(${fill}% - 5px)`, transform: "translate(-100%, -50%)", ...(meterSeverity === "orange" || meterSeverity === "red" ? { color: "#fffdf7", textShadow: "0 1px 1px rgb(0 0 0 / 0.35)" } : {}) } : { left: `calc(${fill}% + 5px)`, transform: "translate(0, -50%)" };
	const compactUsageStyle = meterSeverity === "red" ? { color: "var(--bot-red-fg)" } : meterSeverity === "orange" ? { color: "var(--bot-orange-fg)" } : undefined;
	const usageTooltipText = formatContextTooltip(hasUsageData ? usage : null);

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
					<span className="flex shrink-0 items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-background" tabIndex={0} aria-label={CONNECTION_LABEL[connection]}>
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
					<div className="flex cursor-default items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-background" tabIndex={0} aria-label={usageTooltipText}>
						<span className="text-muted-foreground shrink-0 text-[10px] font-medium tabular-nums sm:hidden" style={compactUsageStyle} aria-hidden="true">{percentKnown ? `${usage.percent}%` : "—"}</span>
						<span className="text-muted-foreground hidden shrink-0 text-[10px] sm:inline">上下文</span>
						<div className="clearlooks-progress relative hidden h-4 w-20 overflow-hidden sm:block xl:w-24" role="meter" aria-label="上下文用量" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentKnown ? usage.percent : undefined} aria-valuetext={usageTooltipText}>
							<div
								className={`clearlooks-progress-fill h-full rounded-[3px] transition-all ${meterFillClass}`}
								style={meterFillStyle}
							/>
							<span
								className={`pointer-events-none absolute top-1/2 text-[10px] font-medium whitespace-nowrap tabular-nums ${meterLabelClass}`}
								style={meterLabelStyle}
								aria-hidden="true"
							>
								{percentKnown ? `${usage.percent}%` : "—"}
							</span>
						</div>
					</div>
				</TooltipTrigger>
				<TooltipContent>
					<div className="text-xs">{usageTooltipText}</div>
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
