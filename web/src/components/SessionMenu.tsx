import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import {
	ArchiveIcon, ArchiveRestoreIcon, ChevronDownIcon, FolderOpenIcon, LinkIcon,
	MailIcon, MailOpenIcon, PencilIcon, PinIcon, PinOffIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { isPinAddress } from "../lib/network-diagnostics";
import { dirLabel, sessionLink, type Placement } from "../lib/session-list";
import type { SessionSummary } from "../protocol/types";
import { RenameSessionForm } from "./RenameSessionForm";
import { useWorkspaceFiles } from "./WorkspaceFiles";

export type SessionListActions = {
	placement: Placement;
	onPlace: (next: Placement) => void;
	unread: boolean;
	onMark: () => void;
};

export function SessionMenuItems({ sessionId, actions, onRename }: {
	sessionId: string;
	actions?: SessionListActions;
	onRename?: () => void;
}) {
	const pinned = actions?.placement === "pinned";
	const archived = actions?.placement === "archived";
	const Pin = pinned ? PinOffIcon : PinIcon;
	const Archive = archived ? ArchiveRestoreIcon : ArchiveIcon;
	const copyLink = async () => {
		const pinAccess = isPinAddress(location);
		if (pinAccess && !window.confirm("链接包含公网地址。请仅向可信设备分享，不要附上一次性 PIN。确认复制吗？")) return;
		try {
			await navigator.clipboard.writeText(sessionLink(new URL(location.href), sessionId));
			toast.success(pinAccess ? "已复制公网链接，新设备仍需登录。" : "已复制会话链接。");
		} catch {
			toast.error("无法复制，请检查浏览器的剪贴板权限。");
		}
	};

	return <>
		{actions && <>
			<Menu.Item className="composer-choice" onSelect={() => actions.onPlace(pinned ? "normal" : "pinned")}>
				<Pin />{pinned ? "取消置顶" : "置顶"}
			</Menu.Item>
			<Menu.Item className="composer-choice" onSelect={actions.onMark}>
				{actions.unread ? <MailOpenIcon /> : <MailIcon />}{actions.unread ? "标为已读" : "标为未读"}
			</Menu.Item>
		</>}
		{onRename && (
			<Menu.Item className="composer-choice" onSelect={onRename}>
				<PencilIcon />重命名
			</Menu.Item>
		)}
		<Menu.Item className="composer-choice" onSelect={copyLink}>
			<LinkIcon />复制会话链接
		</Menu.Item>
		{actions && <>
			<Menu.Separator className="bg-border mx-1 my-1 h-px" />
			<Menu.Item className="composer-choice" onSelect={() => actions.onPlace(archived ? "normal" : "archived")}>
				<Archive />{archived ? "取消归档" : "归档"}
			</Menu.Item>
		</>}
	</>;
}

export type SessionTitleProps = {
	session?: SessionSummary;
	cwd: string | null;
	projectName?: string | null;
	actions?: SessionListActions & { rename: (id: string, title: string) => Promise<void> };
};

export function SessionTitleMenu({ session, cwd, projectName, actions }: SessionTitleProps) {
	const workspace = useWorkspaceFiles();
	const trigger = useRef<HTMLButtonElement>(null);
	const [editing, setEditing] = useState(false);
	const dialog = useRef<HTMLDivElement>(null);
	const project = projectName || (cwd && dirLabel(cwd));
	if (!session) return <span className="truncate font-medium">{project || "Herdchestra"}</span>;
	const title = session.title || "未命名会话";
	return <>
		<Menu.Root>
			<Menu.Trigger ref={trigger} className="flex min-w-0 cursor-pointer items-center gap-1 font-medium"
				title={title} aria-label={"会话操作 · " + title}>
				<span className="truncate">{title}</span>
				<ChevronDownIcon className="text-muted-foreground shrink-0" aria-hidden />
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Content className="composer-menu session-menu" aria-label="会话操作"
					align="start" sideOffset={4} collisionPadding={10}
					onCloseAutoFocus={event => { if (dialog.current) event.preventDefault(); }}>
					<SessionMenuItems sessionId={session.id} actions={actions}
						onRename={actions ? () => setEditing(true) : undefined} />
					{project && <>
						<Menu.Separator className="bg-border mx-1 my-1 h-px" />
						<Menu.Item className="composer-choice" disabled={!workspace} onSelect={workspace?.browse}
							title={cwd ?? project} aria-label={"浏览项目文件 · " + project}>
							<FolderOpenIcon className="shrink-0" />
							<span className="min-w-0">浏览项目文件
								<span className="text-muted-foreground block truncate text-xs">{project}</span>
							</span>
						</Menu.Item>
					</>}
				</Menu.Content>
			</Menu.Portal>
		</Menu.Root>
		{actions && <Dialog.Root open={editing} onOpenChange={setEditing}>
			<Dialog.Portal>
				<Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
				<Dialog.Content ref={dialog} className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 z-50 w-[min(26rem,94vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border p-4 shadow-xl"
					aria-describedby={undefined} onEscapeKeyDown={event => event.preventDefault()}
					onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
					<Dialog.Title className="mb-2 px-2 font-semibold">重命名会话</Dialog.Title>
					<RenameSessionForm session={session} save={actions.rename} cancel={() => setEditing(false)} />
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>}
	</>;
}
