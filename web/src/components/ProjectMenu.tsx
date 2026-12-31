import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Dialog from "@radix-ui/react-dialog";
import { ArchiveIcon, ArchiveRestoreIcon, EllipsisIcon, FolderIcon, PencilIcon } from "lucide-react";
import { useState } from "react";
import { Trash2Icon } from "lucide-react";
import { RemoveProject } from "./ProjectTrash";
import { toast } from "sonner";
import { dirLabel } from "../lib/session-list";
import type { Project, ProjectChange, projectFolders } from "../lib/project-folders";

export type ProjectManagement = {
	folders?: ReturnType<typeof projectFolders>;
	register?: (cwd: string, show: (project: Project) => void) => Promise<void>;
	byPath: ReadonlyMap<string, Project>;
	canManage: boolean;
	apply: (change: ProjectChange) => Promise<void>;
};

export function ProjectMenu({ project, onRename, onWorkspace, apply }: {
	onWorkspace?: () => void;
	project: Project;
	onRename: () => void;
	apply: ProjectManagement["apply"];
}) {
	const [removing, setRemoving] = useState(false);
	const { archived, projectId } = project;
	const ActionIcon = archived ? ArchiveRestoreIcon : ArchiveIcon;
	async function changeArchive() {
		try {
			await apply({ action: archived ? "restore" : "archive", projectId });
			toast.success(archived ? "项目已恢复" : "项目已归档，可在「已归档项目」中恢复");
		} catch (reason) {
			toast.error((reason as Error).message);
		}
	}
	return <>
	<Menu.Root>
		<Menu.Trigger asChild>
			<button type="button" aria-label={"项目操作 · " + (project.displayName || dirLabel(project.cwd))} title="项目操作"
				className="text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent grid size-8 shrink-0 place-items-center rounded-md pointer-coarse:size-10">
				<EllipsisIcon className="size-4" />
			</button>
		</Menu.Trigger>
		<Menu.Portal>
			<Menu.Content className="composer-menu session-menu" aria-label="项目操作" align="end" sideOffset={4} collisionPadding={10}>
				{onWorkspace && <Menu.Item className="composer-choice" onSelect={onWorkspace}><FolderIcon />管理工作目录</Menu.Item>}
				<Menu.Item className="composer-choice" onSelect={onRename}><PencilIcon />重命名项目</Menu.Item>
				<Menu.Item className="composer-choice" onSelect={() => void changeArchive()}>
					<ActionIcon />{archived ? "恢复项目" : "归档项目"}
				</Menu.Item>
				{project.canRecycle !== undefined && <>
					<Menu.Separator className="bg-border my-1 h-px" />
					<Menu.Item className="composer-choice text-destructive" disabled={!project.canRecycle} onSelect={() => setRemoving(true)}>
						<Trash2Icon />删除项目{!project.canRecycle && "（不可用）"}
					</Menu.Item>
				</>}
			</Menu.Content>
		</Menu.Portal>
	</Menu.Root>
	{removing && <RemoveProject project={project} close={() => setRemoving(false)} />}
	</>;
}

export function ProjectDialog({ project, apply, close }: {
	project: Project;
	apply: ProjectManagement["apply"];
	close: () => void;
}) {
	const name = project.displayName || dirLabel(project.cwd);
	const [target, setTarget] = useState(name);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const disabled = pending || !target.trim() || name === target.trim();
	async function submit() {
		if (disabled) return;
		setPending(true);
		setError("");
		try {
			await apply({ action: "rename", projectId: project.projectId, displayName: target.trim() });
			close();
		} catch (reason) {
			setPending(false);
			setError((reason as Error).message);
		}
	}

	return <Dialog.Root open onOpenChange={open => { if (!open && !pending) close(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
			<Dialog.Content className="bg-background text-foreground fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[min(24rem,94vw)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border p-5 text-sm shadow-xl">
				<Dialog.Title className="text-base font-semibold">重命名项目</Dialog.Title>
				<Dialog.Description className="text-muted-foreground mt-2 leading-5">
					显示名称会同步到其他设备。服务器上的文件夹保持原名。
				</Dialog.Description>
				<p className="text-muted-foreground mt-1 break-all font-mono text-xs">{project.cwd}</p>
				<form onSubmit={event => { event.preventDefault(); void submit(); }}>
					<input aria-label="项目新名称" className="mt-3 w-full rounded-lg border bg-transparent px-3 py-2 text-base"
						autoComplete="off" onFocus={event => event.target.select()} maxLength={120} value={target}
						disabled={pending} onChange={event => setTarget(event.target.value)} />
					{error && <p role="alert" className="text-destructive mt-2 break-words">{error}</p>}
					<div className="mt-5 flex justify-end gap-2">
						<Dialog.Close type="button" disabled={pending} className="hover:bg-accent rounded-lg border px-3 py-2">取消</Dialog.Close>
						<button type="submit" disabled={disabled} className="bg-primary text-primary-foreground rounded-lg px-3 py-2 font-medium disabled:opacity-45">
							{pending ? "保存中…" : "保存"}
						</button>
					</div>
				</form>
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}
