import {
	CommandIcon,
	GitForkIcon,
	LayersIcon,
	Maximize2Icon,
	Minimize2Icon,
	MoonIcon,
	PanelLeftIcon,
	PanelLeftOpenIcon,
	ShieldAlertIcon,
	SunIcon,
} from "lucide-react";
import { Badge } from "@herd/deer-flow-ui/ui/badge";
import { Button } from "@herd/deer-flow-ui/ui/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@herd/deer-flow-ui/ui/tooltip";
import type { ConnectionState } from "../protocol/client";
import { selectModeStatus, selectUsage } from "../protocol/store";
import type { WebState } from "../protocol/types";
import type { WorkbenchBadges } from "../lib/workbench";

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
	wideMode,
	sidebarOpen,
	workbenchOpen,
	badges,
	onMenu,
	onToggleSidebar,
	onToggleTheme,
	onToggleWide,
	onOpenPalette,
	onToggleWorkbench,
	onOpenWorkers,
	onOpenTelemetry,
}: {
	state: WebState;
	connection: ConnectionState;
	theme: "dark" | "light";
	wideMode: boolean;
	sidebarOpen: boolean;
	workbenchOpen: boolean;
	badges: WorkbenchBadges;
	onMenu: () => void;
	onToggleSidebar: () => void;
	onToggleTheme: () => void;
	onToggleWide: () => void;
	onOpenPalette: () => void;
	onToggleWorkbench: () => void;
	onOpenWorkers: () => void;
	onOpenTelemetry?: () => void;
}) {
	const usage = selectUsage(state);
	const goal = selectModeStatus(state.modes, "goal");
	const loop = selectModeStatus(state.modes, "loop");
	const plan = selectModeStatus(state.modes, "plan");
	const busy = state.streaming || Boolean(state.meta.busy);
	const cwd = state.session?.cwd ?? state.liveSession.session?.cwd ?? "";
	const split = cwd.lastIndexOf("/");
	const dir = split > 0 ? cwd.slice(0, split) : "";
	const base = split >= 0 ? cwd.slice(split + 1) : cwd;
	const linking = connection === "connecting" || connection === "reconnecting";
	const breathing = busy || linking;
	const tone =
		connection === "connected"
			? "bg-emerald-500"
			: linking
				? "bg-amber-500"
				: "bg-rose-500";
	const fill = Math.max(2, usage.percent);
	const percentOnFill = fill > 50;

	return (
		<header className="bg-background/85 flex shrink-0 items-center gap-1.5 border-b px-3 py-2 backdrop-blur md:px-4">
			<Button
				variant="ghost"
				size="icon"
				className="size-8 md:hidden"
				onClick={onMenu}
				aria-label="打开会话列表"
			>
				<PanelLeftIcon className="size-4" />
			</Button>
			{!sidebarOpen && (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							variant="ghost"
							size="icon"
							className="hidden size-8 md:inline-flex"
							onClick={onToggleSidebar}
							aria-label="展开侧边栏"
						>
							<PanelLeftOpenIcon className="size-4" />
						</Button>
					</TooltipTrigger>
					<TooltipContent>展开侧边栏 (⌘B)</TooltipContent>
				</Tooltip>
			)}

			<Tooltip>
				<TooltipTrigger asChild>
					<span
						className="flex shrink-0 items-center outline-none"
						tabIndex={0}
						aria-label={CONNECTION_LABEL[connection]}
					>
						<span
							className={`size-2 rounded-full ${tone} ${breathing ? "animate-pulse" : ""}`}
						/>
					</span>
				</TooltipTrigger>
				<TooltipContent>
					{CONNECTION_LABEL[connection]}
					{busy ? " · 工作中" : ""}
				</TooltipContent>
			</Tooltip>

			<div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" title={cwd || undefined}>
				{!workbenchOpen && dir && (
					<span className="text-muted-foreground/60 hidden min-w-0 truncate font-mono text-[11px] xl:inline">
						{dir}
					</span>
				)}
				{base && (
					<span className="min-w-0 truncate font-mono text-xs font-medium">
						{base}
					</span>
				)}
				{plan === "active" && (
					<Badge variant="secondary" className="shrink-0 text-[10px]">
						Plan
					</Badge>
				)}
				{goal !== "inactive" && (
					<Badge variant="secondary" className="shrink-0 text-[10px]">
						{goal === "active" ? "Goal" : `Goal · ${goal}`}
					</Badge>
				)}
				{loop !== "inactive" && (
					<Badge variant="secondary" className="shrink-0 text-[10px]">
						{loop === "active" ? "Loop" : `Loop · ${loop}`}
					</Badge>
				)}
			</div>

			{badges.prefixBreaks > 0 && onOpenTelemetry && (
				<button
					type="button"
					onClick={onOpenTelemetry}
					className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
					title="查看 Prefix-Cache 实时诊断与断流位置"
				>
					<ShieldAlertIcon className="size-3" />
					<span>断流 {badges.prefixBreaks}</span>
				</button>
			)}

			{badges.runningWorkers > 0 && (
				<button
					type="button"
					onClick={onOpenWorkers}
					className="inline-flex shrink-0 items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/12 px-2 py-0.5 text-[11px] font-medium text-sky-700 transition-colors hover:bg-sky-500/20 dark:text-sky-300"
					title="查看运行中的并发子会话"
				>
					<GitForkIcon className="size-3 animate-pulse" />
					<span>{badges.runningWorkers} 运行中</span>
				</button>
			)}

			<Tooltip>
				<TooltipTrigger asChild>
					<div className="hidden cursor-default items-center gap-1.5 sm:flex">
						{!workbenchOpen && (
							<span className="text-muted-foreground shrink-0 text-[10px]">上下文</span>
						)}
						<div className="bg-muted relative h-4 w-20 overflow-hidden rounded-full xl:w-24">
							<div
								className={`h-full rounded-full transition-all ${
									usage.percent > 85
										? "bg-destructive"
										: usage.percent > 65
											? "bg-amber-500"
											: "bg-primary"
								}`}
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
								{usage.percent}%
							</span>
						</div>
					</div>
				</TooltipTrigger>
				<TooltipContent>
					<div className="space-y-0.5 text-xs">
						<div>
							input {usage.input.toLocaleString()} · output {usage.output.toLocaleString()}
						</div>
						<div>
							cache {usage.cacheRead.toLocaleString()} / {usage.cacheWrite.toLocaleString()}
						</div>
						{usage.cost !== null && <div>cost ${usage.cost.toFixed(4)}</div>}
						{usage.contextWindow !== null && (
							<div>window {usage.contextWindow.toLocaleString()}</div>
						)}
					</div>
				</TooltipContent>
			</Tooltip>

			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						variant="ghost"
						size="icon"
						className="size-8"
						onClick={onOpenPalette}
						aria-label="打开命令面板"
					>
						<CommandIcon className="size-4" />
					</Button>
				</TooltipTrigger>
				<TooltipContent>命令面板 (⌘K)</TooltipContent>
			</Tooltip>

			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						variant={workbenchOpen ? "secondary" : "ghost"}
						size="sm"
						className="h-8 gap-1.5 px-2 text-xs"
						onClick={onToggleWorkbench}
						aria-label="切换右侧工作台"
					>
						<LayersIcon className="size-3.5" />
						<span className="hidden md:inline">工作台</span>
						{badges.totalActive > 0 && (
							<Badge variant="outline" className="h-4 px-1 font-mono text-[10px]">
								{badges.totalActive}
							</Badge>
						)}
					</Button>
				</TooltipTrigger>
				<TooltipContent>
					产物 ({badges.artifactCount}) · 子会话 ({badges.totalWorkers}) · 诊断 · TUI (⌘.)
				</TooltipContent>
			</Tooltip>

			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						variant="ghost"
						size="icon"
						className="size-8"
						onClick={onToggleTheme}
						aria-label="切换主题"
					>
						{theme === "dark" ? (
							<SunIcon className="size-4" />
						) : (
							<MoonIcon className="size-4" />
						)}
					</Button>
				</TooltipTrigger>
				<TooltipContent>切换主题</TooltipContent>
			</Tooltip>

			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						variant="ghost"
						size="icon"
						className="hidden size-8 sm:inline-flex"
						onClick={onToggleWide}
						aria-label={wideMode ? "切换到专注阅读宽度" : "切换到宽屏工作台"}
					>
						{wideMode ? (
							<Minimize2Icon className="size-4" />
						) : (
							<Maximize2Icon className="size-4" />
						)}
					</Button>
				</TooltipTrigger>
				<TooltipContent>{wideMode ? "专注阅读宽度" : "宽屏工作台"}</TooltipContent>
			</Tooltip>
		</header>
	);
}
