import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, FolderPlus, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { Project, ProjectListing, ProjectWorkspace, WorkspaceEdit, projectFolders } from "../lib/project-folders";
import { NativeProjectFolders } from "./NativeProjectFolders";

export function ProjectWorkspaceDialog({ project, client, close }: {
	project: Project;
	client: ReturnType<typeof projectFolders>;
	close: () => void;
}) {
	const [data, setData] = useState<ProjectWorkspace>();
	const [picker, setPicker] = useState<ProjectListing>();
	const [pending, setPending] = useState(true);
	const [error, setError] = useState("");
	const [controller, setController] = useState<AbortController>();
	useEffect(() => {
		const task = new AbortController();
		setController(task);
		client.workspace(project.projectId, { op: "list" }, task.signal).then(next => {
			if (!task.signal.aborted) setData(next);
		}).catch(reason => { if (!task.signal.aborted) setError(reason.message); })
			.finally(() => { if (!task.signal.aborted) setPending(false); });
		return () => task.abort();
	}, [project.projectId, client]);

	async function update(edit?: WorkspaceEdit) {
		if (!controller || controller.signal.aborted || pending) return;
		const { signal } = controller;
		setPending(true);
		setError("");
		try {
			if (!edit) {
				const listing = await client.folders(signal);
				if (!signal.aborted && listing.native) setPicker(listing);
				return;
			}
			const next = await client.workspace(project.projectId, edit, signal);
			if (!signal.aborted) {
				setData(next);
				setPicker(undefined);
			}
		} catch (reason) {
			if (signal.aborted) return;
			setError((reason as Error).message);
			setPicker(undefined);
		} finally { if (!signal.aborted) setPending(false); }
	}

	return <Dialog.Root open onOpenChange={open => { if (!open && !pending) close(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
			<Dialog.Content className="bg-background text-foreground fixed top-1/2 left-1/2 z-50 flex max-h-[90dvh] w-[min(28rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-y-auto rounded-2xl border p-5 text-sm shadow-xl">
				<div className="flex items-center gap-2">
					{picker && <button className="clearlooks-btn p-2" aria-label="返回默认附加目录" disabled={pending} onClick={() => setPicker(undefined)}><ArrowLeft className="size-4" /></button>}
					<Dialog.Title className="mr-auto text-base font-semibold">{picker ? "添加默认附加目录" : "管理工作目录"}</Dialog.Title>
					{!picker && <button className="clearlooks-btn p-2" aria-label="刷新默认附加目录" disabled={pending} onClick={() => void update({ op: "list" })}><RefreshCw className="size-4" /></button>}
					<Dialog.Close className="clearlooks-btn p-2" aria-label="关闭工作目录" disabled={pending}><X className="size-4" /></Dialog.Close>
				</div>
				<Dialog.Description className="text-muted-foreground text-xs">
					新建或恢复此项目的对话时，会自动加入默认附加目录。只想调整当前对话，请用顶栏的「会话目录」。
				</Dialog.Description>
				{error && <p role="alert" className="text-destructive break-words">{error}</p>}
				{data && (picker && controller ?
					<NativeProjectFolders listing={picker} client={client} signal={controller.signal} pending={pending}
						setPending={setPending} attachLabel="保存为默认附加目录"
						onAttach={selection => update({ op: "add", revision: data.revision, selection })} /> :
					<>
						<div className="bg-muted rounded-lg p-3"><strong>主目录</strong><p className="break-all">{project.cwd}</p></div>
						<h3 className="font-medium">默认附加目录（{data.directories.length}）</h3>
						<div className="max-h-[38dvh] overflow-y-auto overscroll-contain">
							{!data.directories.length && <p className="text-muted-foreground py-3 text-center">添加前端、共享库等常用文件夹</p>}
							{data.directories.map(({ cwd, available }, index) => <div key={cwd} className="flex items-center gap-2 border-b py-1">
								<div className="min-w-0 flex-1 break-all">{cwd}{!available && <p className="text-destructive">目录已移动或不可用，请移除后重新选择。</p>}</div>
								<button className="clearlooks-btn min-h-11 px-3" disabled={pending}
									onClick={() => void update({ op: "remove", revision: data.revision, index })}>移除</button>
							</div>)}
						</div>
						<button className="bg-primary text-primary-foreground flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-lg disabled:opacity-45"
							disabled={pending} onClick={() => void update()}><FolderPlus className="size-4" />添加默认附加目录</button>
					</>)}
				{pending && <p role="status">正在处理…</p>}
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}
