import { useEffect, useRef } from "react";
import { CornerDownRightIcon, ListEndIcon } from "lucide-react";
import type { CompletionState } from "../../protocol/types";
import { isCompletionMenuVisible } from "../../lib/composer-action";

export function QueueChips({
	queue,
}: {
	queue: { steering: string[]; followUp: string[] };
}) {
	const queueCount = queue.steering.length + queue.followUp.length;
	if (queueCount === 0) return null;
	return (
		<div className="mb-1.5 flex flex-wrap gap-1.5">
			{queue.steering.map((item, index) => (
				<span
					key={`steer-${index}`}
					data-tone="orange"
					className="clearlooks-subframe bot-surface inline-flex max-w-[18rem] items-center gap-1 px-2 py-0.5 text-[11px] font-medium"
					title={item}
				>
					<CornerDownRightIcon className="size-3 shrink-0" />
					<span className="truncate">引导：{item.slice(0, 48)}</span>
				</span>
			))}
			{queue.followUp.map((item, index) => (
				<span
					key={`follow-${index}`}
					data-tone="yellow"
					className="clearlooks-subframe bot-surface inline-flex max-w-[18rem] items-center gap-1 px-2 py-0.5 text-[11px] font-medium"
					title={item}
				>
					<ListEndIcon className="size-3 shrink-0" />
					<span className="truncate">排队：{item.slice(0, 48)}</span>
				</span>
			))}
		</div>
	);
}

export function CompletionMenu({
	completion,
	text,
	onPick,
}: {
	completion: CompletionState;
	text: string;
	onPick: (index: number) => void;
}) {
	const listRef = useRef<HTMLDivElement | null>(null);
	const visible = isCompletionMenuVisible(completion, text);

	// Keep the keyboard-selected item inside the scroller. Without this the list
	// stays put and arrow-key navigation walks off the visible area.
	useEffect(() => {
		if (!visible) return;
		const list = listRef.current;
		if (!list) return;
		const node = list.querySelector<HTMLElement>('[data-completion-selected="true"]');
		if (!node) return;
		const top = node.offsetTop;
		const bottom = top + node.offsetHeight;
		const viewTop = list.scrollTop;
		const viewBottom = viewTop + list.clientHeight;
		if (top < viewTop) list.scrollTop = top;
		else if (bottom > viewBottom) list.scrollTop = bottom - list.clientHeight;
	}, [visible, completion.selectedIndex, completion.items.length, completion.prefix]);

	if (!visible) {
		return null;
	}
	return (
		<div className="clearlooks-frame mb-1.5 overflow-hidden">
			<div className="clearlooks-bar text-muted-foreground flex items-center justify-between border-b px-3 py-1 text-[10px]">
				<span>{/^\/\S+\s/.test(text) ? "参数补全" : "命令补全"}</span>
				<span className="max-w-[70%] truncate font-mono">{completion.prefix}</span>
			</div>
			<div ref={listRef} className="clearlooks-well relative max-h-[45vh] overflow-y-auto py-1 md:max-h-[13rem]">
				{completion.items.map((item, index) => (
					<button
						key={`${item.value}-${index}`}
						type="button"
						disabled={item.disabled}
						data-completion-selected={index === completion.selectedIndex ? "true" : undefined}
						className={`flex w-full items-baseline gap-2 px-3 py-2.5 text-left text-xs disabled:opacity-40 md:py-1.5 ${/^\/models?\s/.test(text) ? "max-sm:flex-col max-sm:gap-0.5" : ""} ${
							index === completion.selectedIndex
								? "bg-accent text-accent-foreground"
								: "text-foreground hover:bg-accent/50"
						}`}
						onMouseDown={(event) => event.preventDefault()}
						onClick={() => onPick(index)}
					>
						<span className="min-w-0 font-mono text-[11px] break-all">{item.label}</span>
						{item.description && (
							<span className="text-muted-foreground max-w-full truncate">{item.description}</span>
						)}
						{item.hint && (
							<span className="text-muted-foreground ml-auto shrink-0 text-[10px]">
								{item.hint}
							</span>
						)}
					</button>
				))}
			</div>
		</div>
	);
}
