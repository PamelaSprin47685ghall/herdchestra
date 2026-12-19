import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
	ChevronDownIcon,
	FileDiffIcon,
	FolderIcon,
	GitForkIcon,
	Loader2Icon,
	MoonIcon,
	PanelLeftIcon,
	PanelLeftOpenIcon,
	SunIcon,
} from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@herd/deer-flow-ui/ui/tooltip";
import type { ConnectionState } from "../protocol/client";
import { selectModeStatus, selectUsage } from "../protocol/store";
import type { WebState } from "../protocol/types";
import { describeClientError, formatContextTooltip, formatModeBadge, splitAbsolutePath } from "../lib/shell-view";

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
	candidateCwds = [],
	onMenu,
	onToggleSidebar,
	onToggleTheme,
	onToggleChanges,
	onMoveDirectory,
}: {
	state: WebState;
	connection: ConnectionState;
	theme: "dark" | "light";
	sidebarOpen: boolean;
	changesOpen: boolean;
	changedCount: number;
	runningSubagents: number;
	candidateCwds?: string[];
	onMenu: () => void;
	onToggleSidebar: () => void;
	onToggleTheme: () => void;
	onToggleChanges: () => void;
	onMoveDirectory?: (targetCwd: string) => Promise<void>;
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
	const pathParts = splitAbsolutePath(cwd);
	const [pathOpen, setPathOpen] = useState(false);
	const [pathDraft, setPathDraft] = useState("");
	const [pathError, setPathError] = useState<string | null>(null);
	const [moving, setMoving] = useState(false);
	const pathWrapRef = useRef<HTMLDivElement | null>(null);
	const pathInputRef = useRef<HTMLInputElement | null>(null);
	const connected = connection === "connected";
	const canMove = Boolean(onMoveDirectory);

	useEffect(() => {
		if (!pathOpen) return;
		setPathDraft(pathParts.full);
		setPathError(null);
		const frame = window.requestAnimationFrame(() => {
			pathInputRef.current?.focus();
			pathInputRef.current?.select();
		});
		const onPointerDown = (event: MouseEvent) => {
			if (pathWrapRef.current && !pathWrapRef.current.contains(event.target as Node)) {
				setPathOpen(false);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setPathOpen(false);
		};
		window.addEventListener("mousedown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.cancelAnimationFrame(frame);
			window.removeEventListener("mousedown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [pathOpen, pathParts.full]);

	const submitMove = async (rawTarget: string) => {
		if (!onMoveDirectory || moving) return;
		const target = rawTarget.trim();
		if (!target) {
			setPathError("请输入要切换的目录路径。");
			return;
		}
		if (!connected) {
			setPathError("当前未连接，暂无法切换目录。");
			return;
		}
		if (target === pathParts.full) {
			setPathOpen(false);
			return;
		}
		setMoving(true);
		setPathError(null);
		try {
			await onMoveDirectory(target);
			setPathOpen(false);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error ?? "");
			setPathError(describeClientError(null, message));
		} finally {
			setMoving(false);
		}
	};

	const handleMoveForm = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		void submitMove(pathDraft);
	};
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
			<div className="flex min-w-0 flex-1 items-center gap-1.5">
				{pathParts.full && (
					<div ref={pathWrapRef} className="relative flex min-w-0 items-center">
						{canMove ? (
							<button
								type="button"
								aria-haspopup="dialog"
								aria-expanded={pathOpen}
								aria-label={`当前目录：${pathParts.full}，点击切换工作目录`}
								title={`${pathParts.full}\n点击切换工作目录（/move）`}
								onClick={() => setPathOpen((open) => !open)}
								className="group hover:bg-accent/70 focus-visible:ring-[var(--brand)] flex max-w-full min-w-0 items-center rounded px-1.5 py-0.5 text-left font-mono text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-background"
							>
								{pathParts.parent && (
									<span className="text-muted-foreground min-w-0 truncate font-normal">
										{pathParts.parent}
									</span>
								)}
								<span className="text-foreground max-w-[65%] shrink-0 truncate font-medium">
									{pathParts.base}
								</span>
								<ChevronDownIcon
									className={`text-muted-foreground ml-1 size-3 shrink-0 transition-all ${
										pathOpen ? "rotate-180 opacity-85" : "opacity-45 group-hover:opacity-85"
									}`}
								/>
							</button>
						) : (
							<span className="flex max-w-full min-w-0 items-center px-1 py-0.5 font-mono text-xs" title={pathParts.full}>
								{pathParts.parent && (
									<span className="text-muted-foreground min-w-0 truncate font-normal">
										{pathParts.parent}
									</span>
								)}
								<span className="text-foreground max-w-[65%] shrink-0 truncate font-medium">
									{pathParts.base}
								</span>
							</span>
						)}
						{pathOpen && canMove && (
							<div
								role="dialog"
								aria-label="切换工作目录"
								className="clearlooks-frame absolute top-full left-0 z-50 mt-1.5 w-[min(28rem,calc(100vw-2rem))] overflow-hidden p-2.5"
							>
								<form onSubmit={handleMoveForm} className="space-y-2">
									<label htmlFor="header-move-cwd" className="text-muted-foreground flex items-center gap-1.5 text-[11px] font-medium">
										<FolderIcon className="size-3 shrink-0" />
										<span>切换工作目录</span>
									</label>
									<input
										id="header-move-cwd"
										ref={pathInputRef}
										type="text"
										value={pathDraft}
										disabled={moving}
										spellCheck={false}
										autoComplete="off"
										onChange={(event) => {
											setPathDraft(event.target.value);
											if (pathError) setPathError(null);
										}}
										placeholder="/path/to/project"
										aria-invalid={Boolean(pathError)}
										className="clearlooks-input text-foreground h-8 w-full px-2.5 font-mono text-xs outline-none disabled:opacity-60"
									/>
									{pathError && (
										<p role="alert" data-tone="red" className="clearlooks-subframe bot-surface px-2.5 py-1.5 text-[11px]">
											{pathError}
										</p>
									)}
									{!connected && !pathError && (
										<p className="text-muted-foreground text-[11px]">当前未连接，暂无法切换目录。</p>
									)}
									<div className="flex items-center justify-end gap-1.5">
										<button type="button" className="clearlooks-btn h-7 px-2.5 text-xs" disabled={moving} onClick={() => setPathOpen(false)}>取消</button>
										<button
											type="submit"
											data-primary="true"
											className="clearlooks-btn inline-flex h-7 items-center gap-1 px-3 text-xs font-medium disabled:opacity-50"
											disabled={moving || !connected || !pathDraft.trim() || pathDraft.trim() === pathParts.full}
										>
											{moving && <Loader2Icon className="size-3 animate-spin" />}
											<span>{moving ? "切换中…" : "切换"}</span>
										</button>
									</div>
								</form>
								{candidateCwds.length > 0 && (
									<div className="border-border mt-2.5 border-t pt-2">
										<p className="text-muted-foreground mb-1 px-1 text-[10px] font-medium">其他常用目录</p>
										<div className="max-h-40 space-y-0.5 overflow-y-auto">
											{candidateCwds.map((candidate) => {
												const item = splitAbsolutePath(candidate);
												return (
													<button
														key={candidate}
														type="button"
														disabled={moving || !connected}
														title={candidate}
														onClick={() => void submitMove(candidate)}
														className="hover:bg-accent hover:text-accent-foreground flex w-full flex-col items-start rounded px-2 py-1 text-left transition-colors disabled:opacity-50"
													>
														<span className="text-foreground w-full truncate text-xs font-medium">{item.base}</span>
														<span className="text-muted-foreground w-full truncate font-mono text-[10px]">{item.full}</span>
													</button>
												);
											})}
										</div>
									</div>
								)}
							</div>
						)}
					</div>
				)}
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
