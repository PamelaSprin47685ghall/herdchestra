import { usePreferences } from "../hooks/use-preferences";
import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import {
	BotIcon,
	FolderOpenIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	CompassIcon,
	GitBranchIcon,
	Loader2Icon,
	MessageSquareTextIcon,
	MoonIcon,
	PanelLeftIcon,
	PanelLeftOpenIcon,
	ShieldCheckIcon,
	SunIcon,
	WrenchIcon,
} from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@herd/deer-flow-ui/ui/tooltip";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { selectModeStatus, selectUsage } from "../protocol/store";
import type { SubagentRun, WebState } from "../protocol/types";
import { formatContextTooltip, formatModeBadge } from "../lib/shell-view";

const STATUS_LABEL: Record<SubagentRun["status"], string> = {
	running: "运行中",
	completed: "已完成",
	failed: "失败",
	aborted: "已中止",
};

function statusTone(status: SubagentRun["status"]): "green" | "orange" | "red" {
	if (status === "aborted") return "orange";
	if (status === "failed") return "red";
	return "green";
}

function roleIcon(agent: string | null | undefined) {
	switch ((agent ?? "").toLowerCase()) {
		case "scout":
			return CompassIcon;
		case "qa":
			return ShieldCheckIcon;
		case "devops":
			return WrenchIcon;
		case "side":
			return GitBranchIcon;
		default:
			return BotIcon;
	}
}

