import * as Dialog from "@radix-ui/react-dialog";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { projectFolders, type Project } from "../lib/project-folders";
import { isRecord } from "../protocol/guards";
import { dirLabel } from "../lib/session-list";

type Preview = { title: string; cwd: string; count: number; pinned: number; archived: number;
	blockers: string[]; revision: string; deadline: number };
export type DeletedProject = { id: string; title: string; cwd: string; members: { id: string; title: string }[];
	token: string; expiresAt: number };

export function deletedProjects(rows: unknown): DeletedProject[] {
	return Array.isArray(rows) ? rows.filter((row): row is DeletedProject => isRecord(row) &&
		typeof row.id === "string" && typeof row.title === "string" && typeof row.cwd === "string" &&
		typeof row.token === "string" && typeof row.expiresAt === "number" && Array.isArray(row.members) &&
		row.members.every(member => isRecord(member) && typeof member.id === "string" && typeof member.title === "string"))
		.sort((a, b) => b.expiresAt - a.expiresAt) : [];
}

export function projectAction<T>(action: string, projectId: string, fields = {}, signal = new AbortController().signal) {
	return projectFolders(null).post<T>(action, signal, new Blob([JSON.stringify({ projectId, ...fields })]));
}

export function RemoveProject({ project, close }: { project: Project | DeletedProject; close: () => void }) {
	const [preview, setPreview] = useState<Preview>();
	const [name, setName] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [revision, retry] = useState(0);
	const purge = "token" in project;
	const id = purge ? project.id : project.projectId;
	const title = purge ? project.title : preview?.title || project.displayName || dirLabel(project.cwd);
	const count = purge ? project.members.length : preview?.count;
	useEffect(() => {
		if (purge) return;
		const controller = new AbortController();
		const { signal } = controller;
		projectAction<Preview>("trash_preview", id, {}, signal).then(value => {
			if (!signal.aborted) setPreview(value);
		}).catch(reason => { if (!signal.aborted) setError(reason.message); });
		return () => controller.abort();
	}, [id, purge, revision]);
	const disabled = pending || (!purge && (!preview || !!preview.blockers.length || !!error)) ||
		((purge || !!count) && name !== title);
	async function submit() {
		if (disabled) return;
		setPending(true);
		try {
			if (purge) await projectAction("trash_purge", id, { confirmed: true, token: project.token, name });
			else await projectAction("trash_delete", id, { confirmed: true, name, revision: preview?.revision, deadline: preview?.deadline });
			toast.success(purge ? "已永久删除项目记录和对话" : "项目及对话已移入回收站，可在设置中整组恢复");
			close();
		} catch (reason) {
			setPending(false);
			setError((reason as Error).message);
		}
	}
	return <Dialog.Root open onOpenChange={open => { if (!open && !pending) close(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-[70] bg-black/40" />
			<Dialog.Content onOpenAutoFocus={event => { event.preventDefault(); (event.target as HTMLElement).querySelector("button")?.focus(); }} role="alertdialog" className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 z-[71] max-h-[90dvh] w-[min(27rem,92vw)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border p-5 text-sm shadow-xl">
				<Dialog.Title className="text-base font-semibold break-all">{purge ? "永久删除" : "删除项目"}「{title}」？</Dialog.Title>
				<p className="text-muted-foreground mt-1 font-mono text-xs break-all">{project.cwd}</p>
				<Dialog.Description className="mt-3 leading-6">
					{purge ? "所有设备都将失去这个项目的记录和对话，无法恢复。" :
						"所有设备都将隐藏这个项目和对话。30 天内可在「设置 → 数据管理」整组恢复，到期后永久删除记录。"}
					服务器上的目录和文件保持原样。
				</Dialog.Description>
				{count !== undefined ? <p className="bg-muted mt-3 rounded-lg p-3">{count} 条对话
					{preview && " · " + preview.pinned + " 条置顶 · " + preview.archived + " 条归档"}</p>
					: !error && <p role="status">正在核对对话…</p>}
				{!!preview?.blockers.length && <p role="alert" className="mt-3 break-all">请先处理任务或保存草稿。{preview.blockers.join("、")}</p>}
				{(purge || !!count) && <label className="mt-3 block break-all">输入「{title}」确认
					<input className="mt-1 w-full rounded-lg border bg-transparent px-3 py-2 text-base" value={name} autoComplete="off"
						disabled={pending} onChange={event => setName(event.target.value)} />
				</label>}
				{error && <p role="alert" className="text-destructive mt-2 break-words">{error}</p>}
				<div className="mt-5 flex flex-wrap justify-end gap-2">
					<Dialog.Close disabled={pending} className="clearlooks-btn min-h-10 rounded-lg px-3" autoFocus>取消</Dialog.Close>
					{!purge && (error || !!preview?.blockers.length) && <button className="clearlooks-btn rounded-lg px-3"
						onClick={() => { setError(""); setPreview(undefined); retry(value => value + 1); }}>重新核对</button>}
					<button disabled={disabled} onClick={() => void submit()} className="min-h-10 rounded-lg bg-red-600 px-3 font-medium text-white disabled:opacity-50">
						{pending ? "处理中…" : purge ? "永久删除" : "移入回收站"}
					</button>
				</div>
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}

export function ProjectBin({ projects, connected }: { projects: DeletedProject[]; connected: boolean }) {
	const [pending, setPending] = useState("");
	const [purge, setPurge] = useState("");
	const target = projects.find(row => row.token === purge);
	async function restore(item: DeletedProject) {
		setPending(item.token);
		try {
			await projectAction("trash_restore", item.id, { token: item.token });
			toast.success("项目及对话已恢复到原位置");
		} catch (reason) { toast.error((reason as Error).message); }
		finally { setPending(""); }
	}
	return <>
		<h4 className="py-3 text-sm font-medium">项目</h4>
		{!projects.length && <p className="text-muted-foreground py-3 text-sm">最近没有删除的项目</p>}
		{projects.map(item => <div className="flex flex-wrap items-center gap-2 py-3 text-sm" key={item.token}>
			<div className="min-w-0 flex-[1_1_13rem] break-all">
				<div className="font-medium">{item.title}</div>
				<div className="text-muted-foreground mt-1 text-xs leading-5">{item.cwd}<br />
					{new Date(item.expiresAt).toLocaleString("zh-CN")} 到期</div>
				<details className="mt-1 text-xs"><summary className="cursor-pointer">{item.members.length} 条对话</summary>
					{item.members.map(member => <p className="py-1" key={member.id}>{member.title}</p>)}</details>
			</div>
			<div className="ml-auto flex gap-1">
				<button className="clearlooks-btn min-h-10 rounded-lg px-2" disabled={!connected || !!pending}
					onClick={() => void restore(item)}>{pending === item.token ? "恢复中…" : "整组恢复"}</button>
				<button className="clearlooks-btn text-destructive min-h-10 rounded-lg px-2" disabled={!connected || !!pending}
					onClick={() => setPurge(item.token)}>永久删除</button>
			</div>
		</div>)}
		{target && <RemoveProject project={target} close={() => setPurge("")} />}
	</>;
}
