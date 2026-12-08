import { useCallback, useEffect, useState } from "react";
import { ListTreeIcon, WrenchIcon } from "lucide-react";
import { Button } from "@herd/deer-flow-ui/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@herd/deer-flow-ui/ui/dropdown-menu";
import type { ConversationChapter } from "../lib/conversation-outline";

const MAX_RAIL_TICKS = 18;

/**
 * Floating conversation chapter outline inspired by DeerFlow's conversation-outline.
 * Displays a compact tick rail on the right edge of long conversations (2+ user turns)
 * and opens a searchable-by-eye chapter jump popover on click.
 */
export function ConversationOutline({
	chapters,
}: {
	chapters: readonly ConversationChapter[];
}) {
	const [activeGroupId, setActiveGroupId] = useState<string | null>(
		chapters[chapters.length - 1]?.groupId ?? null,
	);

	useEffect(() => {
		if (chapters.length < 2 || typeof IntersectionObserver === "undefined") return;
		const targets = chapters
			.map((chapter) => document.querySelector(`[data-turn-group-id="${CSS.escape(chapter.groupId)}"]`))
			.filter((el): el is Element => el !== null);
		if (!targets.length) return;

		const observer = new IntersectionObserver(
			(entries) => {
				const visible = entries
					.filter((entry) => entry.isIntersecting)
					.sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
				const top = visible[0]?.target.getAttribute("data-turn-group-id");
				if (top) setActiveGroupId(top);
			},
			{ rootMargin: "-12% 0px -65% 0px", threshold: 0.05 },
		);

		for (const target of targets) observer.observe(target);
		return () => observer.disconnect();
	}, [chapters]);

	const jumpTo = useCallback((groupId: string) => {
		setActiveGroupId(groupId);
		if (typeof document === "undefined") return;
		const selector =
			typeof CSS !== "undefined" && typeof CSS.escape === "function"
				? `[data-turn-group-id="${CSS.escape(groupId)}"]`
				: `[data-turn-group-id="${groupId.replace(/"/g, '\\"')}"]`;
		const node = document.querySelector(selector);
		if (node && typeof node.scrollIntoView === "function") {
			node.scrollIntoView({ behavior: "smooth", block: "start" });
		}
	}, []);

	if (chapters.length < 2) return null;

	// Sample evenly when there are very many turns so the tick rail stays crisp.
	const railItems =
		chapters.length <= MAX_RAIL_TICKS
			? chapters
			: Array.from({ length: MAX_RAIL_TICKS }, (_, idx) => {
					const mapped = Math.round((idx / (MAX_RAIL_TICKS - 1)) * (chapters.length - 1));
					return chapters[mapped];
				});

	return (
		<div className="pointer-events-none absolute top-1/2 right-2.5 z-10 hidden -translate-y-1/2 md:flex">
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						aria-label={`对话章节大纲（共 ${chapters.length} 轮）`}
						title={`对话大纲 · ${chapters.length} 轮对话`}
						className="pointer-events-auto bg-card/75 hover:bg-card border-border/70 flex h-auto flex-col items-end gap-1.5 rounded-full border px-1.5 py-2.5 shadow-xs backdrop-blur transition-all hover:shadow-sm"
					>
						{railItems.map((chapter) => {
							const active = chapter.groupId === activeGroupId;
							return (
								<span
									key={chapter.id}
									className={`block h-[2.5px] rounded-full transition-all ${
										active
											? "bg-brand w-4"
											: chapter.hasTools
												? "bg-muted-foreground/55 w-2.5"
												: "bg-muted-foreground/30 w-2"
									}`}
								/>
							);
						})}
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent
					side="left"
					align="center"
					sideOffset={10}
					className="max-h-[26rem] w-80 overflow-y-auto"
				>
					<DropdownMenuLabel className="flex items-center gap-1.5 text-xs">
						<ListTreeIcon className="text-brand size-3.5" />
						<span>对话大纲</span>
						<span className="text-muted-foreground ml-auto font-mono text-[10px]">
							{chapters.length} 轮
						</span>
					</DropdownMenuLabel>
					<DropdownMenuSeparator />
					{chapters.map((chapter) => {
						const active = chapter.groupId === activeGroupId;
						return (
							<DropdownMenuItem
								key={chapter.id}
								onSelect={() => jumpTo(chapter.groupId)}
								className={`flex items-start gap-2 py-2 text-xs ${
									active ? "bg-accent/80 font-medium" : ""
								}`}
							>
								<span
									className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full font-mono text-[10px] ${
										active
											? "bg-brand text-brand-foreground"
											: "bg-muted text-muted-foreground"
									}`}
								>
									{chapter.index}
								</span>
								<span className="min-w-0 flex-1 leading-snug break-words">
									{chapter.title}
								</span>
								{chapter.stepCount > 0 && (
									<span className="text-muted-foreground inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px]">
										{chapter.hasTools && <WrenchIcon className="size-2.5" />}
										{chapter.stepCount}
									</span>
								)}
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}
