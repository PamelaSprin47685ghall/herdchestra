import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftIcon, ChevronRightIcon, DownloadIcon, FileIcon, FolderIcon, ImageIcon,
	Loader2Icon, RefreshCwIcon, SearchIcon, XIcon } from "lucide-react";
import type { BridgeClient } from "../protocol/client";
import * as Dialog from "@radix-ui/react-dialog";
import { createFileAccess, fileSize, type FileAccess, type FileItem, type FileList } from "../lib/workspace-files";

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

type PanelProps = { initialPath?: string; files: FileAccess; close: () => void };
type NativeSource = { sessionId: string; client: BridgeClient; token: string | null };
type Roots = { paths: string[]; choose: (path: string) => void; refresh: () => void };

export default function FilePanel({ native, ...props }: PanelProps & { native?: NativeSource }) {
	return native ? <NativePanel {...props} {...native} /> : <DirectoryPanel {...props} />;
}

function NativePanel({ files, client, sessionId, token, initialPath, close }: PanelProps & NativeSource) {
	const [paths, setPaths] = useState([files.cwd]);
	const [root, choose] = useState(files.cwd);
	const [revision, setRevision] = useState(0);
	const [state, setState] = useState<"loading" | "ready" | "error">("loading");
	const current = useMemo(() => createFileAccess(sessionId, files.cwd, token, root), [sessionId, files, token, root]);
	useEffect(() => () => current.dispose(), [current]);
	useEffect(() => {
		let active = true;
		client.sessionDirectories(sessionId, { action: "list" }).then(data => {
			if (!active) return;
			if (data.cwd !== files.cwd) throw new Error("workspace changed");
			const next = [files.cwd, ...data.paths];
			setPaths(next);
			choose(value => next.includes(value) ? value : files.cwd);
			setState("ready");
		}).catch(() => { if (active) setState("error"); });
		return () => { active = false; };
	}, [client, sessionId, files, revision]);
	const refresh = () => { setState("loading"); setRevision(n => n + 1); };
	return <DirectoryPanel key={root} files={current} initialPath={root === files.cwd ? initialPath : undefined}
		roots={{ paths, choose, refresh }} sourceState={state} close={close} />;
}

