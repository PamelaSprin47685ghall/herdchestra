import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, Folder, FolderPlus, RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import { DirectoryRefresh } from "./DirectoryRefresh";
import { SidePanel } from "./SidePanel";

export function DirectoryPanel({ scope, back, refresh, add, pending, error, children }: {
	scope: "会话目录" | "默认附加目录";
	back?: () => void;
	refresh: () => void;
	add?: () => void;
	pending: boolean;
	error: string;
	children: ReactNode;
}) {
	const project = scope === "默认附加目录";
	const title = project ? "管理工作目录" : "会话目录";
	const addLabel = project ? "添加默认附加目录" : "添加目录";
	return <Dialog.Portal>
		<SidePanel data-slot="directory-panel">
			<div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
				{back ? <button className="clearlooks-btn grid size-11 shrink-0 place-items-center" aria-label={"返回" + scope} disabled={pending} onClick={back}>
					<ArrowLeft className="size-5" />
				</button> : <Folder className="ml-1 size-5" />}
				<Dialog.Title className="mr-auto text-base font-semibold">{back ? addLabel : title}</Dialog.Title>
				{!back && <DirectoryRefresh label={"刷新" + scope} pending={pending}>
					<button type="button" className="clearlooks-btn grid size-11 shrink-0 place-items-center" aria-label={"刷新" + scope} disabled={pending} onClick={refresh}>
						<RefreshCw aria-hidden="true" className="size-4" />
					</button>
				</DirectoryRefresh>}
				<Dialog.Close className="clearlooks-btn grid size-11 shrink-0 place-items-center" aria-label={project ? "关闭工作目录" : "关闭会话目录"} disabled={pending}>
					<X className="size-5" />
				</Dialog.Close>
			</div>
			<div key={back ? "picker" : "list"} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 text-sm">
				{error && <p role="alert" className="text-destructive break-words">{error}</p>}
				{children}
			</div>
			{add && !back && <div className="shrink-0 border-t px-4 py-3">
				<button className="bg-primary text-primary-foreground flex min-h-11 w-full items-center justify-center gap-2 rounded-lg text-sm disabled:opacity-45"
					disabled={pending} onClick={add}><FolderPlus className="size-4" />{addLabel}</button>
			</div>}
		</SidePanel>
	</Dialog.Portal>;
}
