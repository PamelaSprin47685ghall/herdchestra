import { ProjectBin, type DeletedProject } from "./ProjectTrash";
import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArchiveRestoreIcon, Trash2Icon } from "lucide-react";
import { toast } from "sonner";
import type { BridgeClient } from "../protocol/client";
import type { SessionSummary } from "../protocol/types";
import { isRecord } from "../protocol/guards";
import { dirLabel } from "../lib/session-list";

export type TrashedSession = { id: string; title: string; cwd: string; token: string; expiresAt: number; deletedAt: number };

export function trashItems(rows: unknown[]) {
	return rows.filter((row): row is TrashedSession => isRecord(row) &&
		typeof row.id === "string" && typeof row.title === "string" && typeof row.cwd === "string" &&
		typeof row.token === "string" && typeof row.expiresAt === "number" && typeof row.deletedAt === "number")
		.sort((a, b) => b.deletedAt - a.deletedAt);
}

function explain(error: unknown) {
	switch (error instanceof Error && error.message) {
		case "trash_busy": return "对话正在启动、执行任务或等待操作。请先停止任务，稍后再试。";
		case "trash_conflict": return "会话文件有变化或原位置已被占用。已保留原文件，请刷新后核对。";
		case "trash_stale": return "这条记录已变化或已到期，请刷新后核对。";
		case "trash_unsaved": return "没有找到已保存的记录。空白对话可在菜单中直接关闭。";
		default: return "操作结果尚未确认，请检查连接和最近删除列表。";
	}
}

export function DeleteDialog({ session, permanent, close, confirm }: {
	session: Pick<SessionSummary, "title" | "cwd">; permanent?: boolean; close: () => void; confirm: () => Promise<void>;
}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const action = permanent ? "永久删除" : "移入回收站";
	async function submit() {
		if (pending) return;
		setPending(true);
		setError("");
		try {
			await confirm();
			close();
		} catch (e) {
			setPending(false);
			setError(explain(e));
		}
	}
	return <Dialog.Root open onOpenChange={open => { if (!open && !pending) close(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-[70] bg-black/40" />
			<Dialog.Content role="alertdialog" className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 z-[71] w-[min(25rem,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border p-5 shadow-xl">
				<Dialog.Title className="text-base font-semibold">{permanent ? "永久删除这条对话？" : "删除这条对话？"}</Dialog.Title>
				<Dialog.Description asChild>
					<div className="mt-3 space-y-2 text-sm leading-relaxed">
						<p className="line-clamp-3 break-all font-medium">{session.cwd && dirLabel(session.cwd) + " / "}{session.title || "未命名会话"}</p>
						<p className="text-muted-foreground">{permanent
							? "所有设备都将失去这条聊天记录，删除后无法恢复。"
							: "这条对话将从所有设备移除。30 天内可在「设置 → 数据管理」中恢复，到期后自动永久删除。"}项目文件不受影响。</p>
					</div>
				</Dialog.Description>
				{error && <p className="text-destructive mt-3 text-sm" role="alert">{error}</p>}
				<div className="mt-5 flex justify-end gap-2 text-sm">
					<Dialog.Close className="clearlooks-btn min-h-10 rounded-lg px-4" disabled={pending}>取消</Dialog.Close>
					<button type="button" disabled={pending} className="min-h-10 rounded-lg bg-red-600 px-4 font-medium text-white hover:bg-red-700 disabled:opacity-60"
						onClick={() => void submit()}>{pending ? "处理中…" : action}</button>
				</div>
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}

function date(ms: number) {
	return new Date(ms).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" });
}

export function RecentlyDeleted({ items, projects = [], client, connected }: {
	projects?: DeletedProject[];
	items: TrashedSession[]; client: BridgeClient; connected: boolean;
}) {
	const [target, setTarget] = useState<string>();
	const [pending, setPending] = useState<string>();
	const removing = items.find(item => item.token === target);
	async function restore(item: TrashedSession) {
		setPending(item.token);
		try {
			await client.recycle("restore", item.id, item.token);
			toast.success("对话已恢复到原位置");
		} catch (e) { toast.error(explain(e)); }
		finally { setPending(undefined); }
	}
	return <>
		<h3 className="mt-3 px-5 text-sm font-medium">最近删除</h3>
		<p className="settings-note">保留 30 天，所有设备共享。项目文件不受影响。单独删除的对话需在所属项目恢复后另行恢复。</p>
		<div className="min-h-0 flex-1 divide-y overflow-y-auto overscroll-contain px-5">
			<ProjectBin projects={projects} connected={connected} />
			<h4 className="py-3 text-sm font-medium">单独删除的对话</h4>
			{!items.length && <p className="text-muted-foreground py-10 text-center text-sm" role="status">最近没有删除的对话</p>}
			{items.map(item => <div key={item.token} className="flex flex-wrap items-center gap-2 py-3">
				<div className="min-w-0 flex-[1_1_13rem] text-sm">
					<div className="truncate font-medium" title={item.title}>{item.title}</div>
					<div className="text-muted-foreground mt-1 text-xs leading-5">
						<span className="break-all">{dirLabel(item.cwd)}</span> · {date(item.deletedAt)} 删除<br />
						{date(item.expiresAt)} 到期
					</div>
				</div>
				<div className="ml-auto flex shrink-0 items-center gap-1 text-sm">
					<button type="button" className="clearlooks-btn flex min-h-10 items-center gap-1 rounded-lg px-2"
						disabled={!connected || !!pending || projects.some(p => p.cwd === item.cwd)} onClick={() => void restore(item)}>
						<ArchiveRestoreIcon size={15} />{pending === item.token ? "恢复中…" : "恢复"}
					</button>
					<button type="button" className="clearlooks-btn text-destructive flex min-h-10 items-center gap-1 rounded-lg px-2"
						disabled={!connected || !!pending} onClick={() => setTarget(item.token)}><Trash2Icon size={15} />永久删除</button>
				</div>
			</div>)}
		</div>
		{removing && <DeleteDialog permanent session={removing} close={() => setTarget(undefined)} confirm={async () => {
			await client.recycle("purge", removing.id, removing.token);
			toast.success("已永久删除对话");
		}} />}
	</>;
}
