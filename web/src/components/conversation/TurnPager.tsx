import { useEffect, useRef } from "react";
import { ChevronLeftIcon, ChevronRightIcon, HistoryIcon, Loader2Icon } from "lucide-react";
import type { TurnPage } from "../../lib/turn-pages";

export function TurnPager({
	pages,
	activeIndex,
	runningPageIds,
	hasMoreHistory = false,
	loadingEarlier = false,
	onSelectIndex,
	onLoadEarlier,
}: {
	pages: readonly TurnPage[];
	activeIndex: number;
	runningPageIds: ReadonlySet<string>;
	hasMoreHistory?: boolean;
	loadingEarlier?: boolean;
	onSelectIndex: (index: number) => void;
	onLoadEarlier?: () => void;
}) {
	const activeNodeRef = useRef<HTMLButtonElement | null>(null);
	const trackRef = useRef<HTMLDivElement | null>(null);

	// Scroll only the page rail, never any ancestor: scrollIntoView would move the
	// whole conversation surface and make every click look like a jump.
	useEffect(() => {
		const track = trackRef.current;
		const node = activeNodeRef.current;
		if (!track || !node) return;
		const target = node.offsetLeft - (track.clientWidth - node.offsetWidth) / 2;
		const next = Math.max(0, Math.min(track.scrollWidth - track.clientWidth, target));
		if (Math.abs(track.scrollLeft - next) < 1) return;
		track.scrollLeft = next;
	}, [activeIndex, pages.length]);

	if (pages.length === 0) return null;
	if (pages.length === 1 && !hasMoreHistory) return null;

	const safeIndex = Math.max(0, Math.min(pages.length - 1, activeIndex));
	const isFirst = safeIndex === 0;
	const isLast = safeIndex === pages.length - 1;
	const latestRunning =
		!isLast && runningPageIds.has(pages[pages.length - 1]?.id ?? "");

	return (
		<nav
			aria-label="回合翻页导航"
			className="clearlooks-chrome bg-background/95 border-border flex shrink-0 items-center gap-2 border-b px-3 py-1.5 md:px-4"
		>
			{hasMoreHistory && onLoadEarlier && (
				<button
					type="button"
					disabled={loadingEarlier}
					onClick={onLoadEarlier}
					className="clearlooks-btn text-foreground inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-xs font-medium disabled:opacity-50"
					title="加载更早的对话回合"
				>
					{loadingEarlier ? (
						<Loader2Icon className="size-3 animate-spin" />
					) : (
						<HistoryIcon className="size-3" />
					)}
					<span>更早</span>
				</button>
			)}

			<button
				type="button"
				aria-label="上一页"
				disabled={isFirst && !hasMoreHistory}
				onClick={() => {
					if (!isFirst) onSelectIndex(safeIndex - 1);
					else if (hasMoreHistory && onLoadEarlier && !loadingEarlier) onLoadEarlier();
				}}
				className="clearlooks-btn text-foreground inline-flex size-7 shrink-0 items-center justify-center disabled:pointer-events-none disabled:opacity-40"
			>
				<ChevronLeftIcon className="size-4" />
			</button>

			<div
				ref={trackRef}
				className="relative flex min-w-0 flex-1 items-center overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
				role="tablist"
				aria-label="页表"
			>
				<div className="mx-auto flex items-center">
					{pages.map((page, index) => {
						const active = index === safeIndex;
						const running = runningPageIds.has(page.id);
						return (
							<div key={page.id} className="flex shrink-0 items-center">
								{index > 0 && (
									<span
										aria-hidden
										className={`h-[2px] w-3.5 shrink-0 rounded-full transition-colors sm:w-5 ${
											index <= safeIndex ? "bg-brand/45" : "bg-border"
										}`}
									/>
								)}
								<button
									ref={active ? activeNodeRef : null}
									type="button"
									role="tab"
									aria-selected={active}
									aria-current={active ? "page" : undefined}
									data-page-number={page.number}
									data-page-active={active ? "true" : "false"}
									data-page-running={running ? "true" : "false"}
									data-primary={active ? "true" : undefined}
									title={`第 ${page.number} 页${page.isSteer ? "（插话）" : ""}：${page.preview}`}
									onClick={() => onSelectIndex(index)}
									className={`clearlooks-btn relative inline-flex h-7 w-7 shrink-0 items-center justify-center text-xs tabular-nums ${
										active ? "" : "text-muted-foreground hover:text-foreground"
									}`}
								>
									<span>{page.number}</span>
									{running && (
										<span
											aria-label="执行中"
											className={`absolute -top-0.5 -right-0.5 size-2 rounded-full ${
												active
													? "bg-[var(--bot-yellow-dot)] ring-2 ring-brand animate-pulse"
													: "bg-[var(--bot-green-dot)] ring-2 ring-background animate-pulse"
											}`}
										/>
									)}
								</button>
							</div>
						);
					})}
				</div>
			</div>

			<button
				type="button"
				aria-label="下一页"
				disabled={isLast}
				onClick={() => onSelectIndex(safeIndex + 1)}
				className="clearlooks-btn text-foreground inline-flex size-7 shrink-0 items-center justify-center disabled:pointer-events-none disabled:opacity-40"
			>
				<ChevronRightIcon className="size-4" />
			</button>

			<div className="flex shrink-0 items-center gap-1.5">
				<span className="clearlooks-input text-muted-foreground inline-flex h-7 min-w-[3.75rem] items-center justify-center px-2 text-[11px] tabular-nums">
					{safeIndex + 1} / {pages.length}
				</span>
				<button
					type="button"
					onClick={() => onSelectIndex(pages.length - 1)}
					disabled={isLast}
					data-tone={latestRunning ? "green" : "yellow"}
					className={`clearlooks-btn bot-surface inline-flex h-7 w-14 items-center justify-center gap-1 px-2 text-[11px] font-medium ${
						isLast ? "invisible" : ""
					}`}
					title="回到最新回合"
					aria-hidden={isLast}
					tabIndex={isLast ? -1 : 0}
				>
					{latestRunning && <span className="bot-dot size-1.5 rounded-full animate-pulse" data-tone="green" />}
					<span>最新</span>
				</button>
			</div>
		</nav>
	);
}
