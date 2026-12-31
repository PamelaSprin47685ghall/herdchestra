import { type ReactNode, createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftIcon, ChevronRightIcon, DownloadIcon, FileIcon, FolderIcon, ImageIcon,
	Loader2Icon, RefreshCwIcon, SearchIcon, XIcon } from "lucide-react";
import { SidePanel } from "./SidePanel";
import * as Dialog from "@radix-ui/react-dialog";
import { fileSize, type FileAccess, type FileItem, type FileList } from "../lib/workspace-files";

export const RootSelector = createContext<{
	refresh: () => void;
	render: (folder: string, identity: string | undefined, navigate: (path: string) => void) => ReactNode;
} | null>(null);

function Preview({ files, item }: { files: FileAccess; item: FileItem }) {
	const [url, setUrl] = useState("");
	const [error, setError] = useState("");
	useEffect(() => {
		const controller = new AbortController();
		let src: string | undefined;
		files.preview(item.path, controller.signal).then(blob => {
			if (controller.signal.aborted) return;
			// SVG is displayed only as an image. A data URL also avoids giving
			// "Open image in new tab" a document on the workbench origin.
			if (blob.type === "image/svg+xml") {
				const reader = new FileReader();
				reader.onload = () => {
					if (!controller.signal.aborted) setUrl(String(reader.result));
				};
				reader.onerror = () => setError("无法读取 SVG 图片。");
				controller.signal.addEventListener("abort", () => reader.abort(), { once: true });
				reader.readAsDataURL(blob);
				return;
			}
			src = URL.createObjectURL(blob);
			setUrl(src);
		}).catch(reason => {
			if (!controller.signal.aborted) setError(reason.message);
		});
		return () => {
			controller.abort();
			if (src) URL.revokeObjectURL(src);
		};
	}, [files, item.path]);
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-3 p-5">
			<div className="break-all text-sm font-medium">{item.name}</div>
			<div className="bg-muted/50 grid min-h-0 flex-1 place-items-center rounded-xl p-2">
				{error ? <p role="alert" className="text-muted-foreground text-sm">{error}</p>
					: url ? <img src={url} alt={item.name} className="h-full min-h-0 w-full object-contain"
						onError={() => setError("无法显示该图片，请检查格式或下载原文件。")} />
						: <Loader2Icon className="size-5 animate-spin" />}
			</div>
			<p className="text-muted-foreground text-xs">{fileSize(item.size)} · {new Date(item.modified).toLocaleString("zh-CN")}</p>
		</div>
	);
}

