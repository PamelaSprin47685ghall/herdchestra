import { useState } from "react";
import { ArrowUp, ChevronRight, Folder, FolderPlus, House, Star } from "lucide-react";
import { lastOpened, type NativeDirectory, type ProjectListing, type projectFolders } from "../lib/project-folders";

const row = "flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-accent disabled:opacity-45";
const field = "bg-background min-w-0 flex-1 rounded-lg border px-3 py-2 text-base sm:text-sm";
const primary = "bg-primary text-primary-foreground min-h-11 rounded-lg px-3 py-2 font-medium disabled:opacity-45";

export function NativeProjectFolders({ listing, client, signal, pending, setPending, onOpen, onAttach, attachLabel }: {
	attachLabel?: string;
	listing: ProjectListing;
	client: ReturnType<typeof projectFolders>;
	signal: AbortSignal;
	pending: boolean;
	setPending: (pending: boolean) => void;
} & ({ onOpen: (cwd: string, additionalSelections?: string[]) => void; onAttach?: never }
	| { onOpen?: never; onAttach: (selection: string) => Promise<void> })) {
	const [directory, setDirectory] = useState<NativeDirectory>();
	const [path, setPath] = useState("");
	const [favorites, setFavorites] = useState(listing.favorites ?? []);
	const [hidden, setHidden] = useState(false);
	const [filter, setFilter] = useState("");
	const [name, setName] = useState("");
	const [creating, setCreating] = useState(false);
	const [extras, setExtras] = useState<NativeDirectory[]>([]);
	const [primaryFolder, setPrimaryFolder] = useState<NativeDirectory>();
	const [error, setError] = useState("");
	const recent = listing.projects?.filter(project => !project.archived && lastOpened(project))
		.sort((a, b) => lastOpened(b) - lastOpened(a)).slice(0, 8) ?? [];
	const matches = directory?.names.filter(item => item.toLowerCase().includes(filter.toLowerCase())) ?? [];
	const edited = directory && path !== directory.cwd;

	async function run(action: () => Promise<void>) {
		if (pending || signal.aborted) return;
		setPending(true);
		setError("");
		try { await action(); }
		catch (reason) { if (!signal.aborted) setError((reason as Error).message); }
		finally { if (!signal.aborted) setPending(false); }
	}
	function browse(target: string, showHidden = hidden) {
		void run(async () => {
			const next = await client.browse(target, showHidden, signal);
			if (signal.aborted) return;
			setDirectory(next);
			setPath(next.cwd);
			setHidden(showHidden);
			setFilter("");
			if (!primaryFolder) {
				setCreating(false);
				setName("");
			}
		});
	}
	function favorite(target: string, enabled: boolean) {
		void run(async () => {
			await client.favorite(directory?.selection, target, enabled, signal);
			if (!signal.aborted) setFavorites(enabled ? [...favorites, target] : favorites.filter(item => item !== target));
		});
	}
	function switchPicker(next?: NativeDirectory) {
		setPrimaryFolder(next);
		setDirectory(primaryFolder);
		setPath(primaryFolder?.cwd ?? "");
		setFilter("");
		setError("");
	}
	const selectedPath = directory && (creating && !primaryFolder
		? directory.cwd.replace(/\/$/, "") + "/" + name.trim() : directory.cwd);
	const duplicate = Boolean(selectedPath && ((!creating && primaryFolder?.cwd === selectedPath) ||
		extras.some(item => item.cwd === selectedPath)));
	function open() {
		if (!directory || edited || duplicate || (!primaryFolder && creating && !name.trim())) return;
		if (primaryFolder) {
			setExtras([...extras, directory]);
			switchPicker();
			return;
		}
		void run(async () => {
			if (onAttach) return onAttach(directory.selection);
			const additionalSelections = extras.map(item => item.selection);
			const input = { selection: directory.selection, ...(extras.length && { additionalSelections }), ...(creating && { name: name.trim() }) };
			const result = await client.native(input, signal);
			if (!signal.aborted) onOpen(result.cwd, additionalSelections);
		});
	}
	const saved = directory && favorites.includes(directory.cwd);
	return <>
		{primaryFolder && <div className="flex items-center gap-2">
			<button type="button" className="clearlooks-btn min-h-10 px-2" disabled={pending} onClick={() => switchPicker()}>返回</button>
			<span className="min-w-0 flex-1"><strong>选择附加目录</strong>
				<span className="text-muted-foreground block truncate text-xs">主目录 {primaryFolder.cwd}{creating && "/" + name.trim()}</span>
			</span>
		</div>}
		<form className="flex shrink-0 gap-2" onSubmit={event => { event.preventDefault(); browse(path); }}>
			<input className={field} aria-label="电脑上的文件夹路径" placeholder="输入绝对路径或 ~/…" value={path}
				disabled={pending} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={event => setPath(event.target.value)} />
			<button className="clearlooks-btn min-h-11 px-3" disabled={!path || pending}>{directory && !edited ? "刷新" : "前往"}</button>
		</form>
		{error && <p role="alert" className="text-destructive break-words">{error}</p>}
		{!directory ? <div className="min-h-24 overflow-y-auto overscroll-contain">
			<button className={row} disabled={pending} onClick={() => browse(listing.root)}>
				<Folder className="size-4 shrink-0" /><span className="break-all">默认项目目录 · {listing.root}</span>
				<ChevronRight className="ml-auto size-4 shrink-0" />
			</button>
			<button className={row} disabled={pending} onClick={() => browse("~")}>
				<House className="size-4 shrink-0" />个人主目录<ChevronRight className="ml-auto size-4" />
			</button>
			{favorites.length > 0 && <h3 className="text-muted-foreground mt-3 px-2 text-xs">收藏位置</h3>}
			{favorites.map(item => <div key={item} className="flex items-center">
				<button className={row + " min-w-0 break-all"} disabled={pending} onClick={() => browse(item)}>{item}</button>
				<button aria-label={"取消收藏 " + item} className="clearlooks-btn p-3" disabled={pending} onClick={() => favorite(item, false)}>
					<Star className="size-4 fill-current" />
				</button>
			</div>)}
			{recent.length > 0 && <h3 className="text-muted-foreground mt-3 px-2 text-xs">最近打开</h3>}
			{recent.map(item => <button key={item.projectId} className={row} disabled={pending} onClick={() => browse(item.cwd)}>
				<Folder className="size-4 shrink-0" />
				<span className="break-all">{item.displayName && <strong className="block">{item.displayName}</strong>}{item.cwd}</span>
			</button>)}
		</div> : <>
			<div className="flex items-center gap-1">
				<button className="clearlooks-btn px-2 py-3" disabled={pending} onClick={() => {
					setDirectory(undefined); setPath(""); setError(""); if (!primaryFolder) setCreating(false);
				}}>位置</button>
				<button className="clearlooks-btn p-3" aria-label="上一级" disabled={pending || directory.parent === directory.cwd}
					onClick={() => browse(directory.parent)}><ArrowUp className="size-4" /></button>
				<nav aria-label="当前路径" className="flex min-w-0 flex-1 flex-wrap items-center text-xs">
					<button className="min-h-9 px-1 hover:underline" disabled={pending} onClick={() => browse("/")}>/</button>
					{directory.cwd.split("/").filter(Boolean).map((part, i, parts) =>
						<button key={i} className="min-h-9 max-w-full break-all px-1 hover:underline" disabled={pending}
							onClick={() => browse("/" + parts.slice(0, i + 1).join("/"))}>
							{part}{i < parts.length - 1 && " /"}
						</button>)}
				</nav>
				<button aria-label={saved ? "取消收藏" : "收藏此目录"} className="clearlooks-btn p-3" disabled={pending}
					onClick={() => favorite(directory.cwd, !saved)}><Star className={saved ? "size-4 fill-current" : "size-4"} /></button>
			</div>
			{(!creating || primaryFolder) && <>
				<div className="flex items-center gap-2">
					<input type="search" className={field} aria-label="筛选子目录" placeholder="筛选子目录" value={filter}
						onChange={event => setFilter(event.target.value)} />
					<label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={hidden} disabled={pending}
						onChange={event => browse(directory.cwd, event.target.checked)} />显示隐藏目录</label>
				</div>
				<div key={directory.selection} className="max-h-[34dvh] min-h-14 overflow-y-auto overscroll-contain border-y">
					{directory.truncated && <p className="text-muted-foreground p-2">只扫描了前 10,000 项。找不到时可直接输入完整路径。</p>}
					{matches.length === 0 && !directory.truncated && <p className="text-muted-foreground py-4 text-center">{filter ? "没有匹配的目录" : "没有可见的子目录"}</p>}
					{matches.slice(0, 200).map(item => <button key={item} disabled={pending} className={row}
						onClick={() => browse(directory.cwd.replace(/\/$/, "") + "/" + item)}>
						<Folder className="size-4 shrink-0" /><span className="flex-1 break-all">{item}</span><ChevronRight className="size-4 shrink-0" />
					</button>)}
					{matches.length > 200 && <p className="text-muted-foreground p-2">仅显示前 200 项，请输入名称筛选。</p>}
				</div>
			</>}
			{edited && <p role="status">路径已编辑，请点「前往」确认位置。</p>}
			{!onAttach && !primaryFolder && <div className="shrink-0 border-t pt-1">
				<div className="flex items-center justify-between gap-2">
					<span className="text-muted-foreground text-xs">{extras.length ? `附加目录 · ${extras.length}` : "多目录会话（可选）"}</span>
					<button type="button" className="clearlooks-btn min-h-10 px-2" disabled={pending || edited || extras.length >= 32}
						onClick={() => switchPicker(directory)}>添加附加目录</button>
				</div>
				{extras.length > 0 && <ul className="max-h-28 overflow-y-auto">
					{extras.map(item => <li key={item.selection} className="flex items-center gap-2">
						<span className="min-w-0 flex-1 break-all text-xs">{item.cwd}</span>
						<button className="clearlooks-btn min-h-10 px-2" disabled={pending}
							onClick={() => setExtras(extras.filter(other => other !== item))}>移除</button>
					</li>)}
				</ul>}
			</div>}
			{duplicate && <p role="status">这个文件夹已经在当前选择中。</p>}
			<form className="flex shrink-0 flex-col gap-2" onSubmit={event => { event.preventDefault(); open(); }}>
				{creating && !primaryFolder && <input className={field} placeholder="在当前目录中新建文件夹" aria-label="新项目名称"
					value={name} disabled={pending} onChange={event => setName(event.target.value)} />}
				<div className="flex gap-2">
					{!onAttach && !primaryFolder && <button type="button" className="clearlooks-btn flex items-center gap-1 px-3 disabled:opacity-45"
						disabled={pending || !directory.writable || edited} onClick={() => setCreating(!creating)}>
						{creating ? "取消新建" : <><FolderPlus className="size-4" />新建项目</>}
					</button>}
					<button className={primary + " flex-1"} disabled={pending || edited || duplicate || (!primaryFolder && creating && !name.trim())}>
						{primaryFolder ? "加入附加目录" : onAttach ? (attachLabel ?? "添加到当前会话") : creating ? "创建并打开" : "打开当前文件夹"}
					</button>
				</div>
			</form>
		</>}
	</>;
}
