import { useId, useState } from "react";
import { ChevronDownIcon, ListEndIcon } from "lucide-react";
import type { QueueState } from "../../protocol/types";

export type QueueAction = (id: string, action: "edit" | "withdraw", text?: string) => Promise<void>;

export function PendingQueue({ queue, change }: { queue: QueueState; change?: QueueAction }) {
	const [open, setOpen] = useState(false);
	const [editor, setEditor] = useState<{id:string; text:string} | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const listId = useId();
	const count = queue.steering.length + queue.followUp.length;
	const present = editor && (queue.itemIds?.steering.includes(editor.id) || queue.itemIds?.followUp.includes(editor.id));
	if (!count && !editor && !error) return null;

	async function submit(id: string, action: "edit" | "withdraw", text?: string) {
		if (pending || !change) return;
		setPending(true);
		setError("");
		try {
			await change(id, action, text);
			if (action === "edit") setEditor(null);
		} catch (reason) {
			setError(reason instanceof Error && reason.message === "queue_changed"
				? "这条消息已开始处理或已在其他设备更改。" : "操作结果未确认，请核对队列后再操作。");
		} finally { setPending(false); }
	}
	return <section className="mb-1 min-w-0 text-sm">
		<button type="button" className="text-muted-foreground flex min-h-11 max-w-full items-center gap-2"
			aria-controls={listId} aria-expanded={open} onClick={() => setOpen(!open)}>
			<ListEndIcon size={15} className="shrink-0"/><span className="shrink-0">待发送 {count} 条</span>
			{!open && count > 0 && <span className="truncate text-xs">
				{queue.steering.length ? "引导：" + queue.steering[0] : "排队：" + queue.followUp[0]}
			</span>}
			<ChevronDownIcon size={14} className={open ? "rotate-180" : ""}/>
		</button>
		{open && <div id={listId} className="max-h-[min(35dvh,18rem)] overflow-y-auto overscroll-contain rounded-lg border px-3">
			{(["steering","followUp"] as const).map(lane => queue[lane].map((text,i) => {
				const id = queue.itemIds?.[lane][i];
				const label = (lane === "steering" ? "引导" : "排队") + " " + (i+1);
				return <div key={id ?? lane+i} className="border-b py-1 last:border-0">
					<div className="flex items-center gap-2"><span className="text-muted-foreground mr-auto text-xs">{label}</span>
						{id && change && <>
							<button aria-label={"编辑"+label} className="min-h-11 px-2" disabled={pending || !!editor} onClick={() => {setError(""); setEditor({id,text});}}>编辑</button>
							<button aria-label={"撤回"+label} className="min-h-11 px-2" disabled={pending || !!editor} onClick={() => void submit(id,"withdraw")}>撤回</button>
						</>}
					</div>
					<p className="select-text whitespace-pre-wrap break-words pb-1">{text}</p>
				</div>;
			}))}
			{editor && <div className="space-y-1 py-2">
				<label className="block">编辑待发送消息<textarea autoFocus value={editor.text} maxLength={64000}
					className="mt-1 block min-h-16 w-full rounded border bg-transparent p-2" onChange={e => setEditor({...editor,text:e.target.value})}/></label>
				{!present && <p role="status">原消息已开始处理或已更改，可复制上方文字。</p>}
				<button className="min-h-11 px-2" disabled={pending || !present || !change || !editor.text.trim()} onClick={() => void submit(editor.id,"edit",editor.text)}>保存</button>
				<button className="min-h-11 px-2" disabled={pending} onClick={() => {setEditor(null);setError("");}}>关闭编辑</button>
			</div>}
			{error && <div role="status" className="flex items-center gap-2">{error}<button className="min-h-11" onClick={() => setError("")}>关闭提示</button></div>}
		</div>}
	</section>;
}
