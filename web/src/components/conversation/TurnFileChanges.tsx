import * as Dialog from "@radix-ui/react-dialog";
import { FileDiffIcon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { StepSegment } from "../../lib/build-steps";
import { turnFileChanges, type FileChange } from "../../lib/turn-file-changes";
import { lineDiff } from "../../protocol/tool-view";
import { useWorkspaceFiles } from "../WorkspaceFiles";

function HistoricalDiff({ change }: { change: FileChange }) {
	const [more, setMore] = useState(false);
	const lines = useMemo(() => {
		if (change.diff) return change.diff.split("\n");
		if (change.before === undefined || change.after === undefined) return null;
		return lineDiff(change.before, change.after).lines.map(row =>
			(row.kind === "add" ? "+" : row.kind === "remove" ? "-" : " ") + row.text);
	}, [change]);
	if (!lines) return <p className="text-muted-foreground text-sm">{change.action === "写入" ? "已写入，缺少修改前版本。" : "本次操作没有保存可显示的差异。"}</p>;
	return <>
		<pre aria-label="历史差异" className="bg-muted/40 overflow-x-auto rounded border p-2 text-xs"><code>{lines.slice(0,more ? undefined : 500).map((line,i) =>
			<span key={i} className="block min-w-max" style={{color: line.startsWith("+") ? "var(--diff-add-fg)" : line.startsWith("-") ? "var(--diff-del-fg)" : undefined}}>{line || " "}</span>)}</code></pre>
		{!more && lines.length > 500 && <button className="text-sm underline" onClick={() => setMore(true)}>显示全部 {lines.length} 行</button>}
	</>;
}

export function TurnFileChanges({ segments, cwd }: { segments: readonly StepSegment[]; cwd: string }) {
	const files = useMemo(() => turnFileChanges(segments, cwd), [segments, cwd]);
	const [selected, setSelected] = useState<string | null>(null);
	const workspace = useWorkspaceFiles();
	if (!files.length) return null;
	return <Dialog.Root onOpenChange={open => { if (open) setSelected(files.length === 1 ? files[0].path : null); }}>
		<Dialog.Trigger className="text-muted-foreground hover:text-foreground inline-flex min-h-11 items-center gap-2 self-start px-2 text-sm">
			<FileDiffIcon size={15} aria-hidden />本轮文件变更 · {files.length} 个文件
		</Dialog.Trigger>
		<Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
			<Dialog.Content aria-describedby={undefined} className="bg-background text-foreground fixed inset-y-0 right-0 z-50 flex h-dvh w-full flex-col border-l shadow-xl sm:max-w-[40rem]">
				<header className="flex items-center justify-between border-b px-4 py-2">
					<Dialog.Title className="font-semibold">本轮文件变更</Dialog.Title>
					<Dialog.Close aria-label="关闭本轮文件变更" className="grid size-11 place-items-center"><XIcon size={18}/></Dialog.Close>
				</header>
				<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-6">
					{files.map(file => <section key={file.path} className="border-b py-1">
						<button className="flex min-h-11 w-full items-center justify-between gap-3 text-left text-sm" aria-expanded={selected === file.path}
							onClick={() => setSelected(selected === file.path ? null : file.path)}>
							<span className="break-all font-medium">{file.path}</span><span className="text-muted-foreground shrink-0">{file.changes.length === 1 ? file.changes[0].action : file.changes.length + " 次变更"}</span>
						</button>
						{selected === file.path && <div className="space-y-3 pb-2">
							{file.changes.map((change,i) => <div key={i}>
								{(file.changes.length > 1 || change.source) && <p className="text-muted-foreground mb-1 break-all text-xs">{i+1} · {change.action} {change.source}</p>}
								<HistoricalDiff change={change}/>
							</div>)}
							{workspace && file.relative && <Dialog.Close asChild><button className="min-h-11 text-sm underline" onClick={() => workspace.reveal(file.relative!)}>在文件浏览器中查看当前文件</button></Dialog.Close>}
						</div>}
					</section>)}
				</div>
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}