// Switching roots remounts this panel so searches, previews, selection and
// in-flight downloads can never carry over to another directory.
function DirectoryPanel({ files, close, initialPath, roots, sourceState = "ready" }: PanelProps & {
	roots?: Roots; sourceState?: "loading" | "ready" | "error";
}) {
	const [folder, setFolder] = useState(() => initialPath?.split("/").slice(0,-1).join("/") ?? "");
	const [search, setSearch] = useState("");
	const [revision, setRevision] = useState(0);
	const [listing, setListing] = useState<FileList | null>(null);
	const [error, setError] = useState("");
	const [preview, setPreview] = useState<FileItem | null>(null);
	const [selected, setSelected] = useState<string[]>([]);
	const [preparing, setPreparing] = useState(false);
	const [downloadError, setDownloadError] = useState("");
	const viewport = useRef<HTMLDivElement>(null);
	const date = useMemo(() => new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" }), []);
	const crumbs = folder ? folder.split("/") : [];
	const root = files.cwd.split("/").filter(Boolean).pop() || files.cwd;
	const query = search.trim();

	useEffect(() => {
		if (sourceState !== "ready") {
			setListing(null);
			setError(sourceState === "error" ? "无法确认当前会话目录，请检查连接并刷新。" : "");
			return;
		}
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
	}, [files, folder, query, revision, sourceState]);

	function navigate(path: string) {
		setSearch("");
		setDownloadError("");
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
				<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
				<Dialog.Content data-slot="file-panel"
					onEscapeKeyDown={event => { if (preview) { event.preventDefault(); setPreview(null); } }}
					className="bg-background text-foreground fixed inset-y-0 right-0 z-50 flex h-dvh w-full flex-col border-l shadow-xl sm:max-w-[30rem]">
					<div className="flex items-center gap-2 px-4 pt-4 pb-3">
						{preview ? <button type="button" aria-label="返回文件列表" onClick={() => setPreview(null)}><ArrowLeftIcon /></button>
							: <FolderIcon aria-hidden className="ml-1 size-5" />}
						<Dialog.Title className="flex-1 text-base font-semibold">{preview ? "图片预览" : "工作目录"}</Dialog.Title>
						{!preview && <button type="button" aria-label="刷新文件列表" onClick={() => { setSelected([]); if (roots) roots.refresh(); else setRevision(n => n + 1); }}><RefreshCwIcon /></button>}
						<Dialog.Close aria-label="关闭文件浏览器"><XIcon /></Dialog.Close>
					</div>
					<Dialog.Description className="sr-only">只读浏览 {files.cwd}，不会切换会话的工作目录。</Dialog.Description>
					{preview && <Preview files={files} item={preview} />}
					<div className={preview ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
						{roots && roots.paths.length > 1 && <label className="mx-4 mb-3 flex items-center gap-2 text-sm">
							<span className="shrink-0">会话目录</span>
							<select className="bg-background min-h-11 min-w-0 flex-1 truncate rounded-lg border px-2 text-base"
								aria-label="切换文件目录" value={files.cwd} disabled={sourceState !== "ready"}
								onChange={event => roots.choose(event.target.value)}>
								{roots.paths.map((path, index) => <option key={path} value={path}>{index ? "附加" : "主目录"} · {path}</option>)}
							</select>
						</label>}
						<nav aria-label="文件路径" className="flex flex-wrap items-center gap-1 px-4 pb-2 text-sm">
							{[root, ...crumbs].map((name, i) => (
								<span key={i} className="flex min-w-0 items-center">
									{i > 0 && <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0" />}
									<button type="button" title={i ? name : files.cwd} className="truncate px-1"
										aria-current={i === crumbs.length ? "page" : undefined}
										onClick={() => navigate(crumbs.slice(0, i).join("/"))}>{name}</button>
								</span>
							))}
						</nav>
						<label className="bg-muted/70 mx-5 mb-3 flex items-center gap-2 rounded-lg border px-3 py-2 focus-within:border-current">
							<SearchIcon className="text-muted-foreground size-4" />
							<input type="search" aria-label="搜索文件名" placeholder="搜索此目录和子目录" value={search}
								onChange={event => setSearch(event.target.value)} className="w-full min-w-0 bg-transparent text-base outline-none sm:text-sm" />
						</label>
						<div ref={viewport} className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t px-3 py-2">
							{error ? <p role="alert" className="text-destructive p-5 text-sm">{error}</p> : !listing ?
								<p role="status" className="text-muted-foreground p-5 text-center text-sm">正在读取…</p>
								: !listing.items.length && <p className="text-muted-foreground p-5 text-center text-sm">{query ? "没有匹配的文件" : "没有可显示的文件"}</p>}
							{listing?.items.map(item => {
								const Icon = item.directory ? FolderIcon : item.image ? ImageIcon : FileIcon;
								const checked = selected.includes(item.path);
								const detail = [query && item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "",
									item.directory ? "文件夹" : fileSize(item.size), date.format(item.modified)]
									.filter(Boolean).join(" · ");
								return (
									<div key={item.path} className="hover:bg-accent flex items-center rounded-lg" data-selected={checked || undefined}>
										<label className="grid h-12 w-9 shrink-0 cursor-pointer place-items-center">
											<input type="checkbox" aria-label={"选择 " + item.path} checked={checked} disabled={preparing || (!checked && selected.length >= 500)}
												onChange={() => setSelected(prev => checked ? prev.filter(path => path !== item.path) : [...prev, item.path])} />
										</label>
										<button type="button" className="flex min-w-0 flex-1 items-center gap-3 py-2 text-left" title={item.path}
											onClick={() => item.directory ? navigate(item.path) : item.image ? setPreview(item) : void download([item.path])}>
											<Icon className={item.directory ? "size-5 shrink-0 text-amber-500" : "text-muted-foreground size-5 shrink-0"} />
											<span className="min-w-0">
												<span className="block truncate text-sm font-medium">{item.name}</span>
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
							<span className="text-muted-foreground flex-1 text-xs">不含隐藏项、依赖目录及受限文件。</span>}
						<button type="button" data-primary="true" className="clearlooks-btn ml-auto shrink-0 px-4"
							disabled={preparing || (!preview && !selected.length)}
							onClick={() => void download(preview ? [preview.path] : selected)}>
							{preparing ? "准备中…" : preview ? "下载原图" : "下载所选"}
						</button>
					</div>
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
