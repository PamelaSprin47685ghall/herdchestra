import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { RenameSessionForm } from "./RenameSessionForm";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { SessionMenuItems } from "./SessionMenu";
import type { Project } from "../lib/project-import";
import { lastOpened } from "../lib/project-folders";
import { ProjectWorkspaceDialog } from "./ProjectWorkspaceDialog";
import { ProjectDialog, ProjectMenu, type ProjectManagement } from "./ProjectMenu";
import { ResizableSidebar } from "./ResizableSidebar";
import { BrandMark } from "./BrandMark";
import {
	ArchiveIcon,
	PowerIcon,
	ChevronRightIcon,
	EllipsisIcon,
	LogOutIcon,
	PinIcon,
	FolderIcon,
	FolderSearchIcon,
	FolderCogIcon,
	ClockIcon,
	CpuIcon,
	Loader2Icon,
	PanelLeftCloseIcon,
	PlusIcon,
	SquarePenIcon,
	FolderUpIcon,
	FolderOpenIcon,
	RefreshCwIcon,
	SearchIcon,
	SettingsIcon,
	ShieldCheckIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "@herd/deer-flow-ui/ui/sheet";
import { busySessions, dirLabel, folderPreview, groupSessions, type Placement, type SessionList, type StartingSession } from "../lib/session-list";
import { modelNickname } from "../lib/model-display";
import { resolveSidebarRowState } from "../lib/shell-view";
import type { ConnectionState } from "../protocol/client";
import type { SessionSummary, WebState } from "../protocol/types";

function SessionActions(props: {
	session: SessionSummary;
	modelLabel: string;
	projectName?: string;
	onDirectories?: () => void;
	onLocate?: () => void;
	placement: Placement;
	onPlace: (next: Placement) => void;
	unread: boolean;
	onMark: () => void;
	onRename?: () => void;
	onDelete?: () => void;
	onClose?: () => void;
	busy: boolean;
}) {
	const { session, modelLabel, projectName, onLocate, onRename, onClose, busy } = props;
	const [confirming, setConfirming] = useState(false);
	const { placement, onPlace, unread, onMark } = props;
	const locateOnClose = useRef<(() => void) | undefined>(undefined);
	const stamp = formatStamp(session.modified);

	return (
		<Menu.Root onOpenChange={open => { if (!open) setConfirming(false); }}>
			<Menu.Trigger asChild>
				<button type="button" data-slot="session-actions" className="clearlooks-btn"
					aria-label={"更多操作 · " + (session.title || "未命名会话")} title="更多操作">
					<EllipsisIcon className="size-4" aria-hidden="true" />
				</button>
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Content className="composer-menu session-menu" aria-label="会话操作"
					onCloseAutoFocus={event => {
						// Open the target after the menu releases its focus trap.
						const locate = locateOnClose.current;
						if (!locate) return;
						locateOnClose.current = undefined;
						event.preventDefault();
						locate();
					}}
					sideOffset={4} align="end" collisionPadding={10}>
					{props.onDirectories && (
						<Menu.Item className="composer-choice" onSelect={() => { locateOnClose.current = props.onDirectories; }}>
							<FolderOpenIcon />会话目录
						</Menu.Item>
					)}
					{onLocate && (
						<Menu.Item className="composer-choice" onSelect={() => { locateOnClose.current = onLocate; }}>
							<FolderSearchIcon />在侧栏定位项目
						</Menu.Item>
					)}
					<SessionMenuItems sessionId={session.id} actions={props} onRename={onRename} />
					{onClose && (
						<Menu.Item className="composer-choice text-destructive" onSelect={event => {
							if (!confirming) {
								event.preventDefault();
								setConfirming(true);
								return;
							}
							onClose();
						}}>
							<XIcon />
							<span>
								{confirming ? "确认关闭会话" : "关闭会话"}
								<span className="text-muted-foreground block text-xs">
									{busy ? "将中断任务，保留记录" : "保留聊天记录"}
								</span>
							</span>
						</Menu.Item>
					)}
					{props.onDelete && (
						<Menu.Item className="composer-choice text-destructive" disabled={busy} onSelect={props.onDelete}>
							<Trash2Icon />{busy ? "停止任务后可删除" : "删除对话"}
						</Menu.Item>
					)}
					<Menu.Separator className="bg-border mx-1 my-1 h-px" />
					<Menu.Label className="text-muted-foreground space-y-1.5 px-2 py-1.5 text-xs">
						<div className="flex items-start gap-2" title={modelLabel}>
							<CpuIcon className="mt-px size-3.5 shrink-0" aria-hidden />
							<span className="break-all"><span className="sr-only">模型 </span>{modelLabel || "未记录模型"}</span>
						</div>
						{projectName && (
							<div className="flex items-start gap-2" data-slot="session-project-details">
								<FolderIcon className="mt-px size-3.5 shrink-0" aria-hidden />
								<span className="min-w-0 break-all">
									<span className="sr-only">项目 </span>{projectName}
									{session.cwd && projectName !== session.cwd && (
										<span className="block">{session.cwd}</span>
									)}
								</span>
							</div>
						)}
						<div className="flex items-center gap-2 tabular-nums">
							<ClockIcon className="size-3.5 shrink-0" aria-hidden />
							<span>{stamp ? "更新于 " + stamp : "更新时间未知"}</span>
						</div>
					</Menu.Label>
				</Menu.Content>
			</Menu.Portal>
		</Menu.Root>
	);
}

function formatStamp(value: string | null | undefined): string {
	if (!value) return "";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("/")
		+ " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

function toggleFolder(folders: Set<string>, cwd: string) {
	const next = new Set(folders);
	if (next.has(cwd)) next.delete(cwd);
	else next.add(cwd);
	return next;
}

function Activity({ busy, unread }: { busy?: boolean; unread?: boolean }) {
	return <>
		{busy && <span role="img" aria-label="思考中" title="思考中" data-slot="session-thinking"
			className="size-3.5 shrink-0 rounded-full motion-safe:animate-spin" />}
		{unread && <span role="img" aria-label="未读" title="未读" data-slot="session-unread" data-tone="green"
			className="bot-dot size-2 shrink-0 rounded-full" />}
	</>;
}

type SessionSection = "project" | "pinned" | "archived";

type SidebarProps = {
	onSearch: () => void;
	sessionList: SessionList;
	pinnedOpen: boolean;
	onPinnedOpenChange: (open: boolean) => void;
	onMark: (id: string, unread: boolean, revision?: string) => void;
	onPlace: (id: string, next: Placement, busy: boolean) => void;
	onCloseInstance: (id: string) => void;
	state: WebState;
	connection?: ConnectionState;
	liveIds?: string[];
	busyIds?: string[];
	startingInstances?: StartingSession[];
	availableCwds?: string[];
	projectCwds: ReadonlySet<string>;
	onDirectories?: (id: string) => void;
	management: ProjectManagement;
	onOpen: (id: string) => void;
	onDelete?: (session: SessionSummary) => void;
	onRename?: (id: string, title: string) => Promise<void>;
	onNew?: (cwd?: string) => void;
	onFolders?: () => void;
	onImport?: () => void;
	onRefresh?: () => void;
	onClose?: () => void;
	onCollapse?: () => void;
	onQuit?: () => void;
	onSettings: () => void;
	onSignOut?: () => void;
	onRemember?: () => void;
	refreshing?: boolean;
	catalogStale?: boolean;
};

function SidebarFooter({ onSettings, onRemember, onSignOut, onQuit, liveIds }: Pick<SidebarProps,
	"onSettings" | "onRemember" | "onSignOut" | "onQuit" | "liveIds">) {
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [quitting, setQuitting] = useState(false);
	const trigger = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (!quitting) return;
		const timer = window.setTimeout(() => {
			setQuitting(false);
			setConfirmOpen(false);
		}, 8000);
		return () => window.clearTimeout(timer);
	}, [quitting]);
	const button = "hover:bg-accent hover:text-foreground focus-visible:ring-ring flex h-9 cursor-pointer items-center rounded-lg focus-visible:ring-2 pointer-coarse:h-11";
	return (
		<footer data-slot="sidebar-footer" className="text-muted-foreground flex shrink-0 items-center gap-1 border-t px-2.5 pt-1 pb-[max(.375rem,env(safe-area-inset-bottom))]">
			<button type="button" className={button + " flex-1 gap-2 px-2 text-sm"} onClick={onSettings} aria-haspopup="dialog">
				<SettingsIcon className="size-4" />设置
			</button>
			{(onRemember || onSignOut || onQuit) && (
				<Menu.Root>
					<Menu.Trigger asChild>
						<button ref={trigger} type="button" className={button + " w-9 justify-center data-[state=open]:bg-accent pointer-coarse:w-11"}
							aria-label="更多设置" title="更多设置">
							<EllipsisIcon className="size-4" />
						</button>
					</Menu.Trigger>
					<Menu.Portal>
						<Menu.Content className="composer-menu session-menu" aria-label="更多设置"
							side="top" align="end" sideOffset={4} collisionPadding={10}>
							{onRemember && <Menu.Item className="composer-choice" onSelect={onRemember}>
								<ShieldCheckIcon />记住此浏览器
							</Menu.Item>}
							{onSignOut && <Menu.Item className="composer-choice" onSelect={onSignOut}>
								<LogOutIcon />退出此浏览器
							</Menu.Item>}
						{onQuit && <>
								{(onRemember || onSignOut) && <Menu.Separator className="bg-border my-1 h-px" />}
								<Menu.Item className="composer-choice text-destructive" onSelect={() => setConfirmOpen(true)}>
									<PowerIcon />关闭全部会话并退出服务
								</Menu.Item>
							</>}
						</Menu.Content>
					</Menu.Portal>
				</Menu.Root>
			)}
			{onQuit && <Dialog.Root open={confirmOpen} onOpenChange={open => { if (!quitting) setConfirmOpen(open); }}>
				<Dialog.Portal>
					<Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
					<Dialog.Content role="alertdialog" className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 z-50 w-[min(24rem,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border p-5 shadow-xl"
						onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
						<Dialog.Title className="text-base font-semibold">关闭全部会话并退出服务？</Dialog.Title>
						<Dialog.Description className="text-muted-foreground mt-3 text-sm">
							将退出 Herdchestra 服务{liveIds?.length ? "并关闭全部 " + liveIds.length + " 个已打开的 OMP 会话" : ""}，所有设备都会断开连接。聊天记录将保留。
						</Dialog.Description>
						<div className="mt-5 flex justify-end gap-3">
							<Dialog.Close className="clearlooks-btn px-3 py-2 text-sm" disabled={quitting}>取消</Dialog.Close>
							<button type="button" className="clearlooks-btn bot-surface px-3 py-2 text-sm" data-tone="red"
								disabled={quitting} onClick={() => { setQuitting(true); onQuit(); }}>
								{quitting ? "正在退出…" : "确认退出服务"}
							</button>
						</div>
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>}
		</footer>
	);
}

function ProjectActions({ onNew, onFolders, onImport, cwds, management }: Pick<SidebarProps, "onNew" | "onFolders" | "onImport"> & {
	cwds: string[];
	management: ProjectManagement;
}) {
	if (!onNew) return null;
	const buttonClass = "hover:bg-accent hover:text-foreground focus-visible:ring-ring grid size-8 cursor-pointer place-items-center rounded-md focus-visible:ring-2 pointer-coarse:size-10";
	if (!onFolders && !onImport && cwds.length <= 1) {
		return <button type="button" className={buttonClass} title="新建会话" aria-label="新建会话" onClick={() => onNew(cwds[0])}>
			<PlusIcon className="size-4" />
		</button>;
	}
	const label = onFolders || onImport ? "添加项目" : "新建会话";
	return (
		<Menu.Root>
			<Menu.Trigger asChild>
				<button type="button" className={buttonClass} aria-label={label} title={label}>
					<PlusIcon className="size-4" />
				</button>
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Content className="composer-menu session-menu" aria-label="选择项目目录"
					sideOffset={4} align="end" collisionPadding={10}>
					{onFolders && <Menu.Item className="composer-choice" onSelect={onFolders}>
						<FolderOpenIcon />打开或新建项目
					</Menu.Item>}
					{onImport && <Menu.Item className="composer-choice" onSelect={onImport}>
						<FolderUpIcon />导入项目
					</Menu.Item>}
					{cwds.length > 0 && <Menu.Label className="text-muted-foreground px-2.5 py-1.5 text-xs">
						在哪个项目下新建会话
					</Menu.Label>}
					{cwds.map(cwd => (
						<Menu.Item key={cwd} title={cwd} className="composer-choice" onSelect={() => onNew(cwd)}>
							<span className="min-w-0">
								<span className="block truncate">{management.byPath.get(cwd)?.displayName || dirLabel(cwd)}</span>
								<span className="text-muted-foreground block truncate font-mono text-xs">{cwd}</span>
							</span>
						</Menu.Item>
					))}
				</Menu.Content>
			</Menu.Portal>
		</Menu.Root>
	);
}

export function SessionSidebarContent({
	onSearch,
	sessionList,
	pinnedOpen,
	onPinnedOpenChange,
	onDirectories,
	onMark,
	onPlace,
	onCloseInstance,
	state,
	connection = "connected",
	onOpen,
	onRename,
	onDelete,
	onRefresh,
	onNew,
	onImport,
	onFolders,
	onClose,
	onCollapse,
	onQuit,
	onSettings,
	onSignOut,
	onRemember,
	refreshing,
	catalogStale,
	liveIds = [],
	busyIds = [],
	startingInstances = [],
	availableCwds = [],
	projectCwds,
	management,
}: SidebarProps) {
	const [workspaceProject, setWorkspaceProject] = useState<Project>();
	const [editProject, setEditProject] = useState<Project>();
	const [showProjectArchive, setShowProjectArchive] = useState(false);
	const [collapsed, setCollapsed] = useState(() => new Set<string>());
	const [expanded, setExpanded] = useState(() => new Set<string>());
	const [showArchived, setShowArchived] = useState(false);
	const [editing, setEditing] = useState<{ id: string; section: SessionSection } | null>(null);
	const [destination, setDestination] = useState<{ cwd: string }>();
	const projectList = useRef<HTMLDivElement>(null);
	const destinationHeader = useRef<HTMLButtonElement>(null);
	const liveId = state.liveSession.session?.id ?? null;

	const { pinned, archived, folders, projectLabels, busy } = useMemo(() => {
		const busy = busySessions(liveIds, busyIds, liveId, state.streaming);
		return { ...groupSessions(state.sessions, sessionList, busy, startingInstances, projectCwds, management.byPath), busy };
	}, [state.sessions, state.streaming, sessionList, liveId, liveIds, busyIds, startingInstances, projectCwds, management.byPath]);
	const uniqueCwds = Array.from(new Set(availableCwds.filter(Boolean)));

	function locateProject(cwd: string) {
		if (management.byPath.get(cwd)?.archived) setShowProjectArchive(true);
		setCollapsed(set => set.has(cwd) ? toggleFolder(set, cwd) : set);
		setDestination({ cwd });
	}

	useLayoutEffect(() => {
		if (!destination) return;
		const list = projectList.current;
		const header = destinationHeader.current;
		if (!list || !header) return;
		// Empty projects have a create button instead of a disclosure control.
		const target = header.hasAttribute("aria-expanded") ? header : header.closest("section");
		target?.focus({ preventScroll: true });
		list.scrollTop += header.getBoundingClientRect().top - list.getBoundingClientRect().top - 8;
		const highlight = header.animate?.([
			{ backgroundColor: "color-mix(in srgb, var(--brand) 22%, var(--sidebar))", offset: 0.4 },
			{ backgroundColor: "transparent" },
		], { duration: 1100, easing: "ease-out" });
		return () => highlight?.cancel();
	}, [destination]);

	return (
		<div data-slot="session-sidebar" className="bg-sidebar text-sidebar-foreground flex h-full min-h-0 flex-col">
			<div className="clearlooks-chrome border-border relative flex items-center gap-1 border-b px-3 py-2">
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					{liveId && busy.has(liveId) ? (
						<span aria-hidden className="grid size-6 shrink-0 place-items-center">
							<Loader2Icon className="text-brand size-3.5 animate-spin" />
						</span>
					) : <BrandMark size={24} />}
					<span data-slot="wordmark" className="truncate text-sm font-semibold tracking-tight">Herdchestra</span>
				</div>
				{onRefresh && (
					<button
						type="button"
						className="clearlooks-btn inline-flex size-7 items-center justify-center disabled:opacity-50"
						onClick={onRefresh}
						disabled={refreshing}
						aria-label="刷新会话"
						title="刷新项目和会话"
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

			<div className="px-2.5 py-2">
				<button type="button" onClick={onSearch} aria-label="搜索对话" aria-keyshortcuts="Meta+K Control+K"
					className="hover:bg-accent text-muted-foreground flex h-9 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-sm">
					<SearchIcon className="size-4" />
					<span className="flex-1 text-left">搜索对话</span>
					<kbd className="hidden text-xs md:inline">{/Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
				</button>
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

			<div className="flex min-h-0 flex-1 flex-col">
				{(() => {
					const live = new Set(liveIds);
					if (liveId && !state.meta.readOnlyHistory) live.add(liveId);
					const archivedIds = new Set(sessionList.archived);
					const pinnedIds = new Set(sessionList.pinned);
					const hasPendingInteraction = state.openInteractions.length > 0;
					const hasError = Object.keys(state.interactionErrors).length > 0;
					const hasFailedSubagent = state.subagents.some((run) => run.status === "failed");

					const renderSession = (session: SessionSummary, section: SessionSection = "project") => {
						const placement: Placement = pinnedIds.has(session.id) ? "pinned" : archivedIds.has(session.id) ? "archived" : "normal";
						const isLive = live.has(session.id);
						const isBusy = busy.has(session.id);
						const marker = sessionList.unread?.get(session.id);
						if (onRename && editing?.id === session.id && editing.section === section) {
							return <RenameSessionForm key={session.id} session={session} save={onRename}
								cancel={() => setEditing(current => current === editing ? null : current)} />;
						}
						const label = session.title || (refreshing ? "正在加载名称…" : "未命名会话");
						const project = section === "project" ? undefined : projectLabels.get(session.cwd ?? "");
						const destinationCwd = project?.destination;
						const active = session.id === liveId;
						const model = (active ? state.model ?? state.meta.model : null) ?? session.model;
						const stamp = formatStamp(session.modified);
						const rowState = resolveSidebarRowState({
							isBusy,
							isActive: active,
							connection,
							activeHasPendingInteraction: hasPendingInteraction,
							activeHasError: hasError,
							activeHasFailedSubagent: hasFailedSubagent,
						});
						const tone = rowState.tone;
						const statusTag = rowState.statusTag === "运行中" ? null : rowState.statusTag;
						return (
							<div
								key={session.id}
								data-session-tone={tone}
								data-tone={tone}
								data-active={active || undefined}
								className="clearlooks-subframe bot-surface flex w-full items-center gap-1 pr-1"
							>
								<button type="button" className="flex min-h-10 min-w-0 flex-1 items-center gap-1.5 self-stretch py-2 pl-3 text-left"
									aria-current={active ? "true" : undefined}
									onClick={() => onOpen(session.id)}
									title={label + "\n" + stamp + (session.cwd ? " · " + session.cwd : "") + "\nID：" + session.id}>
									<span className="flex min-w-0 flex-1 items-center gap-1.5">
										<span data-slot="session-title" className="min-w-0 flex-1 truncate text-sm leading-5">{label}</span>
										{section === "project" && placement === "pinned" && (
											<PinIcon role="img" aria-label="已置顶" className="text-muted-foreground/70 size-3 shrink-0" />
										)}
										{project && (
											<span data-slot="session-project" title={project.label}
												className="bg-sidebar-foreground/5 text-muted-foreground max-w-[42%] truncate rounded px-1 text-[11px] leading-4">
												<span className="sr-only">项目 </span>{project.label}
											</span>
										)}
									</span>
									{statusTag && <span className="shrink-0 whitespace-nowrap text-[10px] font-medium">{statusTag}</span>}
									<Activity busy={isBusy} unread={Boolean(marker)} />
								</button>
								<SessionActions
									session={session}
									modelLabel={modelNickname(model, state.models)}
									projectName={project?.name}
									onDirectories={onDirectories ? () => onDirectories(session.id) : undefined}
									onLocate={destinationCwd ? () => locateProject(destinationCwd) : undefined}
									placement={placement}
									unread={Boolean(marker)}
									onMark={() => onMark(session.id, !marker, marker?.revision)}
									busy={isBusy}
									onPlace={next => onPlace(session.id, next, isBusy)}
									onDelete={onDelete ? () => onDelete(session) : undefined}
									onRename={onRename ? () => setEditing({ id: session.id, section }) : undefined}
									onClose={isLive ? () => onCloseInstance(session.id) : undefined}
								/>
							</div>
						);
					};

					const projectArchive = folders.filter(folder => folder.project?.archived);
					const renderFolder = ({ cwd, label, sessions: rows, starting: launches, project }: typeof folders[number], index: number) => {
						const headerRef = destination?.cwd === cwd ? destinationHeader : undefined;
						const menu = management.canManage && connection === "connected" && (project ?
							<ProjectMenu project={project} onWorkspace={management.folders ? () => {
									if (lastOpened(project)) setWorkspaceProject(project);
									else void management.register?.(cwd, setWorkspaceProject);
								} : undefined}
								apply={management.apply} onRename={() => setEditProject(project)} /> :
							management.register && cwd.startsWith("/") && <button type="button"
								aria-label={"登记并管理工作目录 · " + label} title="登记并管理工作目录"
								className="hover:bg-accent grid size-8 shrink-0 place-items-center rounded-md pointer-coarse:size-10"
								onClick={() => void management.register?.(cwd, setWorkspaceProject)}>
								<FolderCogIcon className="size-4" />
							</button>);
						const start = () => {
							setCollapsed(set => set.has(cwd) ? toggleFolder(set, cwd) : set);
							onNew?.(cwd);
						};
						if (!rows.length && !launches.length) {
							return (
								<section key={project?.projectId ?? cwd} aria-label={label} tabIndex={-1} data-slot="session-folder" className={"flex items-center gap-1" + (index ? " mt-2" : "")}>
									<button ref={headerRef} type="button" title={project?.archived ? cwd : "在 " + cwd + " 新建会话"}
										aria-label={project?.archived ? label : "在 " + label + " 新建会话"}
										disabled={project?.archived || !onNew || connection !== "connected"} onClick={start}
										className="text-muted-foreground hover:bg-accent flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md pr-2 pl-6 text-sm font-medium pointer-coarse:min-h-11">
										<FolderIcon className="size-4 shrink-0" />
										<span data-slot="session-folder-name" className="min-w-0 flex-1 truncate text-left">{label}</span>
										{!project?.archived && <SquarePenIcon className="size-3.5 shrink-0" />}
									</button>
									{menu}
								</section>
							);
						}
						const open = !collapsed.has(cwd);
						const preview = folderPreview(rows, busy, liveId, sessionList.unread);
						const all = expanded.has(cwd);
						const hidden = rows.length - preview.length;
						return (
							<section key={project?.projectId ?? cwd} aria-label={label} data-slot="session-folder" className={index ? "mt-2" : undefined}>
								<div className="text-muted-foreground flex items-center gap-1">
									<button ref={headerRef} type="button" title={cwd || label} aria-expanded={open}
										onClick={() => setCollapsed(set => toggleFolder(set, cwd))}
										className="hover:bg-accent flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-sm leading-5 font-medium">
										<ChevronRightIcon className={open ? "size-3 shrink-0 rotate-90" : "size-3 shrink-0"} />
										<FolderIcon className="size-4 shrink-0" />
										<span data-slot="session-folder-name" className="truncate">{label}</span>
										{!open && <Activity busy={rows.some(row => busy.has(row.id))}
											unread={rows.some(row => sessionList.unread?.has(row.id))} />}
									</button>
									{!project?.archived && onNew && (projectCwds.has(cwd) || uniqueCwds.includes(cwd) || (management.register && cwd.startsWith("/"))) && (
										<button type="button" title={"在 " + cwd + " 新建会话"} aria-label={"在 " + label + " 新建会话"}
											className="hover:bg-accent grid size-8 shrink-0 place-items-center rounded-md"
											onClick={start}>
											<SquarePenIcon className="size-3.5" />
										</button>
									)}
									{menu}
								</div>
								{open && (
									<div className="mt-1.5 flex flex-col gap-0.5 pl-3 pointer-coarse:mt-1">
										{launches.map(instance => (
											<div key={instance.instanceId} aria-disabled="true" className="flex min-h-10 items-center gap-2 px-3 py-2 text-sm">
												<Loader2Icon className="size-3.5 shrink-0 animate-spin" />
												<span className="truncate">{instance.title || label}</span>
												<span className="shrink-0 text-xs">启动中</span>
											</div>
										))}
										{(all ? rows : preview).map(row => renderSession(row))}
										{hidden > 0 && (
											<button type="button" aria-expanded={all} onClick={() => setExpanded(set => toggleFolder(set, cwd))}
												className="text-muted-foreground hover:text-foreground self-start px-3 py-1.5 text-xs">
												{all ? "收起" : "查看更多（" + hidden + "）"}
											</button>
										)}
									</div>
								)}
							</section>
						);
					};

					return (
						<>
							{pinned.length > 0 && (
								<section aria-label="置顶" className="flex max-h-[40%] min-h-0 flex-col border-b">
									<h2 className="mx-2 mb-1 shrink-0">
										<button type="button" aria-expanded={pinnedOpen} onClick={() => onPinnedOpenChange(!pinnedOpen)}
											className="clearlooks-btn flex min-h-8 w-full cursor-pointer items-center gap-1.5 px-2 text-sm font-medium pointer-coarse:min-h-11">
											<PinIcon className="size-3.5" />置顶
											{!pinnedOpen && (
												<>
													<Activity busy={pinned.some(row => busy.has(row.id))}
														unread={pinned.some(row => sessionList.unread?.has(row.id))} />
													<span className="text-xs tabular-nums">{pinned.length}</span>
												</>
											)}
											<ChevronRightIcon className={pinnedOpen ? "ml-auto size-3.5 rotate-90" : "ml-auto size-3.5"} />
										</button>
									</h2>
									{pinnedOpen && (
										<div className="mb-2 flex min-h-0 flex-col gap-0.5 overflow-y-auto pr-2 pl-5 *:shrink-0">
											{pinned.map(session => renderSession(session, "pinned"))}
										</div>
									)}
								</section>
							)}
							<div ref={projectList} data-slot="session-list" className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-3">
								<section aria-label="Projects">
									<div data-slot="projects-header" className="text-muted-foreground mb-3 flex min-h-8 items-center justify-between pl-2 pointer-coarse:mb-2">
										<h2 className="text-base font-semibold">Projects</h2>
										<ProjectActions onNew={onNew} onFolders={onFolders} onImport={onImport} cwds={uniqueCwds.filter(cwd => !management.byPath.get(cwd)?.archived)} management={management} />
									</div>
									{!folders.length && !pinned.length && !archived.length && (
										<p className="text-muted-foreground px-3 py-6 text-center text-xs">
											{onNew ? "还没有会话，点击上方的 + 开始。" : "在终端启动一个 Herdchestra 会话后，这里会列出会话。"}
										</p>
									)}
									{folders.filter(folder => !folder.project?.archived).map(renderFolder)}
									{projectArchive.length > 0 && (
										<section aria-label="已归档项目" className="mt-3">
											<button type="button" className="clearlooks-btn flex w-full items-center gap-1.5 px-2 py-2 text-xs"
												aria-expanded={showProjectArchive} onClick={() => setShowProjectArchive(value => !value)}>
												<ChevronRightIcon className={showProjectArchive ? "size-3 rotate-90" : "size-3"} />
												已归档项目
												{!showProjectArchive && <Activity busy={projectArchive.some(folder => folder.sessions.some(row => busy.has(row.id)))}
													unread={projectArchive.some(folder => folder.sessions.some(row => sessionList.unread?.has(row.id)))} />}
												<span className="ml-auto tabular-nums">{projectArchive.length}</span>
											</button>
											{showProjectArchive && projectArchive.map(renderFolder)}
										</section>
									)}
								</section>
							</div>
							{archived.length > 0 && (
								<section aria-label="已归档" className="flex max-h-[35%] min-h-9 flex-col pointer-coarse:min-h-12">
									<h2 className="mx-2 my-0.5 shrink-0">
										<button type="button" aria-expanded={showArchived} onClick={() => setShowArchived(open => !open)}
											className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-[0.8125rem] font-normal focus-visible:ring-2 pointer-coarse:min-h-11">
											<ArchiveIcon className="size-3.5" />已归档
											{!showArchived && <Activity unread={archived.some(row => sessionList.unread?.has(row.id))} />}
											<span className="text-xs tabular-nums">{archived.length}</span>
											<ChevronRightIcon className={showArchived ? "ml-auto size-3.5 rotate-90" : "ml-auto size-3.5"} />
										</button>
									</h2>
									{showArchived && (
										<div className="mb-2 flex min-h-0 flex-col gap-0.5 overflow-y-auto pr-2 pl-5 *:shrink-0">
											{archived.map(session => renderSession(session, "archived"))}
										</div>
									)}
								</section>
							)}
						</>
					);
				})()}
			</div>
			{workspaceProject && management.folders && connection === "connected" &&
				<ProjectWorkspaceDialog project={workspaceProject} client={management.folders} close={() => setWorkspaceProject(undefined)} />}
			{editProject && <ProjectDialog project={editProject} apply={management.apply} close={() => setEditProject(undefined)} />}
			<SidebarFooter liveIds={liveIds} onQuit={onQuit} onSettings={onSettings} onRemember={onRemember} onSignOut={onSignOut} />
		</div>
	);
}

export function SessionSidebar({
	open,
	...props
}: SidebarProps & { open: boolean }) {
	return (
		<ResizableSidebar open={open}>
			<SessionSidebarContent {...props} />
		</ResizableSidebar>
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
				onEscapeKeyDown={event => {
					if (event.target instanceof Element && event.target.closest('[data-slot="session-rename"]')) {
						event.preventDefault();
					}
				}}
				className="bg-sidebar w-72 p-0 sm:max-w-[288px] [&>button:last-child]:hidden"
			>
				<SheetTitle className="sr-only">会话列表</SheetTitle>
				<SheetDescription className="sr-only">
					本机已打开的会话与历史会话
				</SheetDescription>
				<SessionSidebarContent
					{...props}
					onNew={props.onNew && ((cwd) => {
						props.onNew?.(cwd);
						onOpenChange(false);
					})}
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
