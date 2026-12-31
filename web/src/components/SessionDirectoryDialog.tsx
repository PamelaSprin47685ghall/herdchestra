import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, Folder, FolderPlus, RefreshCw, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { BridgeClient, DirectoryCommand, SessionDirectories } from "../protocol/client";
import { projectFolders, type ProjectListing } from "../lib/project-folders";
import { NativeProjectFolders } from "./NativeProjectFolders";

export const messages: Record<string, string> = {
	directories_unavailable: "当前 OMP 未提供目录管理。请检查原生模式、工作台扩展和 OMP 版本。",
	directories_busy: "会话正在处理任务，请等会话空闲后重试。",
	directories_stale: "目录列表已变化，请刷新后重新选择。",
	directory_changed: "目录已变化或选择已过期，请重新选择。",
	directory_duplicate: "此目录已是主目录或附加目录。",
	directory_rejected: "OMP 未完成修改，请检查目录是否可用并刷新。",
	directories_uncertain: "未能确认 OMP 上下文已刷新。请核对列表，必要时重新启动此会话。",
	selection_superseded: "会话已切换，请重新打开会话目录。",
};

export function SessionDirectoryDialog({ client, sessionId, token, onClose }: {
	client: BridgeClient;
	sessionId: string;
	token: string | null;
	onClose: () => void;
}) {
	const folders = useMemo(() => projectFolders(token), [token]);
	const [data, setData] = useState<SessionDirectories>();
	const [picker, setPicker] = useState<ProjectListing>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [revision, setRevision] = useState(0);
	const controller = useMemo(() => new AbortController(), [sessionId, revision]);
	const { signal } = controller;

	useEffect(() => {
		setPending(true);
		setError("");
		client.sessionDirectories(sessionId, { action: "list" }).then(value => {
			if (!signal.aborted) setData(value);
		}).catch(e => {
			if (!signal.aborted) setError(messages[e.message] ?? "无法读取会话目录，请重试。");
		}).finally(() => { if (!signal.aborted) setPending(false); });
		return () => controller.abort();
	}, [client, sessionId, controller, signal]);

	async function run(command?: DirectoryCommand) {
		if (pending || signal.aborted) return;
		setPending(true);
		setError("");
		try {
			if (!command) {
				const listing = await folders.folders(signal);
				if (!listing.native) throw new Error("directories_unavailable");
				if (!signal.aborted) setPicker(listing);
				return;
			}
			const next = await client.sessionDirectories(sessionId, command);
			if (!signal.aborted) {
				setData(next);
				setPicker(undefined);
			}
		} catch (e) {
			if (signal.aborted) return;
			const code = (e as Error).message;
			setError(messages[code] ?? "操作结果未知，请刷新列表后再试。");
			setPicker(undefined);
			if (!["directory_duplicate", "directories_busy", "directory_changed"].includes(code)) setData(undefined);
		} finally { if (!signal.aborted) setPending(false); }
	}
	return <Dialog.Root open onOpenChange={open => { if (!open && !pending) onClose(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-50 bg-black/30" />
			<Dialog.Content className="bg-background text-foreground fixed top-1/2 left-1/2 z-50 flex max-h-[90dvh] w-[min(28rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-y-auto rounded-2xl border p-5 text-sm shadow-xl">
				<div className="flex items-center gap-2">
					{picker && <button className="clearlooks-btn p-2" aria-label="返回会话目录" disabled={pending}
						onClick={() => setPicker(undefined)}><ArrowLeft className="size-4" /></button>}
					<Dialog.Title className="mr-auto text-base font-semibold">{picker ? "添加目录" : "会话目录"}</Dialog.Title>
					{!picker && <button aria-label="刷新会话目录" className="clearlooks-btn p-2" disabled={pending}
						onClick={() => setRevision(n => n + 1)}><RefreshCw className="size-4" /></button>}
					<Dialog.Close aria-label="关闭会话目录" className="clearlooks-btn p-2" disabled={pending}><X className="size-4" /></Dialog.Close>
				</div>
				<Dialog.Description className="text-muted-foreground leading-5">
					{picker ? "OMP 可能读取目录中的项目指令。请只添加可信目录。" :
						"附加目录会加入当前会话的上下文。移除不会删除文件、清除历史消息或限制 Shell 访问。"}
				</Dialog.Description>
				{error && <p role="alert" className="text-destructive break-words">{error}</p>}
				{data && (picker ? <NativeProjectFolders listing={picker} client={folders} signal={signal}
					pending={pending} setPending={setPending}
					onAttach={selection => run({ action: "add", expected: data.paths, selection })} /> : <>
					<div className="bg-muted rounded-lg p-3">
						<h3 className="text-muted-foreground mb-1 text-xs">主目录 · 固定</h3>
						<p className="break-all">{data.cwd}</p>
					</div>
					<h3 className="font-medium">附加目录（{data.paths.length}）</h3>
					<p className="text-muted-foreground text-xs">只影响当前对话。恢复会话时，项目和 OMP 的默认附加目录可能会再次加入。</p>
					<div className="max-h-[36dvh] overflow-y-auto overscroll-contain">
						{data.paths.length === 0 && <p className="text-muted-foreground py-3 text-center">尚未添加其他目录</p>}
						{data.paths.map((path, index) => <div key={path} className="flex min-h-12 items-center gap-2 border-b py-1">
							<Folder className="size-4 shrink-0" /><span className="min-w-0 flex-1 break-all">{path}</span>
							{data.editable && <button className="clearlooks-btn min-h-11 px-3" aria-label={"移除 " + path} disabled={pending}
								onClick={() => void run({ action: "remove", expected: data.paths, index })}>移除</button>}
						</div>)}
					</div>
					{data.editable ? <button className="bg-primary text-primary-foreground flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-lg disabled:opacity-45"
						disabled={pending} onClick={() => void run()}><FolderPlus className="size-4" />添加目录</button> :
						<p>{messages.directories_unavailable}</p>}
				</>)}
				{pending && <p role="status">正在处理…</p>}
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}
