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

	useEffect(() => {
		activeNodeRef.current?.scrollIntoView({
			inline: "center",
			block: "nearest",
			behavior: "smooth",
		});
	}, [activeIndex, pages.length]);

	if (pages.length === 0) return null;

	const safeIndex = Math.max(0, Math.min(pages.length - 1, activeIndex));
	const isFirst = safeIndex === 0;
	const isLast = safeIndex === pages.length - 1;
	const latestRunning =
		!isLast && runningPageIds.has(pages[pages.length - 1]?.id ?? "");

	return (
		<nav
			aria-label="回合翻页导航"
			className="border-border/70 bg-background/90 flex shrink-0 items-center gap-2 border-b px-3 py-2 backdrop-blur-sm md:px-4"
		>
			{hasMoreHistory && onLoadEarlier && (
				<button
					type="button"
					disabled={loadingEarlier}
					onClick={onLoadEarlier}
					className="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-border/80 px-2.5 text-xs transition-colors disabled:opacity-50"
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
				className="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border/80 transition-colors disabled:pointer-events-none disabled:opacity-35"
			>
				<ChevronLeftIcon className="size-4" />
			</button>

			<div
				className="flex min-w-0 flex-1 items-center overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
										className={`h-px w-3.5 shrink-0 transition-colors sm:w-5 ${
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
									title={`第 ${page.number} 页${page.isSteer ? "（插话）" : ""}：${page.preview}`}
									onClick={() => onSelectIndex(index)}
									className={`relative inline-flex size-7 shrink-0 items-center justify-center rounded-full font-mono text-xs transition-all ${
										active
											? "bg-brand text-brand-foreground font-semibold shadow-xs ring-2 ring-brand/25"
											: "border-border bg-card text-muted-foreground hover:border-brand/50 hover:text-foreground border"
									}`}
								>
									<span>{page.number}</span>
									{running && (
										<span
											aria-label="执行中"
											className={`absolute -top-0.5 -right-0.5 size-2 rounded-full ${
												active
													? "bg-[var(--bot-yellow-dot)] ring-2 ring-brand animate-pulse"
													: "bg-brand ring-2 ring-background animate-pulse"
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
				className="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-border/80 transition-colors disabled:pointer-events-none disabled:opacity-35"
			>
				<ChevronRightIcon className="size-4" />
			</button>

			<div className="flex shrink-0 items-center gap-1.5">
				<span className="text-muted-foreground font-mono text-[11px] tabular-nums">
					{safeIndex + 1} / {pages.length}
				</span>
				{!isLast && (
					<button
						type="button"
						onClick={() => onSelectIndex(pages.length - 1)}
						className={`inline-flex h-6 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition-colors ${
							latestRunning
								? "bg-brand/15 text-brand hover:bg-brand/25"
								: "bg-muted text-muted-foreground hover:text-foreground"
						}`}
						title="回到最新回合"
					>
						{latestRunning && <span className="bg-brand size-1.5 rounded-full animate-pulse" />}
						<span>最新</span>
					</button>
				)}
			</div>
		</nav>
	);
}
