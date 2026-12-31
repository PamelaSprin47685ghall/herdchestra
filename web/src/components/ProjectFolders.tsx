import { useEffect, useMemo, useState } from "react";
import { DirectoryRefresh } from "./DirectoryRefresh";
import { NativeProjectFolders } from "./NativeProjectFolders";
import * as Dialog from "@radix-ui/react-dialog";
import { ChevronRightIcon, FolderIcon, FolderPlusIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { projectAction, type DeletedProject } from "./ProjectTrash";
import { projectFolders, type ProjectListing } from "../lib/project-folders";

export function ProjectFolders({ token, deleted = [], onClose, onOpen }: {
	deleted?: DeletedProject[];
	token: string | null;
	onClose: () => void;
	onOpen: (cwd: string, additionalSelections?: string[]) => void;
}) {
	const client = useMemo(() => projectFolders(token), [token]);
	const [listing, setListing] = useState<ProjectListing & { scanError?: string }>();
	const [browse, setBrowse] = useState(false);
	const [name, setName] = useState("");
	const [error, setError] = useState("");
	const [working, setPending] = useState(false);
	const [loading, setLoading] = useState(true);
	const pending = working || loading;
	const [revision, setRevision] = useState(0);
	const controller = useMemo(() => new AbortController(), [client, revision]);

	useEffect(() => setListing(undefined), [client]);
	useEffect(() => {
		const { signal } = controller;
		setError("");
		setLoading(true);
		client.folders(signal).then(value => {
			if (!signal.aborted) setListing(value);
		}).catch(reason => {
			if (!signal.aborted) setError(reason.message);
		}).finally(() => { if (!signal.aborted) setLoading(false); });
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
	return <Dialog.Root open onOpenChange={open => { if (!open && !working) onClose(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
			<Dialog.Content className={"bg-background text-foreground fixed top-1/2 left-1/2 z-50 flex max-h-[90dvh] w-[min(28rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-y-auto rounded-2xl border p-5 text-sm shadow-xl" + (listing?.native ? " h-[40rem]" : "")}>
				<div className="flex items-center justify-between">
					<Dialog.Title className="text-base font-semibold">打开或新建项目</Dialog.Title>
					<Dialog.Close aria-label="关闭项目选择" disabled={working} className="clearlooks-btn p-2"><XIcon className="size-4" /></Dialog.Close>
				</div>
				<Dialog.Description className="text-muted-foreground leading-5">
					{listing?.native ? "浏览运行 OMP 的电脑。打开后可能加载项目配置和扩展，请只打开可信目录。" :
						"在远程电脑的授权目录内新建会话。只打开你信任的项目，启动时可能加载项目配置。"}
				</Dialog.Description>
				{listing?.native && <div className="flex shrink-0 gap-2">
					<button type="button" className="clearlooks-btn min-h-11 flex-1" disabled={pending}
						aria-pressed={!browse} onClick={() => setBrowse(false)}>默认项目</button>
					<button type="button" className="clearlooks-btn min-h-11 flex-1" disabled={pending}
						aria-pressed={browse} onClick={() => setBrowse(true)}>浏览电脑</button>
				</div>}
				{listing?.native && browse ? <NativeProjectFolders client={client} listing={listing} signal={controller.signal}
					pending={pending} setPending={setPending} onOpen={(cwd, extras) => { onClose(); onOpen(cwd, extras); }} /> : <>
				<div className="bg-muted flex items-center gap-2 rounded-lg px-3 py-2">
					<FolderIcon className="size-4 shrink-0" />
					<span className="min-w-0 flex-1 break-all text-xs">{listing?.root ?? "项目目录"}</span>
					<DirectoryRefresh label="刷新项目目录" pending={pending}>
						<button type="button" className="clearlooks-btn grid size-11 shrink-0 place-items-center" aria-label="刷新项目目录" disabled={pending} onClick={() => setRevision(value => value + 1)}>
							<RefreshCwIcon aria-hidden="true" className="size-4" />
						</button>
					</DirectoryRefresh>
				</div>
				{listing?.scanError && <p role="alert" className="text-destructive break-words">{listing.scanError}</p>}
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
				</> : null}
				</>}
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}
