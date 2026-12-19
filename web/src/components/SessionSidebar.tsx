import { useEffect, useMemo, useRef, useState } from "react";
import {
	GitForkIcon,
	Loader2Icon,
	PanelLeftCloseIcon,
	PlusIcon,
	RefreshCwIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "@herd/deer-flow-ui/ui/sheet";
import { modelNickname } from "../lib/model-display";
import { resolveSidebarRowState } from "../lib/shell-view";
import type { ConnectionState } from "../protocol/client";
import type { SessionSummary, WebState } from "../protocol/types";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function CloseInstanceButton({ sessionId }: { sessionId: string }) {
	const [confirming, setConfirming] = useState(false);
	const [closing, setClosing] = useState(false);
	const wrapRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		if (!confirming) return;
		const onPointerDown = (event: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
				setConfirming(false);
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setConfirming(false);
		};
		const onBlur = () => setConfirming(false);
		window.addEventListener("mousedown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("mousedown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("blur", onBlur);
		};
	}, [confirming]);

	const close = () => {
		if (closing) return;
		setClosing(true);
		window.dispatchEvent(new CustomEvent("omp-ui:close-instance", { detail: sessionId }));
		window.setTimeout(() => {
			setClosing(false);
			setConfirming(false);
		}, 8000);
	};

	return (
		<div
			ref={wrapRef}
			data-slot="sidebar-close-slice"
			data-confirming={confirming ? "true" : "false"}
			className="clearlooks-close-wrap"
		>
			<button
				type="button"
				disabled={closing}
				data-tone="red"
				aria-label={closing ? "关闭中" : confirming ? "确认关闭此会话" : "关闭此会话"}
				title={confirming ? "再次点击确认关闭（点别处取消）" : "关闭此会话（主进程会保持运行）"}
				onClick={(event) => {
					event.stopPropagation();
					if (closing) return;
					if (!confirming) {
						setConfirming(true);
					} else {
						close();
					}
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
				}}
				className="clearlooks-close-slice bot-surface"
			>
				{closing ? (
					<Loader2Icon className="size-3.5 animate-spin" />
				) : confirming ? (
					<span className="inline-flex items-center gap-1">
						<XIcon className="size-3.5 shrink-0" />
						<span>确认关闭</span>
					</span>
				) : (
					<XIcon className="size-4 shrink-0" />
				)}
			</button>
			<span aria-hidden="true" className="clearlooks-close-slash" />
		</div>
	);
}

