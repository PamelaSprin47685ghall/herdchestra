import * as Dialog from "@radix-ui/react-dialog";
import { DirectoryPanel } from "./DirectoryPanel";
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
		<DirectoryPanel scope="默认附加目录" pending={pending} error={error}
			back={picker ? () => setPicker(undefined) : undefined}
			refresh={() => void update({ op: "list" })}
			add={data ? () => void update() : undefined}>
			<Dialog.Description className="text-muted-foreground text-xs">
				新建或恢复此项目的对话时，会自动加入默认附加目录。只想调整当前对话，请用输入框的「＋ → 管理会话目录」。
			</Dialog.Description>
			{data && (picker && controller ?
				<NativeProjectFolders listing={picker} client={client} signal={controller.signal} pending={pending}
					setPending={setPending} attachLabel="保存为默认附加目录"
					onAttach={selection => update({ op: "add", revision: data.revision, selection })} /> :
				<>
					<div className="bg-muted rounded-lg p-3"><strong>主目录</strong><p className="break-all">{project.cwd}</p></div>
					<h3 className="font-medium">默认附加目录（{data.directories.length}）</h3>
					<div>
						{data.directories.map(({ cwd, available }, index) => <div key={cwd} className="flex items-center gap-2 border-b py-1">
							<div className="min-w-0 flex-1 break-all">{cwd}{!available && <p className="text-destructive">目录已移动或不可用，请移除后重新选择。</p>}</div>
							<button className="clearlooks-btn min-h-11 shrink-0 px-3" disabled={pending}
								onClick={() => void update({ op: "remove", revision: data.revision, index })}>移除</button>
						</div>)}
					</div>
				</>)}
		</DirectoryPanel>
	</Dialog.Root>;
}
