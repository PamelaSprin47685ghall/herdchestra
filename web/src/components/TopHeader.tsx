import { MessageSquareTextIcon, MoonIcon, PanelLeftIcon, PanelLeftOpenIcon, SunIcon } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@herd/deer-flow-ui/ui/tooltip";
import { selectModeStatus, selectUsage } from "../protocol/store";
import type { SubagentRun, WebState } from "../protocol/types";
import { formatContextTooltip, formatModeBadge } from "../lib/shell-view";

export function TopHeader({
	state,
	theme,
	sidebarOpen,
	subagents,
	activeSubagentId,
	showPagerSlot = false,
	onPagerSlot,
	onSelectSubagent,
	onMenu,
	onToggleSidebar,
	onToggleTheme,
}: {
	state: WebState;
	theme: "dark" | "light";
	sidebarOpen: boolean;
	subagents: readonly SubagentRun[];
	activeSubagentId: string | null;
	showPagerSlot?: boolean;
	onPagerSlot?: (node: HTMLDivElement | null) => void;
	onSelectSubagent: (id: string | null) => void;
	onMenu: () => void;
	onToggleSidebar: () => void;
	onToggleTheme: () => void;
}) {
	const usage = selectUsage(state);
	const goal = selectModeStatus(state.modes, "goal");
	const loop = selectModeStatus(state.modes, "loop");
	const plan = selectModeStatus(state.modes, "plan");
	const goalBadge = formatModeBadge("goal", goal);
	const loopBadge = formatModeBadge("loop", loop);
	const planBadge = formatModeBadge("plan", plan);
	const percentKnown = usage.percentKnown;
	const hasUsageData = percentKnown || usage.tokens !== null || usage.contextWindow !== null || usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0 || usage.cost !== null;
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
		<header className="clearlooks-chrome bg-background/95 flex h-11 shrink-0 items-center gap-1.5 border-b px-2 md:px-3">
			<div className={`shrink-0 items-center gap-1 ${sidebarOpen ? "flex md:hidden" : "flex"}`}>
				<button type="button" className="clearlooks-btn inline-flex size-7 items-center justify-center md:hidden" onClick={onMenu} aria-label="打开会话列表">
					<PanelLeftIcon className="size-4" />
				</button>
				{!sidebarOpen && (
					<Tooltip>
						<TooltipTrigger asChild>
							<button type="button" className="clearlooks-btn hidden size-7 items-center justify-center md:inline-flex" onClick={onToggleSidebar} aria-label="展开侧边栏">
								<PanelLeftOpenIcon className="size-4" />
							</button>
						</TooltipTrigger>
						<TooltipContent>展开侧边栏</TooltipContent>
					</Tooltip>
				)}
			</div>
			<div role="tablist" aria-label="会话与子代理标签页" className={`flex min-w-0 items-center gap-0.5 overflow-x-auto overflow-y-hidden touch-pan-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${showPagerSlot ? "shrink max-w-[34%] sm:max-w-[36%] lg:max-w-[34%]" : "flex-1"}`}>
				<button type="button" role="tab" aria-selected={activeSubagentId === null} onClick={() => onSelectSubagent(null)} className={`relative flex h-7 max-w-[10rem] shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${activeSubagentId === null ? "bg-background text-foreground border-border font-medium" : "text-muted-foreground hover:bg-background/50 hover:text-foreground border-transparent bg-transparent"}`}>
					<MessageSquareTextIcon className="size-3.5 shrink-0 opacity-80" />
					<span className={`truncate ${showPagerSlot ? "hidden sm:inline" : ""}`}>主会话</span>
				</button>
				{subagents.map((run) => {
					const active = activeSubagentId === run.id;
					const dotTone = run.status === "running" || run.status === "completed" ? "green" : run.status === "aborted" ? "orange" : "red";
					const label = run.description || run.agent || run.id;
					return (
						<button key={run.id} type="button" role="tab" aria-selected={active} title={label} onClick={() => onSelectSubagent(run.id)} className={`relative flex h-7 max-w-[10rem] shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-xs transition-colors ${active ? "bg-background text-foreground border-border font-medium" : "text-muted-foreground hover:bg-background/50 hover:text-foreground border-transparent bg-transparent"}`}>
							<span data-tone={dotTone} className={`bot-dot size-1.5 shrink-0 rounded-full ${run.status === "running" ? "animate-pulse" : ""}`} />
							<span className="truncate">{label}</span>
						</button>
					);
				})}
			</div>
			{showPagerSlot && <div ref={onPagerSlot} className="relative flex min-w-[6rem] flex-1 items-center empty:hidden sm:min-w-[9rem]" />}
			<div className="flex shrink-0 items-center gap-1.5">
				{planBadge && <span className="tool-chip hidden shrink-0 xl:inline-flex">{planBadge}</span>}
				{goalBadge && <span className="tool-chip hidden shrink-0 xl:inline-flex">{goalBadge}</span>}
				{loopBadge && <span className="tool-chip hidden shrink-0 xl:inline-flex">{loopBadge}</span>}
				<Tooltip>
					<TooltipTrigger asChild>
						<div className="flex cursor-default items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-background" tabIndex={0} aria-label={usageTooltipText}>
							<span className="text-muted-foreground shrink-0 text-[10px] font-medium tabular-nums sm:hidden" style={compactUsageStyle} aria-hidden="true">{percentKnown ? `${usage.percent}%` : "—"}</span>
							<span className="text-muted-foreground hidden shrink-0 text-[10px] lg:inline">上下文</span>
							<div className="clearlooks-progress relative hidden h-4 w-20 overflow-hidden sm:block xl:w-24" role="meter" aria-label="上下文用量" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentKnown ? usage.percent : undefined} aria-valuetext={usageTooltipText}>
								<div className={`clearlooks-progress-fill h-full rounded-[3px] transition-all ${meterFillClass}`} style={meterFillStyle} />
								<span className={`pointer-events-none absolute top-1/2 text-[10px] font-medium whitespace-nowrap tabular-nums ${meterLabelClass}`} style={meterLabelStyle} aria-hidden="true">{percentKnown ? `${usage.percent}%` : "—"}</span>
							</div>
						</div>
					</TooltipTrigger>
					<TooltipContent>
						<div className="text-xs">{usageTooltipText}</div>
					</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger asChild>
						<button type="button" className="clearlooks-btn inline-flex size-7 items-center justify-center" onClick={onToggleTheme} aria-label="切换主题">
							{theme === "dark" ? <SunIcon className="size-3.5" /> : <MoonIcon className="size-3.5" />}
						</button>
					</TooltipTrigger>
					<TooltipContent>切换主题</TooltipContent>
				</Tooltip>
			</div>
		</header>
	);
}