function formatCompactTokens(tokens: number): string {
	if (tokens >= 1000) {
		const k = tokens / 1000;
		return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k`;
	}
	return String(tokens);
}

function formatSubagentTooltip(run: SubagentRun, tokens: boolean): string {
	const title = run.description || run.agent || run.id;
	const lines = [title];
	const meta = [run.agent ? `角色：${run.agent}` : null, `状态：${STATUS_LABEL[run.status]}`]
		.filter(Boolean)
		.join(" · ");
	if (meta) lines.push(meta);
	const stats = [
		typeof run.toolCount === "number" && run.toolCount > 0 ? `${run.toolCount} 工具` : null,
		tokens && typeof run.tokens === "number" && run.tokens > 0 ? `${run.tokens.toLocaleString()} tokens` : null,
	]
		.filter(Boolean)
		.join(" · ");
	if (stats) lines.push(stats);
	lines.push(`ID：${run.id}`);
	return lines.join("\n");
}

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
	onDirectories,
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
	onDirectories?: () => void;
	onToggleTheme: () => void;
}) {
	const tablistRef = useRef<HTMLDivElement | null>(null);
	const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
	const pagerSlotElRef = useRef<HTMLDivElement | null>(null);
	const [overflow, setOverflow] = useState({ left: false, right: false });
	const [hasPagerContent, setHasPagerContent] = useState(false);

	const hasSubagents = subagents.length > 0;
	const activeSubagent = activeSubagentId
		? subagents.find((run) => run.id === activeSubagentId) ?? null
		: null;

	const handlePagerSlotRef = useCallback(
		(node: HTMLDivElement | null) => {
			pagerSlotElRef.current = node;
			onPagerSlot?.(node);
			setHasPagerContent(Boolean(node && node.childElementCount > 0));
		},
		[onPagerSlot],
	);

	useEffect(() => {
		const node = pagerSlotElRef.current;
		if (!node) {
			setHasPagerContent(false);
			return;
		}
		const sync = () => setHasPagerContent(node.childElementCount > 0);
		sync();
		const observer = new MutationObserver(sync);
		observer.observe(node, { childList: true });
		return () => observer.disconnect();
	}, [showPagerSlot, activeSubagentId]);

	const updateOverflow = useCallback(() => {
		const el = tablistRef.current;
		if (!el) return;
		const left = el.scrollLeft > 2;
		const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
		setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
	}, []);

	useEffect(() => {
		const el = tablistRef.current;
		if (!el) return;
		updateOverflow();
		const observer = new ResizeObserver(updateOverflow);
		observer.observe(el);
		el.addEventListener("scroll", updateOverflow, { passive: true });
		return () => {
			observer.disconnect();
			el.removeEventListener("scroll", updateOverflow);
		};
	}, [subagents.length, showPagerSlot, updateOverflow]);

	useEffect(() => {
		const key = activeSubagentId ?? "__main__";
		const node = tabRefs.current.get(key);
		if (node && typeof node.scrollIntoView === "function") {
			node.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" });
		}
		updateOverflow();
	}, [activeSubagentId, subagents.length, updateOverflow]);

	const scrollTabsBy = (delta: number) => {
		const el = tablistRef.current;
		if (!el) return;
		el.scrollBy({ left: delta, behavior: "smooth" });
	};

	const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const ids: Array<string | null> = [null, ...subagents.map((run) => run.id)];
		if (ids.length <= 1) return;
		const currentIndex = Math.max(0, ids.indexOf(activeSubagentId));
		let nextIndex = -1;
		if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % ids.length;
		else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + ids.length) % ids.length;
		else if (event.key === "Home") nextIndex = 0;
		else if (event.key === "End") nextIndex = ids.length - 1;
		if (nextIndex < 0) return;
		event.preventDefault();
		const nextId = ids[nextIndex] ?? null;
		onSelectSubagent(nextId);
		const key = nextId ?? "__main__";
		tabRefs.current.get(key)?.focus();
	};

	const setTabRef = (key: string) => (node: HTMLButtonElement | null) => {
		if (node) tabRefs.current.set(key, node);
		else tabRefs.current.delete(key);
	};

	const { tokens } = usePreferences();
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

	const tabMask = overflow.left && overflow.right
		? "linear-gradient(to right, transparent 0%, black 18px, black calc(100% - 18px), transparent 100%)"
		: overflow.left
			? "linear-gradient(to right, transparent 0%, black 18px, black 100%)"
			: overflow.right
				? "linear-gradient(to right, black 0%, black calc(100% - 18px), transparent 100%)"
				: undefined;

	const runningCount = subagents.filter((run) => run.status === "running").length;
	const mainTabActive = activeSubagentId === null;

	return (
		<header data-slot="workspace-header" className="clearlooks-chrome bg-background/95 flex h-11 shrink-0 items-center gap-1.5 border-b px-2 md:px-3">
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

			<div
				data-slot="session-tabs"
				className={`relative flex min-w-0 items-center gap-0.5 ${showPagerSlot && hasPagerContent ? (hasSubagents ? "shrink max-w-[46%] sm:max-w-[46%] lg:max-w-[44%]" : "shrink-0") : "flex-1"}`}
			>
				{overflow.left && (
					<button
						type="button"
						onClick={() => scrollTabsBy(-160)}
						aria-label="向左滚动标签页"
						className="clearlooks-btn text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center"
					>
						<ChevronLeftIcon className="size-3.5" />
					</button>
				)}
				<div
					ref={tablistRef}
					role="tablist"
					aria-label="会话与子代理标签页"
					onKeyDown={handleTabKeyDown}
					style={tabMask ? { maskImage: tabMask, WebkitMaskImage: tabMask } : undefined}
					className="flex min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden py-0.5 touch-pan-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
				>
					<button
						ref={setTabRef("__main__")}
						type="button"
						role="tab"
						aria-label="主会话"
						aria-selected={mainTabActive}
						tabIndex={mainTabActive ? 0 : -1}
						data-tab-active={mainTabActive ? "true" : undefined}
						onClick={() => onSelectSubagent(null)}
						className={`relative flex h-7 shrink-0 items-center gap-1.5 rounded-[6px] px-2.5 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-background ${
							mainTabActive
								? "clearlooks-btn text-foreground font-medium"
								: "text-muted-foreground hover:bg-card/55 hover:text-foreground border border-transparent bg-transparent"
						}`}
					>
						<MessageSquareTextIcon className="size-3.5 shrink-0 opacity-85" />
						<span className={`whitespace-nowrap ${showPagerSlot && hasPagerContent && hasSubagents ? "hidden sm:inline" : ""}`}>主会话</span>
						{runningCount > 0 && !mainTabActive && (
							<span className="sr-only">（有子代理运行中）</span>
						)}
						{mainTabActive && (
							<span aria-hidden="true" className="pointer-events-none absolute right-2 bottom-0.5 left-2 h-[2px] rounded-full bg-[var(--brand)]" />
						)}
					</button>
					{subagents.map((run) => {
						const active = activeSubagentId === run.id;
						const tone = statusTone(run.status);
						const Icon = roleIcon(run.agent);
						const label = run.description || run.agent || run.id;
						const tooltipText = formatSubagentTooltip(run, tokens);
						return (
							<Tooltip key={run.id}>
								<TooltipTrigger asChild>
									<button
										ref={setTabRef(run.id)}
										type="button"
										role="tab"
										aria-selected={active}
										tabIndex={active ? 0 : -1}
										data-tab-active={active ? "true" : undefined}
										data-subagent-status={run.status}
										onClick={() => onSelectSubagent(run.id)}
										className={`relative flex h-7 max-w-[11.5rem] shrink-0 items-center gap-1.5 rounded-[6px] px-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-background ${
											active
												? "clearlooks-btn text-foreground font-medium"
												: "text-muted-foreground hover:bg-card/55 hover:text-foreground border border-transparent bg-transparent"
										}`}
									>
										{run.status === "running" ? (
											<Loader2Icon
												className="size-3 shrink-0 animate-spin"
												aria-label="运行中"
											/>
										) : (
											<span
												data-tone={tone}
												className="bot-dot size-1.5 shrink-0 rounded-full"
												aria-hidden="true"
											/>
										)}
										<Icon className="size-3 shrink-0 opacity-75" aria-hidden="true" />
										<span className="truncate">{label}</span>
										{active && (
											<span aria-hidden="true" className="pointer-events-none absolute right-2 bottom-0.5 left-2 h-[2px] rounded-full bg-[var(--brand)]" />
										)}
									</button>
								</TooltipTrigger>
								<TooltipContent className="max-w-xs whitespace-pre-line text-xs">
									{tooltipText}
								</TooltipContent>
							</Tooltip>
						);
					})}
				</div>
				{overflow.right && (
					<button
						type="button"
						onClick={() => scrollTabsBy(160)}
						aria-label="向右滚动标签页"
						className="clearlooks-btn text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center"
					>
						<ChevronRightIcon className="size-3.5" />
					</button>
				)}
			</div>

			{showPagerSlot && (
				<div
					data-slot="turn-pager-slot"
					ref={handlePagerSlotRef}
					className={`relative flex items-center ${hasPagerContent ? "min-w-[4rem] flex-1 sm:min-w-[8rem]" : "hidden"}`}
				/>
			)}

			<div className="ml-auto flex shrink-0 items-center gap-1.5">
				{activeSubagent ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<div
								className="flex cursor-default items-center gap-1.5 rounded px-1 text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-background"
								tabIndex={0}
								aria-label={formatSubagentTooltip(activeSubagent, tokens)}
							>
								<span
									data-tone={statusTone(activeSubagent.status)}
									className="tool-chip inline-flex shrink-0 items-center gap-1"
								>
									{activeSubagent.status === "running" ? (
										<Loader2Icon className="size-2.5 animate-spin" aria-hidden="true" />
									) : (
										<span
											data-tone={statusTone(activeSubagent.status)}
											className="bot-dot size-1.5 rounded-full"
											aria-hidden="true"
										/>
									)}
									<span className="hidden sm:inline">
										{activeSubagent.agent
											? `${activeSubagent.agent} · ${STATUS_LABEL[activeSubagent.status]}`
											: STATUS_LABEL[activeSubagent.status]}
									</span>
									<span className="sr-only sm:hidden">
										{activeSubagent.agent
											? `${activeSubagent.agent} · ${STATUS_LABEL[activeSubagent.status]}`
											: STATUS_LABEL[activeSubagent.status]}
									</span>
								</span>
								{typeof activeSubagent.toolCount === "number" && activeSubagent.toolCount > 0 && (
									<span className="text-muted-foreground hidden shrink-0 tabular-nums lg:inline">
										{activeSubagent.toolCount} 工具
									</span>
								)}
								{tokens && typeof activeSubagent.tokens === "number" && activeSubagent.tokens > 0 && (
									<span className="text-muted-foreground hidden shrink-0 tabular-nums sm:inline">
										{formatCompactTokens(activeSubagent.tokens)} tokens
									</span>
								)}
							</div>
						</TooltipTrigger>
						<TooltipContent className="max-w-xs whitespace-pre-line text-xs">
							{formatSubagentTooltip(activeSubagent, tokens)}
						</TooltipContent>
					</Tooltip>
				) : (
					<>
						{planBadge && <span className="tool-chip hidden shrink-0 xl:inline-flex">{planBadge}</span>}
						{goalBadge && <span className="tool-chip hidden shrink-0 xl:inline-flex">{goalBadge}</span>}
						{loopBadge && <span className="tool-chip hidden shrink-0 xl:inline-flex">{loopBadge}</span>}
						{tokens && <Tooltip>
							<TooltipTrigger asChild>
								<div className={`${percentKnown ? "flex" : "hidden sm:flex"} cursor-default items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] focus-visible:ring-offset-1 focus-visible:ring-offset-background`} tabIndex={0} aria-label={usageTooltipText}>
									{percentKnown && <span className="text-muted-foreground shrink-0 text-[10px] font-medium tabular-nums sm:hidden" style={compactUsageStyle} aria-hidden="true">{usage.percent}%</span>}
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
						</Tooltip>}
					</>
				)}
				{onDirectories && <button type="button" className="clearlooks-btn inline-flex h-8 shrink-0 items-center justify-center gap-1 px-1.5 text-xs"
					onClick={onDirectories} title="管理当前对话的附加目录" aria-label="会话目录">
					<FolderOpenIcon className="size-4" /><span className="hidden sm:inline">会话目录</span><span className="sm:hidden">目录</span>
				</button>}
				<KeyboardShortcuts />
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
