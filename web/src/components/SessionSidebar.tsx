import { useEffect, useMemo, useRef, useState } from "react";
import {
	ChevronRightIcon,
	FolderIcon,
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
import { resolveSessionTone } from "../lib/botanical-tone";
import { filterProjectGroups, normalizeCwd, type ProjectGroup } from "../lib/projects";
import { ProjectPicker } from "./ProjectPicker";
import type { ConnectionState, DirectoryListing } from "../protocol/client";
import type { SessionSummary, WebState } from "../protocol/types";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const COLLAPSED_KEY = "herd.omp-ui.projects.collapsed";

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
				aria-label={closing ? "关闭中" : confirming ? "确认关闭此实例" : "关闭此实例"}
				title={confirming ? "再次点击确认关闭（点别处取消）" : "关闭此实例（最后一个实例会自动保活）"}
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

function formatStamp(value: string | number | null | undefined): string {
	if (value === null || value === undefined || value === "") return "";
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
	/** Sessions already folded into project directories, newest activity first. */
	projects?: ProjectGroup[];
	currentCwd?: string | null;
	onOpen: (id: string) => void;
	onNew?: (cwd?: string) => void;
	onListDirectories?: (path?: string) => Promise<DirectoryListing>;
	onRefresh?: () => void;
	onClose?: () => void;
	onCollapse?: () => void;
	refreshing?: boolean;
	catalogStale?: boolean;
};

function readCollapsed(): Record<string, boolean> {
	try {
		const raw = localStorage.getItem(COLLAPSED_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return {};
		const result: Record<string, boolean> = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (typeof value === "boolean") result[key] = value;
		}
		return result;
	} catch {
		return {};
	}
}

export function SessionSidebarContent({
	state,
	connection = "connected",
	onOpen,
	onRefresh,
	onNew,
	onListDirectories,
	onClose,
	onCollapse,
	refreshing,
	catalogStale,
	projects = [],
	currentCwd = null,
	liveIds = [],
	startingInstances = [],
}: SidebarProps) {
	const [query, setQuery] = useState("");
	const [pickerOpen, setPickerOpen] = useState(false);
	const [collapsed, setCollapsed] = useState<Record<string, boolean>>(readCollapsed);
	const liveId = state.liveSession.session?.id ?? null;

	useEffect(() => {
		if (!pickerOpen) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setPickerOpen(false);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [pickerOpen]);

	useEffect(() => {
		try {
			localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsed));
		} catch {
			// A browser that refuses storage simply loses the fold state.
		}
	}, [collapsed]);

	const searching = query.trim().length > 0;
	const groups = useMemo(
		() => filterProjectGroups(projects, query),
		[projects, query],
	);

	const isOpen = (group: ProjectGroup) => {
		if (searching) return true;
		const explicit = collapsed[group.cwd];
		if (typeof explicit === "boolean") return !explicit;
		return group.liveCount > 0;
	};

	const toggle = (group: ProjectGroup) => {
		const open = isOpen(group);
		setCollapsed((current) => ({ ...current, [group.cwd]: open }));
	};

	const matches = (title?: string | null, id?: string, cwd?: string | null) => {
		if (!searching) return true;
		const q = query.trim().toLowerCase();
		return `${title ?? ""} ${id ?? ""} ${cwd ?? ""}`.toLowerCase().includes(q);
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
							onClick={() => setPickerOpen((open) => !open)}
							aria-label="新建会话"
							aria-haspopup="dialog"
							aria-expanded={pickerOpen}
							title="选择项目后新建会话"
						>
							<PlusIcon className="size-3.5" />
						</button>
						{pickerOpen && (
							<>
								<button
									type="button"
									aria-label="关闭项目选择"
									tabIndex={-1}
									className="fixed inset-0 z-40 cursor-default"
									onClick={() => setPickerOpen(false)}
								/>
								<ProjectPicker
									projects={projects.map((group) => ({
										cwd: group.cwd,
										name: group.name,
										latest: group.latest,
										count: group.sessions.length,
									})).filter((project) => project.cwd !== "")}
									currentCwd={currentCwd}
									fetchDirs={onListDirectories ?? (async () => ({ ok: false, code: "unavailable" }))}
									onPick={(cwd) => onNew(cwd)}
									onClose={() => setPickerOpen(false)}
								/>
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
						const tone = resolveSessionTone({
							isLive,
							isActive: active,
							connection,
							hasPendingInteraction,
							hasError,
							hasFailedSubagent,
						});
						const statusTag =
							tone === "red"
								? "异常"
								: tone === "orange"
									? hasPendingInteraction
										? "待确认"
										: "需关注"
									: isLive
										? "live"
										: null;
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
								title={`${session.title || "未命名会话"}\n${stamp}${session.cwd ? ` · ${session.cwd}` : ""}`}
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
										<span className="min-w-0 flex-1 truncate">{meta || "无日期"}</span>
										{typeof session.subagentCount === "number" && session.subagentCount > 0 && (
											<span
												title={`包含 ${session.subagentCount} 个独立子会话`}
												className="border-border bg-card/65 text-muted-foreground inline-flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 py-px text-[9px] tabular-nums"
											>
												<GitForkIcon className="size-2.5" />
												{session.subagentCount}
											</span>
										)}
										{modelLabel && (
											<span
												className={`inline-flex max-w-full shrink-0 items-center rounded-full border px-1.5 py-px text-[9px] ${modelTone(modelLabel)}`}
											>
												<span className="truncate">{modelLabel}</span>
											</span>
										)}
									</span>
								</span>
								{isLive && <CloseInstanceButton sessionId={session.id} />}
							</div>
						);
					};

					if (!groups.length) {
						return (
							<p className="text-muted-foreground px-3 py-8 text-center text-xs">
								{projects.length === 0 ? "还没有项目，点击左上角 + 新建" : "没有匹配的会话"}
							</p>
						);
					}

					return (
						<div className="space-y-0.5">
							<div className="flex items-center justify-between px-1.5 pt-1 pb-1">
								<span className="text-muted-foreground/70 text-[11px] font-medium">项目</span>
								<span className="text-muted-foreground/50 text-[10px] tabular-nums">
									{projects.length}
								</span>
							</div>
							{groups.map((group) => {
								const open = isOpen(group);
								const starting = startingInstances.filter(
									(instance) =>
										normalizeCwd(instance.cwd) === group.cwd,
								).filter((instance) => matches(instance.title, instance.instanceId, instance.cwd));
								const count = group.sessions.length;
								return (
									<section key={group.cwd || "unassigned"} data-project={group.cwd}>
										<div className="group/proj flex items-center gap-0.5">
											<button
												type="button"
												aria-expanded={open}
												onClick={() => toggle(group)}
												title={group.cwd || "没有记录工作目录的会话"}
												className="hover:bg-accent/60 flex min-w-0 flex-1 items-center gap-1 rounded px-1.5 py-1 text-left"
											>
												<ChevronRightIcon
													className={`size-3 shrink-0 opacity-60 transition-transform ${open ? "rotate-90" : ""}`}
												/>
												<FolderIcon className="text-muted-foreground size-3.5 shrink-0" />
												<span className="text-foreground/85 min-w-0 flex-1 truncate text-[11px] font-medium">
													{group.name}
												</span>
												{group.liveCount > 0 && (
													<span
														data-tone="orange"
														className="bot-dot size-1.5 shrink-0 rounded-full"
													/>
												)}
												<span className="text-muted-foreground/60 shrink-0 text-[10px] tabular-nums">
													{count || starting.length || ""}
												</span>
											</button>
											{onNew && group.cwd && (
												<button
													type="button"
													title={`在 ${group.name} 新建会话`}
													aria-label={`在 ${group.name} 新建会话`}
													onClick={() => onNew(group.cwd)}
													className="clearlooks-btn inline-flex size-6 shrink-0 items-center justify-center opacity-0 group-hover/proj:opacity-100 focus-visible:opacity-100"
												>
													<PlusIcon className="size-3" />
												</button>
											)}
										</div>
										{open && (
											<div className="mt-1 space-y-1 pb-1 pl-2">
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
												{group.sessions.map((session) =>
													renderSession(
														session,
														session.id === liveId || liveIds.includes(session.id),
													),
												)}
												{!count && !starting.length && (
													<p className="text-muted-foreground/60 px-2 py-1 text-[10px]">
														暂无会话
													</p>
												)}
											</div>
										)}
									</section>
								);
							})}
						</div>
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
					本机运行中的实例与历史会话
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
