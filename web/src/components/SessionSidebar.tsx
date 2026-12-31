import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { toast } from "sonner";
import type { Project } from "../lib/project-import";
import { lastOpened } from "../lib/project-folders";
import { ProjectWorkspaceDialog } from "./ProjectWorkspaceDialog";
import { ProjectDialog, ProjectMenu, type ProjectManagement } from "./ProjectMenu";
import { BrandMark } from "./BrandMark";
import {
	ArchiveIcon,
	ArchiveRestoreIcon,
	CheckIcon,
	ChevronRightIcon,
	EllipsisIcon,
	LinkIcon,
	LogOutIcon,
	MailIcon,
	MailOpenIcon,
	PinIcon,
	PinOffIcon,
	PencilIcon,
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
	XIcon,
} from "lucide-react";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "@herd/deer-flow-ui/ui/sheet";
import { busySessions, dirLabel, folderPreview, groupSessions, sessionLink, type Placement, type SessionList, type StartingSession } from "../lib/session-list";
import { modelNickname } from "../lib/model-display";
import { isPinAddress } from "../lib/network-diagnostics";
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
	onClose?: () => void;
	busy: boolean;
}) {
	const { session, modelLabel, projectName, onLocate, onRename, onClose, busy } = props;
	const [confirming, setConfirming] = useState(false);
	const { placement, onPlace, unread, onMark } = props;
	const locateOnClose = useRef<(() => void) | undefined>(undefined);
	const stamp = formatStamp(session.modified);
	const pinned = placement === "pinned";
	const archived = placement === "archived";
	const Pin = pinned ? PinOffIcon : PinIcon;
	const Archive = archived ? ArchiveRestoreIcon : ArchiveIcon;
	const copyLink = async () => {
		const pinAccess = isPinAddress(location);
		if (pinAccess && !window.confirm("链接包含公网地址。请仅向可信设备分享，不要附上一次性 PIN。确认复制吗？")) return;
		try {
			await navigator.clipboard.writeText(sessionLink(new URL(location.href), session.id));
			toast.success(pinAccess ? "已复制公网链接，新设备仍需登录。" : "已复制会话链接。");
		} catch {
			toast.error("无法复制，请检查浏览器的剪贴板权限。");
		}
	};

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
					<Menu.Item className="composer-choice" onSelect={() => onPlace(pinned ? "normal" : "pinned")}>
						<Pin />{pinned ? "取消置顶" : "置顶"}
					</Menu.Item>
					<Menu.Item className="composer-choice" onSelect={onMark}>
						{unread ? <MailOpenIcon /> : <MailIcon />}{unread ? "标为已读" : "标为未读"}
					</Menu.Item>
					{onRename && (
						<Menu.Item className="composer-choice" onSelect={onRename}>
							<PencilIcon />重命名
						</Menu.Item>
					)}
					<Menu.Item className="composer-choice" onSelect={copyLink}>
						<LinkIcon />复制会话链接
					</Menu.Item>
					<Menu.Separator className="bg-border mx-1 my-1 h-px" />
					<Menu.Item className="composer-choice" onSelect={() => onPlace(archived ? "normal" : "archived")}>
						<Archive />{archived ? "取消归档" : "归档"}
					</Menu.Item>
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
									? `将关闭全部 ${liveCount} 个已打开的 OMP 会话并退出主进程。`
									: "当前没有已打开的 OMP 会话，将退出主进程。"}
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

function RenameSessionForm({ session, save, cancel }: {
	session: SessionSummary;
	save: (id: string, title: string) => Promise<void>;
	cancel: () => void;
}) {
	const [name, setName] = useState(session.title ?? "");
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => { input.current?.select(); }, []);
	const title = name.trim();
	return (
		<form data-slot="session-rename" className="clearlooks-subframe bot-surface px-2 py-2"
			onSubmit={async event => {
				event.preventDefault();
				if (!title || pending || title.length > 120) return;
				setPending(true);
				setFailed(false);
				try {
					await save(session.id, title);
					cancel();
				} catch {
					setPending(false);
					setFailed(true);
				}
			}}>
			<div className="flex items-center gap-1">
				<input ref={input} aria-label="会话名称" placeholder="输入会话名称" maxLength={120}
					className="clearlooks-input text-foreground min-w-0 flex-1 px-2 py-1 text-base md:text-sm" value={name} readOnly={pending}
					onChange={event => { setName(event.target.value); setFailed(false); }}
					onKeyDown={event => {
						if (event.nativeEvent.isComposing) return;
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							if (!pending) cancel();
						}
					}} />
				<button className="clearlooks-btn grid size-8 place-items-center" type="submit"
					aria-label="保存名称" title="保存名称" disabled={pending || !title || title.length > 120}>
					{pending ? <Loader2Icon className="size-4 animate-spin" /> : <CheckIcon className="size-4" />}
				</button>
				<button className="clearlooks-btn grid size-8 place-items-center" type="button"
					aria-label="取消改名" title="取消改名" disabled={pending} onClick={cancel}><XIcon className="size-4" /></button>
			</div>
			{failed && <div role="alert" className="text-destructive mt-1 text-xs">未确认保存，请刷新核对或重试。</div>}
		</form>
	);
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

function SidebarFooter({ onSettings, onRemember, onSignOut }: Pick<SidebarProps, "onSettings" | "onRemember" | "onSignOut">) {
	const button = "hover:bg-accent hover:text-foreground focus-visible:ring-ring flex h-9 cursor-pointer items-center rounded-lg focus-visible:ring-2 pointer-coarse:h-11";
	return (
		<footer data-slot="sidebar-footer" className="text-muted-foreground flex shrink-0 items-center gap-1 border-t px-2.5 pt-1 pb-[max(.375rem,env(safe-area-inset-bottom))]">
			<button type="button" className={button + " flex-1 gap-2 px-2 text-sm"} onClick={onSettings} aria-haspopup="dialog">
				<SettingsIcon className="size-4" />设置
			</button>
			{(onRemember || onSignOut) && (
				<Menu.Root>
					<Menu.Trigger asChild>
						<button type="button" className={button + " w-9 justify-center data-[state=open]:bg-accent pointer-coarse:w-11"}
							aria-label="浏览器登录选项" title="浏览器登录选项">
							<EllipsisIcon className="size-4" />
						</button>
					</Menu.Trigger>
					<Menu.Portal>
						<Menu.Content className="composer-menu session-menu" aria-label="浏览器登录选项"
							side="top" align="end" sideOffset={4} collisionPadding={10}>
							{onRemember && <Menu.Item className="composer-choice" onSelect={onRemember}>
								<ShieldCheckIcon />记住此浏览器
							</Menu.Item>}
							{onSignOut && <Menu.Item className="composer-choice" onSelect={onSignOut}>
								<LogOutIcon />退出此浏览器
							</Menu.Item>}
						</Menu.Content>
					</Menu.Portal>
				</Menu.Root>
			)}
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
			<SidebarFooter onSettings={onSettings} onRemember={onRemember} onSignOut={onSignOut} />
		</div>
	);
}

export function SessionSidebar({
	open,
	...props
}: SidebarProps & { open: boolean }) {
	if (!open) return null;
	return (
		<aside className="bg-sidebar hidden w-64 shrink-0 border-r md:flex md:flex-col">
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
