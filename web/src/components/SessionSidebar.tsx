import { useMemo, useState } from "react";
import {
	CommandIcon,
	FolderIcon,
	GitForkIcon,
	Loader2Icon,
	PanelLeftCloseIcon,
	PlusIcon,
	RefreshCwIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import { Button } from "@herd/deer-flow-ui/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuTrigger,
} from "@herd/deer-flow-ui/ui/dropdown-menu";
import { Input } from "@herd/deer-flow-ui/ui/input";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "@herd/deer-flow-ui/ui/sheet";
import { modelNickname } from "../lib/model-display";
import type { SessionSummary, WebState } from "../protocol/types";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function CloseInstanceButton({ sessionId }: { sessionId: string }) {
	const [closing, setClosing] = useState(false);
	const close = () => {
		if (closing) return;
		setClosing(true);
		window.dispatchEvent(new CustomEvent("omp-ui:close-instance", { detail: sessionId }));
		window.setTimeout(() => setClosing(false), 8000);
	};
	return (
		<span
			role="button"
			tabIndex={0}
			aria-label="关闭此 Herdchestra 实例"
			title="退出此 Herdchestra 实例（关闭最后一个时会自动保活）"
			onClick={(event) => {
				event.stopPropagation();
				close();
			}}
			onKeyDown={(event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				event.stopPropagation();
				close();
			}}
			className="text-muted-foreground/70 hover:text-destructive hover:bg-destructive/10 group-hover:opacity-100 focus-visible:opacity-100 ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-md opacity-0 transition-opacity"
		>
			{closing ? (
				<Loader2Icon className="size-3 animate-spin" />
			) : (
				<span aria-hidden className="text-sm leading-none">
					×
				</span>
			)}
		</span>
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

function modelTone(label: string): string {
	const key = label.toLowerCase();
	if (key.includes("claude") || key.includes("sonnet") || key.includes("opus")) {
		return "border-violet-500/25 bg-violet-500/10 text-violet-900 dark:text-violet-300";
	}
	if (key.includes("gpt") || key.includes("openai")) {
		return "border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300";
	}
	if (key.includes("deepseek")) {
		return "border-sky-500/25 bg-sky-500/10 text-sky-900 dark:text-sky-300";
	}
	if (key.includes("gemini")) {
		return "border-amber-500/25 bg-amber-500/10 text-amber-900 dark:text-amber-300";
	}
	return "border-border bg-muted/60 text-muted-foreground";
}

type SidebarProps = {
	state: WebState;
	liveIds?: string[];
	startingInstances?: { instanceId: string; title?: string | null; cwd?: string | null }[];
	availableCwds?: string[];
	onOpen: (id: string) => void;
	onNew?: (cwd?: string) => void;
	onRefresh?: () => void;
	onClose?: () => void;
	onCollapse?: () => void;
	onOpenPalette?: () => void;
	refreshing?: boolean;
	catalogStale?: boolean;
};

export function SessionSidebarContent({
	state,
	onOpen,
	onRefresh,
	onNew,
	onClose,
	onCollapse,
	onOpenPalette,
	refreshing,
	catalogStale,
	liveIds = [],
	startingInstances = [],
	availableCwds = [],
}: SidebarProps) {
	const [query, setQuery] = useState("");
	const [projectFilter, setProjectFilter] = useState<string>("__all__");
	const liveId = state.liveSession.session?.id ?? null;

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

	const projects = useMemo(() => {
		const counts = new Map<string, number>();
		for (const session of sessions) {
			if (!session.cwd) continue;
			counts.set(session.cwd, (counts.get(session.cwd) ?? 0) + 1);
		}
		return [...counts.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 8)
			.map(([cwd, count]) => ({ cwd, label: dirLabel(cwd), count }));
	}, [sessions]);

	const q = query.trim().toLowerCase();
	const matches = (title?: string | null, id?: string, cwd?: string | null) => {
		if (projectFilter !== "__all__" && cwd !== projectFilter) return false;
		if (!q) return true;
		return `${title ?? ""} ${id ?? ""} ${cwd ?? ""}`.toLowerCase().includes(q);
	};
	const filtered = sessions.filter((session) => matches(session.title, session.id, session.cwd));
	const uniqueCwds = Array.from(new Set(availableCwds.filter(Boolean)));

	return (
		<div className="bg-sidebar text-sidebar-foreground flex h-full min-h-0 flex-col">
			<div className="flex items-center gap-1 px-3 pt-3">
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					<span aria-hidden className="shrink-0 text-sm leading-none">
						🐘
					</span>
					<span className="truncate text-sm font-semibold tracking-tight">Herdchestra</span>
					{state.streaming && <Loader2Icon className="text-brand size-3 animate-spin" />}
				</div>
				{onNew &&
					(uniqueCwds.length > 1 ? (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									variant="ghost"
									size="icon"
									className="size-7"
									aria-label="新建会话"
									title="选择工作目录新建会话"
								>
									<PlusIcon className="size-3.5" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="end" className="w-60">
								<DropdownMenuLabel className="text-xs">选择工作目录新建</DropdownMenuLabel>
								{uniqueCwds.map((cwd) => (
									<DropdownMenuItem key={cwd} onClick={() => onNew(cwd)} className="text-xs">
										<FolderIcon className="text-muted-foreground size-3.5 shrink-0" />
										<span className="truncate font-mono" title={cwd}>
											{dirLabel(cwd)}
										</span>
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					) : (
						<Button
							variant="ghost"
							size="icon"
							className="size-7"
							onClick={() => onNew(uniqueCwds[0])}
							aria-label="新建会话"
							title="新建会话"
						>
							<PlusIcon className="size-3.5" />
						</Button>
					))}
				{onRefresh && (
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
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
					</Button>
				)}
				{onCollapse && (
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
						onClick={onCollapse}
						aria-label="收起侧边栏"
						title="收起侧边栏 (⌘B)"
					>
						<PanelLeftCloseIcon className="size-3.5" />
					</Button>
				)}
				{onClose && (
					<Button
						variant="ghost"
						size="icon"
						className="size-7"
						onClick={onClose}
						aria-label="关闭会话列表"
					>
						<XIcon className="size-4" />
					</Button>
				)}
			</div>

			<div className="relative px-3 py-2">
				<SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-5 size-3.5 -translate-y-1/2" />
				<Input
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder="过滤会话或目录…"
					className="h-8 pl-8 text-xs"
				/>
			</div>

			{projects.length >= 2 && (
				<div className="flex gap-1 overflow-x-auto px-3 pb-2">
					<button
						type="button"
						onClick={() => setProjectFilter("__all__")}
						className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
							projectFilter === "__all__"
								? "border-brand bg-accent text-accent-foreground font-medium"
								: "border-border text-muted-foreground hover:bg-muted"
						}`}
					>
						全部
					</button>
					{projects.map((project) => (
						<button
							key={project.cwd}
							type="button"
							title={project.cwd}
							onClick={() =>
								setProjectFilter((current) =>
									current === project.cwd ? "__all__" : project.cwd,
								)
							}
							className={`max-w-[8rem] shrink-0 truncate rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors ${
								projectFilter === project.cwd
									? "border-brand bg-accent text-accent-foreground font-medium"
									: "border-border text-muted-foreground hover:bg-muted"
							}`}
						>
							{project.label}
						</button>
					))}
				</div>
			)}

			{catalogStale && (
				<div
					role="status"
					className="text-destructive flex items-center justify-between gap-2 px-3 pb-2 text-xs"
				>
					<span className="min-w-0 truncate">历史列表加载失败</span>
					{onRefresh && (
						<button
							type="button"
							onClick={onRefresh}
							className="shrink-0 underline underline-offset-2"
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

					const renderSession = (session: SessionSummary, isLive: boolean) => {
						const active = session.id === liveId;
						const activeModel = state.model ?? state.meta.model;
						const modelLabel = active ? modelNickname(activeModel, state.models) : "";
						const stamp = formatStamp(session.modified);
						const day = stamp.split(" ").slice(0, 2).join(" ");
						const meta = [day, dirLabel(session.cwd)].filter(Boolean).join(" · ");
						return (
							<div
								key={session.id}
								role="button"
								tabIndex={0}
								onClick={() => onOpen(session.id)}
								onKeyDown={(event) => {
									if (event.key !== "Enter" && event.key !== " ") return;
									event.preventDefault();
									onOpen(session.id);
								}}
								title={`${session.title || "未命名会话"}\n${stamp}${session.cwd ? ` · ${session.cwd}` : ""}`}
								className={
									active
										? "group border-brand bg-sidebar-accent text-sidebar-accent-foreground flex w-full cursor-pointer items-start gap-2 rounded-lg border-l-2 px-3 py-2 text-left transition-colors"
										: "group hover:bg-sidebar-accent/70 flex w-full cursor-pointer items-start gap-2 rounded-lg border-l-2 border-transparent px-3 py-2 text-left transition-colors"
								}
							>
								<span className="min-w-0 flex-1">
									<span className="flex items-center gap-1.5">
										{isLive && (
											<span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
										)}
										<span className="min-w-0 flex-1 truncate text-[13px] leading-snug font-medium">
											{session.title || "未命名会话"}
										</span>
										{isLive && (
											<span className="text-muted-foreground/70 shrink-0 text-[10px]">
												live
											</span>
										)}
									</span>
									<span className="text-muted-foreground/75 mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px]">
										<span className="min-w-0 flex-1 truncate">{meta || "无日期"}</span>
										{typeof session.subagentCount === "number" && session.subagentCount > 0 && (
											<span
												title={`包含 ${session.subagentCount} 个独立子会话`}
												className="border-border bg-muted/60 text-muted-foreground inline-flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 py-px font-mono text-[9px] tabular-nums"
											>
												<GitForkIcon className="size-2.5" />
												{session.subagentCount}
											</span>
										)}
										{modelLabel && (
											<span
												className={`inline-flex max-w-full shrink-0 items-center rounded-full border px-1.5 py-px font-mono text-[9px] ${modelTone(modelLabel)}`}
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

					if (!starting.length && !liveSessions.length && !recentSessions.length) {
						return (
							<p className="text-muted-foreground px-3 py-8 text-center text-xs">
								没有匹配的会话
							</p>
						);
					}

					return (
						<>
							{(starting.length > 0 || liveSessions.length > 0) && (
								<p className="text-muted-foreground/70 px-3 pt-2 pb-1 text-[11px] font-medium">
									运行中
								</p>
							)}
							<div className="space-y-0.5">
								{starting.map((instance) => (
									<div
										key={instance.instanceId}
										className="text-muted-foreground flex items-center gap-2 rounded-lg px-3 py-2 text-[13px]"
										aria-disabled="true"
									>
										<Loader2Icon className="size-3.5 shrink-0 animate-spin" />
										<span className="min-w-0 flex-1 truncate">
											{instance.title || dirLabel(instance.cwd) || instance.instanceId}
										</span>
										<span className="shrink-0 text-[10px]">启动中</span>
									</div>
								))}
								{liveSessions.map((session) => renderSession(session, true))}
							</div>
							{recentSessions.length > 0 && (
								<p className="text-muted-foreground/70 px-3 pt-4 pb-1 text-[11px] font-medium">
									最近
								</p>
							)}
							<div className="space-y-0.5">
								{recentSessions.map((session) => renderSession(session, false))}
							</div>
						</>
					);
				})()}
			</div>

			{onOpenPalette && (
				<div className="border-t p-2.5">
					<button
						type="button"
						onClick={onOpenPalette}
						className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors"
					>
						<CommandIcon className="size-3.5" />
						<span>命令与快速跳转</span>
						<kbd className="bg-muted ml-auto rounded px-1.5 py-0.5 font-mono text-[10px]">
							⌘K
						</kbd>
					</button>
				</div>
			)}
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