function QuitManagerButton({ liveCount, onQuit }: { liveCount: number; onQuit: () => void }) {
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [quitting, setQuitting] = useState(false);

	useEffect(() => {
		if (!confirmOpen || quitting) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setConfirmOpen(false);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [confirmOpen, quitting]);

	const confirmQuit = () => {
		if (quitting) return;
		setQuitting(true);
		onQuit();
		window.setTimeout(() => {
			setQuitting(false);
			setConfirmOpen(false);
		}, 8000);
	};

	return (
		<>
			<button
				type="button"
				className="clearlooks-btn inline-flex size-7 items-center justify-center hover:text-[var(--bot-red-fg)]"
				onClick={() => setConfirmOpen(true)}
				disabled={quitting}
				aria-label="全部关闭并退出主进程"
				title="关闭全部会话并退出 Herdchestra"
			>
				{quitting ? <Loader2Icon className="size-3.5 animate-spin" /> : <XIcon className="size-3.5" />}
			</button>
			{confirmOpen && (
				<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
					<button
						type="button"
						aria-label="取消退出"
						tabIndex={-1}
						className="fixed inset-0 cursor-default"
						onClick={() => {
							if (!quitting) setConfirmOpen(false);
						}}
					/>
					<div
						role="alertdialog"
						aria-modal="true"
						aria-labelledby="quit-manager-title"
						aria-describedby="quit-manager-desc"
						className="clearlooks-frame relative z-10 w-[min(24rem,92vw)] overflow-hidden"
					>
						<div className="clearlooks-bar flex items-center gap-2 border-b px-4 py-2.5">
							<h2 id="quit-manager-title" className="text-sm font-semibold tracking-tight">
								退出 Herdchestra
							</h2>
						</div>
						<div className="clearlooks-well p-4">
							<p id="quit-manager-desc" className="text-muted-foreground text-sm">
								{liveCount > 0
									? `将关闭全部 ${liveCount} 个运行中的 omp 会话并退出主进程。`
									: "当前没有运行中的 omp 会话，将退出主进程。"}
							</p>
							<div className="mt-4 flex items-center justify-end gap-2">
								<button
									type="button"
									className="clearlooks-btn h-8 px-3 text-xs font-medium"
									disabled={quitting}
									onClick={() => setConfirmOpen(false)}
								>
									取消
								</button>
								<button
									type="button"
									data-tone="red"
									className="clearlooks-btn bot-surface h-8 px-3 text-xs font-medium disabled:opacity-60"
									disabled={quitting}
									onClick={confirmQuit}
								>
									{quitting ? "正在退出…" : "确认退出"}
								</button>
							</div>
						</div>
					</div>
				</div>
			)}
		</>
	);
}

function formatStamp(value: string | null | undefined): string {
	if (!value) return "";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${WEEKDAYS[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function dirLabel(cwd: string | null | undefined): string {
	if (!cwd) return "";
	const parts = cwd.split("/").filter(Boolean);
	return parts[parts.length - 1] ?? cwd;
}

/**
 * Full project directory for display, elided in the middle only when it cannot
 * fit: `/Users/me/IdeaProject/app` stays intact, deep paths keep the trailing
 * segments that actually distinguish two projects.
 */
function shortenPath(cwd: string | null | undefined, max = 40): string {
	if (!cwd) return "";
	if (cwd.length <= max) return cwd;
	const parts = cwd.split("/").filter(Boolean);
	if (parts.length <= 1) return cwd;
	for (let keep = Math.min(3, parts.length); keep >= 1; keep -= 1) {
		const short = `…/${parts.slice(-keep).join("/")}`;
		if (short.length <= max || keep === 1) return short;
	}
	return cwd;
}

function modelTone(label: string): string {
	const key = label.toLowerCase();
	if (key.includes("claude") || key.includes("sonnet") || key.includes("opus")) {
		return "border-[var(--bot-orange-border)] bg-[var(--bot-orange-bg)] text-[var(--bot-orange-fg)]";
	}
	if (key.includes("gpt") || key.includes("openai")) {
		return "border-[var(--bot-green-border)] bg-[var(--bot-green-bg)] text-[var(--bot-green-fg)]";
	}
	if (key.includes("deepseek") || key.includes("muse") || key.includes("gemini")) {
		return "border-[var(--bot-yellow-border)] bg-[var(--bot-yellow-bg)] text-[var(--bot-yellow-fg)]";
	}
	return "border-[var(--border-soft)] bg-card text-muted-foreground";
}

type SidebarProps = {
	state: WebState;
	connection?: ConnectionState;
	liveIds?: string[];
	startingInstances?: { instanceId: string; title?: string | null; cwd?: string | null }[];
	availableCwds?: string[];
	onOpen: (id: string) => void;
	onNew?: (cwd?: string) => void;
	onRefresh?: () => void;
	onClose?: () => void;
	onCollapse?: () => void;
	onQuit?: () => void;
	refreshing?: boolean;
	catalogStale?: boolean;
};

export function SessionSidebarContent({
	state,
	connection = "connected",
	onOpen,
	onRefresh,
	onNew,
	onClose,
	onCollapse,
	onQuit,
	refreshing,
	catalogStale,
	liveIds = [],
	startingInstances = [],
	availableCwds = [],
}: SidebarProps) {
	const [query, setQuery] = useState("");
	const [dirMenuOpen, setDirMenuOpen] = useState(false);
	const liveId = state.liveSession.session?.id ?? null;

	useEffect(() => {
		if (!dirMenuOpen) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setDirMenuOpen(false);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [dirMenuOpen]);

	const sessions = useMemo(() => {
		const seen = new Set<string>();
		const list: SessionSummary[] = [];
		const live = state.liveSession.session;
		if (live?.id) {
			list.push(live);
			seen.add(live.id);
		}
		for (const session of state.sessions) {
			if (!session.id || seen.has(session.id)) continue;
			seen.add(session.id);
			list.push(session);
		}
		return list;
	}, [state.liveSession.session, state.sessions]);

	const q = query.trim().toLowerCase();
	const matches = (title?: string | null, id?: string, cwd?: string | null) => {
		if (!q) return true;
		return `${title ?? ""} ${id ?? ""} ${cwd ?? ""}`.toLowerCase().includes(q);
	};
	const filtered = sessions.filter((session) => matches(session.title, session.id, session.cwd));
	const uniqueCwds = Array.from(new Set(availableCwds.filter(Boolean)));
	const startNewSession = () => {
		if (!onNew) return;
		if (uniqueCwds.length <= 1) onNew(uniqueCwds[0]);
		else setDirMenuOpen((open) => !open);
	};

	return (
		<div className="bg-sidebar text-sidebar-foreground flex h-full min-h-0 flex-col">
			<div className="clearlooks-chrome border-border flex items-center gap-1 border-b px-3 py-2">
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					<span aria-hidden className="shrink-0 text-sm leading-none">
						🐘
					</span>
					<span className="truncate text-sm font-semibold tracking-tight">Herdchestra</span>
					{state.streaming && <Loader2Icon className="text-brand size-3 animate-spin" />}
				</div>
				{onNew && (
					<div className="relative">
						<button
							type="button"
							className="clearlooks-btn inline-flex size-7 items-center justify-center"
							onClick={startNewSession}
							aria-label="新建会话"
							aria-haspopup={uniqueCwds.length > 1 ? "menu" : undefined}
							aria-expanded={uniqueCwds.length > 1 ? dirMenuOpen : undefined}
							title={
								uniqueCwds.length > 1
									? "选择项目目录后新建会话"
									: "在当前项目新建会话"
							}
						>
							<PlusIcon className="size-3.5" />
						</button>
						{dirMenuOpen && uniqueCwds.length > 1 && (
							<>
								<button
									type="button"
									aria-label="关闭目录选择"
									tabIndex={-1}
									className="fixed inset-0 z-40 cursor-default"
									onClick={() => setDirMenuOpen(false)}
								/>
								<div
									role="menu"
									aria-label="选择项目目录"
									className="clearlooks-frame absolute top-full right-0 z-50 mt-1 w-64 overflow-hidden p-1"
								>
									<p className="text-muted-foreground px-2 py-1 text-[10px] font-medium">
										在哪个项目下新建会话
									</p>
									{uniqueCwds.map((cwd) => (
										<button
											key={cwd}
											type="button"
											role="menuitem"
											title={cwd}
											onClick={() => {
												setDirMenuOpen(false);
												onNew(cwd);
											}}
											className="hover:bg-accent hover:text-accent-foreground flex w-full flex-col items-start gap-0.5 rounded px-2 py-1.5 text-left"
										>
											<span className="text-foreground w-full truncate text-xs font-medium">
												{dirLabel(cwd)}
											</span>
											<span className="text-muted-foreground w-full truncate font-mono text-[10px]">
												{cwd}
											</span>
										</button>
									))}
								</div>
							</>
						)}
					</div>
				)}
				{onRefresh && (
					<button
						type="button"
						className="clearlooks-btn inline-flex size-7 items-center justify-center disabled:opacity-50"
						onClick={onRefresh}
						disabled={refreshing}
						aria-label="刷新会话"
						title="刷新全机会话"
					>
						{refreshing ? (
							<Loader2Icon className="size-3.5 animate-spin" />
						) : (
							<RefreshCwIcon className="size-3.5" />
						)}
					</button>
				)}
				{onCollapse && (
					<button
						type="button"
						className="clearlooks-btn inline-flex size-7 items-center justify-center"
						onClick={onCollapse}
						aria-label="收起侧边栏"
						title="收起侧边栏"
					>
						<PanelLeftCloseIcon className="size-3.5" />
					</button>
				)}
				{onQuit && <QuitManagerButton liveCount={liveIds.length} onQuit={onQuit} />}
				{onClose && (
					<button
						type="button"
						className="clearlooks-btn inline-flex size-7 items-center justify-center"
						onClick={onClose}
						aria-label="关闭会话列表"
					>
						<XIcon className="size-3.5" />
					</button>
				)}
			</div>

			<div className="relative px-2.5 py-2">
				<SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-5 size-3.5 -translate-y-1/2" />
				<input
					type="search"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder="过滤会话或目录…"
					className="clearlooks-input text-foreground h-8 w-full pr-2.5 pl-8 text-xs outline-none"
				/>
			</div>

			{catalogStale && (
				<div
					role="status"
					data-tone="red"
					className="clearlooks-subframe bot-surface mx-2.5 mb-2 flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
				>
					<span className="min-w-0 truncate">目录已过期，列表可能不是最新</span>
					{onRefresh && (
						<button
							type="button"
							onClick={onRefresh}
							className="clearlooks-btn shrink-0 px-2 py-0.5 text-[11px] font-medium"
						>
							重试
						</button>
					)}
				</div>
			)}

			<div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3 [scrollbar-gutter:stable]">
				{(() => {
					const starting = startingInstances.filter((instance) =>
						matches(instance.title, instance.instanceId, instance.cwd),
					);
					const liveSessions = filtered.filter(
						(session) => session.id === liveId || liveIds.includes(session.id),
					);
					const recentSessions = filtered.filter(
						(session) => !(session.id === liveId || liveIds.includes(session.id)),
					);
					const hasPendingInteraction = state.openInteractions.length > 0;
					const hasError = Object.keys(state.interactionErrors).length > 0;
					const hasFailedSubagent = state.subagents.some((run) => run.status === "failed");

					const renderSession = (session: SessionSummary, isLive: boolean) => {
						const active = session.id === liveId;
						const activeModel = state.model ?? state.meta.model;
						const modelLabel = active ? modelNickname(activeModel, state.models) : "";
						const stamp = formatStamp(session.modified);
						const day = stamp.split(" ").slice(0, 2).join(" ");
						const meta = day;
						const rowState = resolveSidebarRowState({
							isLive,
							isActive: active,
							connection,
							activeHasPendingInteraction: hasPendingInteraction,
							activeHasError: hasError,
							activeHasFailedSubagent: hasFailedSubagent,
						});
						const tone = rowState.tone;
						const statusTag = rowState.statusTag;
						const showShortId =
							q !== "" &&
							session.id.toLowerCase().includes(q) &&
							!(session.title ?? "").toLowerCase().includes(q);
						return (
							<div
								key={session.id}
								role="button"
								tabIndex={0}
								data-session-tone={tone}
								data-tone={tone}
								data-interactive="true"
								onClick={() => onOpen(session.id)}
								onKeyDown={(event) => {
									if (event.key !== "Enter" && event.key !== " ") return;
									event.preventDefault();
									onOpen(session.id);
								}}
								title={`${session.title || "未命名会话"}\n${stamp}${session.cwd ? ` · ${session.cwd}` : ""}\nID：${session.id}`}
								className={`clearlooks-subframe bot-surface group relative flex w-full cursor-pointer items-stretch overflow-hidden text-left ${
									isLive ? "py-2 pr-11 pl-3" : "px-3 py-2"
								} ${
									active
										? "ring-brand/45 ring-2"
										: "opacity-92 hover:opacity-100"
								}`}
							>
								<span className="min-w-0 flex-1">
									<span className="flex items-center gap-1.5">
										<span
											data-tone={tone}
											className={`bot-dot size-1.5 shrink-0 rounded-full ${
												active && state.streaming ? "animate-pulse" : ""
											}`}
										/>
										<span className="text-foreground min-w-0 flex-1 truncate text-[13px] leading-snug font-medium">
											{session.title || "未命名会话"}
										</span>
										{statusTag && (
											<span className="shrink-0 text-[10px] font-medium opacity-85">
												{statusTag}
											</span>
										)}
									</span>
									<span className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px]">
										{showShortId && (
											<span
												title={session.id}
												className="shrink-0 font-mono text-[10px] opacity-70"
											>
												{session.id.slice(0, 8)}
											</span>
										)}
										<span className="min-w-0 flex-1 truncate">{meta || "无日期"}</span>
										{typeof session.subagentCount === "number" && session.subagentCount > 0 && (
											<span
												title={`包含 ${session.subagentCount} 个子代理`}
												className="border-border bg-card/65 text-muted-foreground inline-flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 py-px text-[9px] tabular-nums"
											>
												<GitForkIcon className="size-2.5" />
												{session.subagentCount}
											</span>
										)}
										{modelLabel && (
											<span
												title={modelLabel}
												className={`inline-flex max-w-full shrink-0 items-center rounded-full border px-1.5 py-px text-[9px] ${modelTone(modelLabel)}`}
											>
												<span className="truncate">{modelLabel}</span>
											</span>
										)}
									</span>
									{session.cwd && (
										<span
											className="text-muted-foreground/85 mt-0.5 block min-w-0 truncate font-mono text-[10px]"
											title={session.cwd}
										>
											{shortenPath(session.cwd)}
										</span>
									)}
								</span>
								{isLive && <CloseInstanceButton sessionId={session.id} />}
							</div>
						);
					};

						if (!starting.length && !liveSessions.length && !recentSessions.length) {
							if (q === "") {
								return (
									<div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
										<p className="text-muted-foreground text-xs">还没有会话</p>
										{onNew ? (
											<button
												type="button"
												className="clearlooks-btn h-7 px-3 text-xs font-medium"
												onClick={startNewSession}
												title={
													uniqueCwds.length > 1
														? "选择项目目录后新建会话"
														: "在当前项目新建会话"
												}
											>
												新建会话
											</button>
										) : (
											<p className="text-muted-foreground text-[11px]">
												在终端启动一个 Herdchestra 会话后，这里会列出会话。
											</p>
										)}
									</div>
								);
							}
							return (
								<div className="flex flex-col items-center gap-2 px-3 py-8 text-center">
									<p className="text-muted-foreground text-xs">没有匹配的会话</p>
									<button
										type="button"
										className="clearlooks-btn h-7 px-3 text-xs font-medium"
										onClick={() => setQuery("")}
									>
										清除筛选
									</button>
								</div>
							);
						}

						const runningGroupLabel =
							starting.length > 0 && liveSessions.length === 0
								? "启动中"
								: starting.length === 0 && liveSessions.length > 0
									? "运行中"
									: "运行中与启动中";

						return (
							<>
								{(starting.length > 0 || liveSessions.length > 0) && (
									<p className="text-muted-foreground/80 px-2 pt-2 pb-1 text-[11px] font-medium">
										{runningGroupLabel}
									</p>
								)}
							<div className="space-y-1.5">
								{starting.map((instance) => (
									<div
										key={instance.instanceId}
										data-session-tone="orange"
										data-tone="orange"
										className="clearlooks-subframe bot-surface flex items-center gap-2 px-3 py-2 text-[13px]"
										aria-disabled="true"
									>
										<Loader2Icon className="size-3.5 shrink-0 animate-spin" />
										<span className="text-foreground min-w-0 flex-1 truncate">
											{instance.title || dirLabel(instance.cwd) || instance.instanceId}
										</span>
										<span className="shrink-0 text-[10px] font-medium">启动中</span>
									</div>
								))}
								{liveSessions.map((session) => renderSession(session, true))}
							</div>
							{recentSessions.length > 0 && (
								<p className="text-muted-foreground/80 px-2 pt-4 pb-1 text-[11px] font-medium">
									最近
								</p>
							)}
							<div className="space-y-1.5">
								{recentSessions.map((session) => renderSession(session, false))}
							</div>
						</>
					);
				})()}
			</div>

		</div>
	);
}

export function SessionSidebar({
	open,
	...props
}: SidebarProps & { open: boolean }) {
	if (!open) return null;
	return (
		<aside className="bg-sidebar hidden w-72 shrink-0 border-r md:flex md:flex-col">
			<SessionSidebarContent {...props} />
		</aside>
	);
}

export function SessionSidebarSheet({
	open,
	onOpenChange,
	...props
}: SidebarProps & {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent
				side="left"
				className="bg-sidebar w-72 p-0 sm:max-w-[288px] [&>button:last-child]:hidden"
			>
				<SheetTitle className="sr-only">会话列表</SheetTitle>
				<SheetDescription className="sr-only">
					本机运行中的会话与历史会话
				</SheetDescription>
				<SessionSidebarContent
					{...props}
					onOpen={(id) => {
						props.onOpen(id);
						onOpenChange(false);
					}}
					onClose={() => onOpenChange(false)}
					onCollapse={undefined}
				/>
			</SheetContent>
		</Sheet>
	);
}
