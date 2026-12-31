import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";

export type RecoveredDraft = { id: string; title: string; text: string };
const key = "herd.omp-ui.removed-drafts";
export function readRecovered(): RecoveredDraft[] {
	try {
		const items = JSON.parse(sessionStorage.getItem(key) || "[]");
		return Array.isArray(items) ? items.filter(item => typeof item?.text === "string" && typeof item.id === "string") : [];
	} catch { return []; }
}

export function saveRecovered(items: RecoveredDraft[]) {
	try {
		if (items.length) sessionStorage.setItem(key, JSON.stringify(items));
		else sessionStorage.removeItem(key);
	} catch { /* Keep the in-memory copy even when storage is disabled. */ }
}

export function RecoveredDrafts({ items, dismiss }: { items: RecoveredDraft[]; dismiss: () => void }) {
	const item = items[0];
	if (!item) return null;
	return <Dialog.Root open>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-[80] bg-black/40" />
			<Dialog.Content className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 z-[81] w-[min(27rem,92vw)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border p-5 text-sm shadow-xl">
				<Dialog.Title className="text-base font-semibold">已保留未发送的草稿</Dialog.Title>
				<Dialog.Description className="mt-2 line-clamp-4 break-all">「{item.title}」已移入回收站。草稿仅保留在本标签页，请先复制需要的内容。</Dialog.Description>
				<textarea className="mt-3 h-32 w-full rounded-lg border bg-transparent p-2" aria-label="未发送的草稿" value={item.text} readOnly onFocus={event => event.target.select()} />
				<div className="mt-3 flex justify-end gap-2">
					<button className="bg-primary text-primary-foreground rounded-lg px-3 py-2" onClick={() => {
						void navigator.clipboard?.writeText(item.text).then(() => toast.success("草稿已复制")).catch(() => toast.error("请手动复制草稿"));
					}}>复制草稿</button>
					<button className="clearlooks-btn rounded-lg px-3 py-2" onClick={dismiss}>清除此草稿</button>
				</div>
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}
