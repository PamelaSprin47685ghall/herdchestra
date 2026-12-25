import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArchiveIcon, FolderUpIcon, Loader2Icon, XIcon } from "lucide-react";
import { archive, archiveName, defaults, folder, prepare, projectClient, walkFolder, type Options, type Source, type Progress } from "../lib/project-import";
import { fileSize } from "../lib/workspace-files";

const accept = ".zip,.tar,.tar.gz,.tgz,.tar.bz2,.tar.xz";
const filters: [keyof Options, string][] = [
	["gitignore", "遵循 .gitignore"], ["generated", "排除常见依赖和构建目录"],
	["git", "包含 .git 仓库"], ["private", "包含 .env、密钥等敏感配置"],
];
type Client = ReturnType<typeof projectClient>;
type Job = Awaited<ReturnType<Client["start"]>>;
const button = "clearlooks-btn px-3 py-2 text-sm disabled:opacity-50";

export function useProjectImport(token: string | null, closeSidebar: () => void, openSession: (cwd: string) => void, activeCwd?: string | null) {
	const client = useMemo(() => projectClient(token), [token]);
	const [open, setOpen] = useState(false);
	const [info, setInfo] = useState<Awaited<ReturnType<Client["info"]>>>();
	const [source, setSource] = useState<Source>();
	const [name, setName] = useState("");
	const [options, setOptions] = useState(defaults);
	const [data, setData] = useState<Awaited<ReturnType<typeof prepare>>>();
	const [error, setError] = useState("");
	const [scanStatus, setScanStatus] = useState("");
	const [scanning, setScanning] = useState(false);
	const [running, setRunning] = useState(false);
	const [job, setJob] = useState<Job>();
	const [progress, setProgress] = useState<Progress>();
	const [done, setDone] = useState("");
	useEffect(() => {
		if (done && activeCwd === done) setDone("");
	}, [done, activeCwd]);
	const controller = useRef<AbortController | null>(null);
	const folderInput = useRef<HTMLInputElement>(null);
	const archiveInput = useRef<HTMLInputElement>(null);
	const show = () => { closeSidebar(); setOpen(true); };
	const reset = () => {
		setSource(undefined); setData(undefined); setScanStatus(""); setName(""); setOptions(defaults);
		setError(""); setProgress(undefined); setJob(undefined); setDone("");
	};
	useEffect(() => () => controller.current?.abort(), []);
	useEffect(() => {
		if (!open || info) return;
		setError("");
		const abort = new AbortController();
		client.info(abort.signal).then(setInfo).catch(e => { if (!abort.signal.aborted) setError(e.message); });
		return () => abort.abort();
	}, [open, client, info]);

	useEffect(() => {
		if (!source || !info) return;
		const abort = new AbortController();
		const { signal } = abort;
		setError("");
		prepare(source, options, {
			signal,
			progress: (done, total) => setScanStatus(`${done.toLocaleString()} / ${total.toLocaleString()} 项`),
		}).then(value => { if (!signal.aborted) setData(value); })
			.catch(e => { if (!signal.aborted) setError(e.message); });
		return () => abort.abort();
	}, [source, options, info]);

	function changeFilters(next: Options) {
		if (next === options) return;
		setData(undefined);
		setScanStatus("");
		setOptions(next);
	}

	const choose = useCallback(async (read: () => Source | Promise<Source>) => {
		reset(); setScanning(true);
		try {
			const next = await read();
			setSource(next); setName(next.name);
		} catch (e) { setError((e as Error).message); }
		finally { setScanning(false); }
	}, []);

	useEffect(() => {
		const drag = (event: DragEvent) => {
			if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
		};
		const drop = (event: DragEvent) => {
			const transfer = event.dataTransfer;
			if (!transfer || transfer.items.length !== 1) return;
			const entry = transfer.items[0].webkitGetAsEntry?.();
			const file = transfer.files[0];
			if (!entry?.isDirectory && (!file || !archiveName(file.name))) return;
			event.preventDefault();
			closeSidebar(); setOpen(true);
			if (running || scanning || job) return;
			void choose(() => entry?.isDirectory ? walkFolder(entry) : archive(file));
		};
		window.addEventListener("dragover", drag, true);
		window.addEventListener("drop", drop, true);
		return () => {
			window.removeEventListener("dragover", drag, true);
			window.removeEventListener("drop", drop, true);
		};
	}, [running, scanning, job, choose, closeSidebar]);

	async function upload() {
		if (!source || !data || !info || running) return;
		const abort = new AbortController();
		controller.current = abort;
		setRunning(true); setError(""); setProgress(undefined);
		try {
			const task = job ?? await client.start(name.trim(), source.kind, data, info);
			setJob(task);
			const result = await task.run(abort.signal, setProgress);
			reset(); setDone(result.cwd); setOpen(false);
			openSession(result.cwd);
		} catch (e) {
			if (!abort.signal.aborted) {
				if (e instanceof Error && e.name === "ImportRejected") setJob(undefined);
				setError((e as Error).message);
			}
		} finally { setRunning(false); controller.current = null; }
	}
	async function cancel() {
		try {
			if (job) await job.cancel();
			reset();
		} catch (e) { setError((e as Error).message); }
	}
	const percent = data && progress && data.blob.size ? Math.floor(progress.sent * 100 / data.blob.size) : 0;
	const finishing = running && progress?.finishing;
	const status = finishing ? "正在校验并导入…" : running ? "正在上传 " + percent + "%" : error ? "上传未完成" : "上传已暂停";
	const large = info && data && data.blob.size > info.limit;
	return { show, dialog: <>
		{!open && (job || scanning || done) && <button type="button"
			className="bg-background fixed top-14 right-4 z-40 max-w-[85vw] truncate rounded-xl border px-4 py-2 text-sm shadow-md"
			onClick={show}>{done ? "已导入 " + done.split("/").at(-1) : scanning ? "正在扫描…" : status + " · " + name}</button>}
		<Dialog.Root open={open} onOpenChange={value => { setOpen(value); if (!value && done) reset(); }}>
			<Dialog.Portal>
				<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
				<Dialog.Content className="bg-background text-foreground fixed top-1/2 left-1/2 z-50 flex max-h-[90dvh] w-[min(29rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-2xl border p-5 shadow-xl">
					<div className="flex items-center justify-between">
						<Dialog.Title className="text-base font-medium">导入项目</Dialog.Title>
						<Dialog.Close aria-label="关闭导入面板" className="clearlooks-btn p-2"><XIcon className="size-4" /></Dialog.Close>
					</div>
					<Dialog.Description className="text-muted-foreground text-sm">
						{done ? "项目已保存。若会话未打开，可在这里重试。" : "导入到服务器并新建会话。只选择你信任的项目，项目配置可能会在启动时加载。"}
					</Dialog.Description>
					{done ? <><p className="text-sm break-all">{done}</p>
						<button className={button} onClick={() => { openSession(done); reset(); setOpen(false); }}>在项目中新建会话</button>
					</> : scanning ? <p>正在扫描目录…</p> : !source ? <>
						<input hidden type="file" ref={el => { folderInput.current = el; el?.setAttribute("webkitdirectory", ""); }}
							multiple onChange={e => { const files = Array.from(e.target.files ?? []); e.target.value = ""; if (files.length) void choose(() => folder(files)); }} />
						<input hidden type="file" accept={accept} ref={archiveInput}
							onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void choose(() => archive(file)); }} />
						<div className="grid grid-cols-2 gap-2">
							<button className="hover:bg-accent flex flex-col items-center gap-2 rounded-xl border py-5 text-sm" onClick={() => folderInput.current?.click()}><FolderUpIcon className="size-5"/>选择文件夹</button>
							<button className="hover:bg-accent flex flex-col items-center gap-2 rounded-xl border py-5 text-sm" onClick={() => archiveInput.current?.click()}><ArchiveIcon className="size-5"/>选择压缩包</button>
						</div>
						<p className="text-muted-foreground text-xs leading-5">也可拖入一个文件夹、ZIP、TAR 或 TAR.GZ。上限 16 GiB。刷新后重新选择相同文件和选项，可在 24 小时内续传。</p>
					</> : <>
						<label className="grid gap-1.5 text-sm">项目名称
							<input disabled={!!job || running} className="bg-background w-full rounded-lg border px-3 py-2" value={name} onChange={e => setName(e.target.value)}/>
							<span className="text-muted-foreground text-xs break-all">{info?.root}/{name.trim()}</span>
						</label>
						{source.kind === "folder" ? <fieldset disabled={!!job || running} className="grid gap-2 text-sm">
							<div className="flex justify-between gap-2 text-xs text-muted-foreground">
								<button className="underline" onClick={() => changeFilters(defaults)}>恢复推荐过滤</button>
								<button className="underline" onClick={() => changeFilters({ generated: false, gitignore: false, private: true, git: true })}>包含全部文件</button>
							</div>
							{filters.map(([key, label]) => <label className="flex items-center gap-2" key={key}>
								<input type="checkbox" checked={options[key]} onChange={e => changeFilters({ ...options, [key]: e.target.checked })}/>{label}</label>)}
						</fieldset> : <p className="bg-muted rounded-lg p-3 text-sm break-all">{source.entries[0].path} 将整包上传，包含隐藏文件和敏感配置。请事先确认内容。</p>}
						{!data && !error && source.kind === "folder" && <div role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
							<Loader2Icon className="size-4 animate-spin" />正在整理文件清单… {scanStatus}
						</div>}
						{data && <div className="grid gap-2 text-sm">
							<span>{source.kind === "folder" ? data.count.toLocaleString() + " 个文件" : "压缩包"} · {fileSize(data.blob.size)}</span>
							{source.kind === "folder" && <p className="text-muted-foreground text-xs">已过滤 {source.entries.length - data.included} 项。需保留空目录、链接或执行权限时，请使用 TAR。</p>}
							{(running || job) && <><progress className="h-2 w-full" value={percent} max={100} />
								<div role="status">{status}{progress?.resumed ? " · 复用 " + fileSize(progress.resumed) : ""}</div></>}
						</div>}
						{large && <p role="alert">上传超过 16 GiB，请缩小范围。</p>}
						<div className="flex flex-wrap justify-end gap-2">
							{running ? <>
								{!finishing && <button className={button} onClick={() => controller.current?.abort()}>暂停</button>}
								<Dialog.Close className={button}>后台继续</Dialog.Close>
							</> : <>
								<button className={button} onClick={() => void cancel()}>{job ? "取消上传" : "重新选择"}</button>
								<button disabled={!info || !name.trim() || !data || large || !data.blob.size} className="bg-foreground text-background rounded-lg px-4 py-2 text-sm disabled:opacity-40" onClick={() => void upload()}>{job ? "继续上传" : "开始导入"}</button>
							</>}
						</div>
					</>}
					{error && <p role="alert" className="text-destructive text-sm break-words">{error}</p>}
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	</> };
}