export default function FilePanel({ files, close, initialPath }: { initialPath?: string; files: FileAccess; close: () => void }) {
	const [folder, setFolder] = useState(() => initialPath?.split("/").slice(0,-1).join("/") ?? "");
	const [search, setSearch] = useState("");
	const roots = useContext(RootSelector);
	const [revision, setRevision] = useState(0);
	const [listing, setListing] = useState<FileList | null>(null);
	const [error, setError] = useState("");
	const [preview, setPreview] = useState<FileItem | null>(null);
	const [selected, setSelected] = useState<string[]>([]);
	const [target, setTarget] = useState(initialPath);
	const [preparing, setPreparing] = useState(false);
	const [downloadError, setDownloadError] = useState("");
	const body = useRef<HTMLDivElement>(null);
	const viewport = useRef<HTMLDivElement>(null);
	const date = useMemo(() => new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" }), []);
	const crumbs = folder ? folder.split("/") : [];
	const root = files.cwd.split("/").filter(Boolean).pop() || files.cwd;
	const query = search.trim();

	useEffect(() => {
		body.current?.scrollTo(0, 0);
	}, [files, folder]);

	useEffect(() => {
		const controller = new AbortController();
		setListing(null);
		setError("");
		viewport.current?.scrollTo(0, 0);
		const timer = window.setTimeout(() => {
			files.list(folder, query, controller.signal).then(result => {
				if (!controller.signal.aborted) setListing(result);
			}).catch(reason => {
				if (!controller.signal.aborted) setError(reason.message);
			});
		}, query ? 250 : 0);
		return () => { window.clearTimeout(timer); controller.abort(); };
	}, [files, folder, query, revision]);

	useEffect(() => {
		if (listing && target) viewport.current?.querySelector('[data-revealed="true"]')?.scrollIntoView({ block: "nearest" });
	}, [listing, target]);

	function navigate(path: string) {
		setTarget(undefined);
		setSearch("");
		setDownloadError("");
		if (path !== folder) setListing(null);
		setFolder(path);
	}

	async function download(paths: string[]) {
		if (preparing) return;
		setDownloadError("");
		setPreparing(true);
		try {
			await files.download(paths);
			if (paths === selected) setSelected([]);
		} catch (reason) {
			if (reason instanceof Error && reason.name !== "AbortError") setDownloadError(reason.message);
		} finally {
			setPreparing(false);
		}
	}

	return (
		<Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
			<Dialog.Portal>
				<SidePanel data-slot="file-panel"
					onEscapeKeyDown={event => { if (preview) { event.preventDefault(); setPreview(null); } }}>
					<div className="flex items-center gap-2 px-4 pt-4 pb-3">
						{preview ? <button type="button" aria-label="返回文件列表" onClick={() => setPreview(null)}><ArrowLeftIcon /></button>
							: <FolderIcon aria-hidden className="ml-1 size-5" />}
						<Dialog.Title className="flex-1 text-base font-semibold">{preview ? "图片预览" : "浏览文件"}</Dialog.Title>
						{!preview && <button type="button" aria-label="刷新文件列表" onClick={() => { setSelected([]); roots?.refresh(); setRevision(n => n + 1); }}><RefreshCwIcon /></button>}
						<Dialog.Close aria-label="关闭文件浏览器"><XIcon /></Dialog.Close>
					</div>
					<Dialog.Description className="sr-only">只读浏览 {files.cwd}，不会切换会话的工作目录。</Dialog.Description>
					{preview && <Preview files={files} item={preview} />}
					{/* In a short viewport the path controls and results scroll together. */}
					<div ref={body} className={preview ? "hidden" : "flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [@media(max-height:36rem)]:block"}>
						{roots ? roots.render(folder, listing?.identity, navigate) : <nav aria-label="文件路径" className="flex flex-wrap items-center gap-1 px-4 pb-2 text-sm">
							{[root, ...crumbs].map((name, i) => (
								<span key={i} className="flex min-w-0 items-center">
									{i > 0 && <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />}
									<button type="button" title={i ? name : files.cwd} className="truncate px-1"
										aria-current={i === crumbs.length ? "page" : undefined}
										onClick={() => navigate(crumbs.slice(0, i).join("/"))}>{name}</button>
								</span>
							))}
						</nav>}
						<label className="bg-muted/70 mx-5 mb-3 flex items-center gap-2 rounded-lg border px-3 py-2 focus-within:border-current">
							<SearchIcon className="text-muted-foreground size-4" />
							<input type="search" aria-label="搜索文件名" placeholder="搜索此目录和子目录" value={search}
								onChange={event => { setTarget(undefined); setSearch(event.target.value); }} className="w-full min-w-0 bg-transparent text-base outline-none sm:text-sm" />
						</label>
						<div ref={viewport} className="min-h-28 flex-1 overflow-y-auto border-t px-3 py-2">
							{error ? <p role="alert" className="text-destructive p-5 text-sm">{error}</p> : !listing ?
								<p role="status" className="text-muted-foreground p-5 text-center text-sm">正在读取…</p>
								: !listing.items.length && <p className="text-muted-foreground p-5 text-center text-sm">{query ? "没有匹配的文件" : "没有可显示的文件"}</p>}
							{listing && target && !listing.items.some(item => item.path === target) && <p role="status" className="text-muted-foreground p-3 text-sm">当前列表未找到该文件。</p>}
							{listing?.items.map(item => {
								const Icon = item.directory ? FolderIcon : item.image ? ImageIcon : FileIcon;
								const checked = selected.includes(item.path);
								const detail = [
									item.directory ? "文件夹" : fileSize(item.size), date.format(item.modified),
									query && item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : ""]
									.filter(Boolean).join(" · ");
								return (
									<div key={item.path} data-revealed={item.path === target || undefined} className="hover:bg-accent data-[revealed=true]:bg-accent flex items-center rounded-lg" data-selected={checked || undefined}>
										<label className="grid h-12 w-11 shrink-0 cursor-pointer place-items-center">
											<input type="checkbox" aria-label={"选择 " + item.path} checked={checked} disabled={preparing || (!checked && selected.length >= 500)}
												onChange={() => setSelected(prev => checked ? prev.filter(path => path !== item.path) : [...prev, item.path])} />
										</label>
										<button type="button" className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-2 text-left" title={(item.directory ? "打开文件夹 " : item.image ? "预览 " : "下载 ") + item.path}
											onClick={() => item.directory ? navigate(item.path) : item.image ? setPreview(item) : void download([item.path])}>
											<Icon className={item.directory ? "size-5 shrink-0 text-amber-500" : "text-muted-foreground size-5 shrink-0"} />
											<span className="min-w-0">
												<span className="line-clamp-2 break-all text-sm font-medium sm:block sm:truncate">{item.name}</span>
												<span className="text-muted-foreground block truncate text-xs">{detail}</span>
											</span>
										</button>
										<button type="button" aria-label={(item.directory ? "打包下载 " : "下载 ") + item.path}
											disabled={preparing} onClick={() => void download([item.path])}><DownloadIcon /></button>
									</div>
								);
							})}
							{listing?.truncated && <p className="text-muted-foreground p-3 text-xs">仅显示前 2000 项，请缩小搜索范围。</p>}
						</div>
					</div>
					{downloadError && <p role="alert" className="text-destructive px-5 py-2 text-sm">{downloadError}</p>}
					<div className="flex items-center gap-2 border-t px-5 py-3 text-sm">
						{preview ? <span className="flex-1" /> : selected.length ?
							<button type="button" onClick={() => setSelected([])}>清空选择（{selected.length}）</button> :
							<span className="text-muted-foreground flex-1 text-xs">{roots ? "可浏览本机账户有权读取的文件。浏览不会发送给模型，移除不会删除文件。" : "只读浏览，不会修改磁盘文件。"}</span>}
						<button type="button" data-primary="true" className="clearlooks-btn ml-auto shrink-0 px-4"
							disabled={preparing || (!preview && !selected.length)}
							onClick={() => void download(preview ? [preview.path] : selected)}>
							{preparing ? "准备中…" : preview ? "下载原图" : "下载所选"}
						</button>
					</div>
				</SidePanel>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
