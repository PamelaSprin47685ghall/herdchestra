import { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ChevronRightIcon, FolderIcon, FolderPlusIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { projectAction, type DeletedProject } from "./ProjectTrash";
import { projectFolders, type ProjectListing } from "../lib/project-folders";

export function ProjectFolders({ token, deleted = [], onClose, onOpen }: {
	deleted?: DeletedProject[];
	token: string | null;
	onClose: () => void;
	onOpen: (cwd: string) => void;
}) {
	const client = useMemo(() => projectFolders(token), [token]);
	const [listing, setListing] = useState<ProjectListing>();
	const [name, setName] = useState("");
	const [error, setError] = useState("");
	const [pending, setPending] = useState(false);
	const [revision, setRevision] = useState(0);
	const controller = useMemo(() => new AbortController(), [client, revision]);

	useEffect(() => {
		const { signal } = controller;
		setError("");
		setListing(undefined);
		client.folders(signal).then(value => {
			if (!signal.aborted) setListing(value);
		}).catch(reason => {
			if (!signal.aborted) setError(reason.message);
		});
		return () => controller.abort();
	}, [client, controller]);

	async function choose(action: "open" | "create", folder: string) {
		if (pending || !listing) return;
		setPending(true);
		setError("");
		try {
			const result = await client.select(action, folder, controller.signal);
			if (controller.signal.aborted) return;
			onClose();
			onOpen(result.cwd);
		} catch (reason) {
			if (!controller.signal.aborted) {
				setPending(false);
				setError((reason as Error).message);
			}
		}
	}

	async function recover(id: string, token?: string) {
		setPending(true);
		try {
			await projectAction(token ? "trash_restore" : "readd", id, { token });
			setRevision(value => value + 1);
		} catch (reason) { setError((reason as Error).message); }
		finally { setPending(false); }
	}

	const projects = listing?.names.map((name, index) => ({ name, project: listing.projects?.[index] }))
		.filter(item => !item.project?.archived) ?? [];
	return <Dialog.Root open onOpenChange={open => { if (!open && !pending) onClose(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
			<Dialog.Content className="bg-background text-foreground fixed top-1/2 left-1/2 z-50 flex max-h-[90dvh] w-[min(28rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-y-auto rounded-2xl border p-5 text-sm shadow-xl">
				<div className="flex items-center justify-between">
					<Dialog.Title className="text-base font-semibold">打开或新建项目</Dialog.Title>
					<Dialog.Close aria-label="关闭项目选择" disabled={pending} className="clearlooks-btn p-2"><XIcon className="size-4" /></Dialog.Close>
				</div>
				<Dialog.Description className="text-muted-foreground leading-5">
					在远程电脑的授权目录内新建会话。只打开你信任的项目，启动时可能加载项目配置。
				</Dialog.Description>
				<div className="bg-muted flex items-center gap-2 rounded-lg px-3 py-2">
					<FolderIcon className="size-4 shrink-0" />
					<span className="min-w-0 flex-1 break-all text-xs">{listing?.root ?? "项目目录"}</span>
					<button type="button" className="clearlooks-btn p-2" aria-label="刷新项目目录" disabled={pending}
						onClick={() => setRevision(value => value + 1)}><RefreshCwIcon className="size-4" /></button>
				</div>
				{error && <p role="alert" className="text-destructive break-words">{error}</p>}
				{listing ? <>
					<form className="flex shrink-0 gap-2" onSubmit={event => { event.preventDefault(); void choose("create", name.trim()); }}>
						<input aria-label="新项目名称" placeholder="新项目名称" autoComplete="off" value={name} disabled={pending}
							onChange={event => setName(event.target.value)} maxLength={120}
							className="bg-background min-w-0 flex-1 rounded-lg border px-3 py-2 text-base sm:text-sm" />
						<button disabled={pending || !name.trim()} className="bg-primary text-primary-foreground flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 font-medium disabled:opacity-45">
							<FolderPlusIcon className="size-4" />创建并打开
						</button>
					</form>
					<h3 className="text-muted-foreground mt-1 text-xs">已有项目</h3>
					<div className="max-h-[40dvh] min-h-12 overflow-y-auto overscroll-contain">
						{!projects.length && <p className="text-muted-foreground py-3 text-center">暂无未归档的项目。</p>}
						{projects.map(({ name: folder, project }) => <button key={folder} type="button" disabled={pending}
							className="hover:bg-accent flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left"
							onClick={() => void choose("open", folder)}>
							<FolderIcon className="text-muted-foreground size-4 shrink-0" />
							<span className="min-w-0 flex-1 break-all">{project?.displayName || folder}
								{project?.displayName && <span className="text-muted-foreground block text-xs">{folder}</span>}
							</span>
							<ChevronRightIcon className="text-muted-foreground size-4 shrink-0" />
						</button>)}
						{listing.canRecycle && deleted.map(item => <div className="flex items-center gap-2 py-2" key={item.id}>
							<span className="text-muted-foreground min-w-0 flex-1 break-all">{item.title} · 在回收站</span>
							<button className="clearlooks-btn min-h-10 rounded-lg px-2" disabled={pending}
								onClick={() => void recover(item.id, item.token)}>整组恢复</button>
						</div>)}
						{listing.retired?.map(item => <div className="flex items-center gap-2 py-2" key={item.projectId}>
							<span className="text-muted-foreground min-w-0 flex-1 break-all">{item.cwd}</span>
							<button className="clearlooks-btn min-h-10 rounded-lg px-2" disabled={pending}
								onClick={() => void recover(item.projectId)}>重新添加</button>
						</div>)}
					</div>
				</> : !error && <p role="status">正在读取项目目录…</p>}
				{pending && <p role="status">正在打开项目…</p>}
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}
