import { TurnDirectory, type DirectoryProps } from "./TurnDirectory";
import { ChevronRightIcon, SearchIcon, UnfoldVerticalIcon } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { foldMark, turnRangeLabel, type FoldRange, type TurnBookmark } from "../../lib/turn-folding";
import { onBookmarkWheel, type BeginTurnPress } from "../../lib/turn-press";
import { bookmarkScrollLeft, turnIndexAt } from "../../lib/turn-pages";

function reveal(viewport: HTMLElement, button: HTMLButtonElement, end = button) {
	// Only move this rail. scrollIntoView can also move the surrounding workspace.
	const span = end.offsetLeft + end.offsetWidth - button.offsetLeft;
	const left = bookmarkScrollLeft(viewport.scrollLeft, viewport.clientWidth, button.offsetLeft, span);
	if (left !== viewport.scrollLeft) viewport.scrollLeft = left;
}

export function TurnPager({
	directory,
	bookmarks,
	activeIndex,
	runningPageIds,
	hasFolds,
	drag,
	blocked,
	beginPress,
	onSelect,
	onExpandAll,
	onFind,
	loadingEarlier = false,
	canLoad = false,
	embedded = false,
}: {
	directory: DirectoryProps;
	bookmarks: readonly TurnBookmark[];
	activeIndex: number;
	runningPageIds: ReadonlySet<string>;
	hasFolds: boolean;
	drag: FoldRange | null;
	blocked: ReadonlyMap<string, string>;
	beginPress: BeginTurnPress;
	onSelect: (target: number | FoldRange, toggleFrom?: HTMLElement) => void;
	onExpandAll: () => void;
	onFind: () => void;
	loadingEarlier?: boolean;
	canLoad?: boolean;
	embedded?: boolean;
}) {
	const viewportRef = useRef<HTMLElement>(null);
	const buttons = useRef<(HTMLButtonElement | null)[]>([]);
	const selecting = drag?.source === "rail";

	const totalCount = bookmarks.length;
	const current = Math.max(0, Math.min(totalCount - 1, activeIndex));
	const currentNumber = bookmarks[current]?.first;

	// React delegates wheel events passively. This local listener must be
	// able to cancel the browser's vertical scroll, including at both ends.
	const hasBookmarks = totalCount > 0;
	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		viewport.addEventListener("wheel", onBookmarkWheel, { passive: false });
		return () => viewport.removeEventListener("wheel", onBookmarkWheel);
	}, [hasBookmarks]);

	// Browsing the rail never selects a turn. Leave the reader's scrollLeft
	// alone until the conversation moves to another prompt or the rail resizes.
	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const showCurrent = () => {
			if (viewport.dataset.dragging) return;
			const button = buttons.current[current];
			if (!button) return;
			// Keep both comparison endpoints in sight when they fit.
			let end = button;
			for (let i = current + 1; i < totalCount; i++) {
				const candidate = buttons.current[i];
				if (!candidate || (end === button && !candidate.dataset.folded)) break;
				if (candidate.offsetLeft + candidate.offsetWidth - button.offsetLeft > viewport.clientWidth - 8) break;
				end = candidate;
				if (!candidate.dataset.folded) break;
			}
			reveal(viewport, button, end);
		};
		showCurrent();
		let width = viewport.clientWidth;
		const observer = new ResizeObserver(() => {
			if (width === viewport.clientWidth) return;
			width = viewport.clientWidth;
			showCurrent();
		});
		observer.observe(viewport);
		return () => observer.disconnect();
	}, [current, currentNumber, totalCount, hasFolds]);



	const select = (index: number, shift = false) => {
		const target = bookmarks[index];
		if (!target || (!target.page && !canLoad)) return;
		if (shift && index !== current) onSelect({ source: "rail", from: currentNumber, to: target.first });
		else onSelect(target.first);
	};

	const handleKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
		if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
		if (event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			if (event.repeat) return;
			if (event.shiftKey) select(index, true);
			else if (viewportRef.current) onSelect(bookmarks[index].first, viewportRef.current);
			return;
		}
		let target = index;
		switch (event.key) {
			case "ArrowLeft": target--; break;
			case "ArrowRight": target++; break;
			case "Home": target = 0; break;
			case "End": target = totalCount - 1; break;
			default: return;
		}
		event.preventDefault();
		if (target < 0 || target >= totalCount) return;
		const button = buttons.current[target];
		if (!button || button.disabled) return;
		button.focus({ preventScroll: true });
		if (viewportRef.current) reveal(viewportRef.current, button);
		if (!event.shiftKey) select(target);
	};

	const startPress = (event: PointerEvent<HTMLButtonElement>, index: number) => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const firstEnabled = canLoad ? 0 : bookmarks.findIndex((item) => item.page);
		// Range labels have different widths. A gap belongs to the nearest
		// button, whether it is a single turn or a folded group.
		const indexAt = (point: number) => Math.max(firstEnabled, turnIndexAt(totalCount, point, (i) => {
			const button = buttons.current[i];
			const previous = buttons.current[i - 1];
			if (!button || !previous) return 0;
			return (button.offsetLeft + previous.offsetLeft + previous.offsetWidth) / 2;
		}));
		beginPress(event.nativeEvent, event.currentTarget, {
			source: "rail", from: bookmarks[index].first, viewport,
			hit: (x) => {
				const point = x - viewport.getBoundingClientRect().left + viewport.scrollLeft;
				return bookmarks[indexAt(point)].first;
			},
		});
	};

	const rail = (
		<nav
			ref={viewportRef}
			data-slot="turn-bookmarks"
			aria-label="提问书签"
			aria-description="滚轮或横滑浏览书签。点击编号或按左右键定位，回车或空格展开或收起。左右拖动或按住 Shift 点击，保留两端、收起中间。触屏请先长按。"
			data-dragging={selecting || undefined}
			className="relative min-w-0 flex-1 overflow-x-auto overflow-y-hidden overscroll-x-contain select-none"
		>
			<div
				data-slot="turn-bookmark-track"
				className="mx-auto flex h-full w-max items-center px-2"
			>
				{bookmarks.map(({ first: number, last, folded, page }, index) => {
					const range = turnRangeLabel(number, last);
					const active = index === current;
					const running = page && runningPageIds.has(page.id);
					const label = folded
						? `跳到已收起的第 ${range} 轮${last > number ? "，共 " + (last - number + 1) + " 轮" : " · " + page?.preview}`
						: page
							? `第 ${number} 轮${page.isSteer ? "（插话）" : ""} · ${page.preview}`
							: `加载并跳到第 ${number} 轮`;
					return (
						<div key={number} className="flex shrink-0 items-center">
							{index > 0 && (
								<span
									aria-hidden
									className={`h-px w-1.5 shrink-0 rounded-full ${index <= current ? "bg-brand/30" : "bg-border"}`}
								/>
							)}
							<button
								ref={(el) => { buttons.current[index] = el; }}
								type="button"
								tabIndex={active ? 0 : -1}
								aria-current={active ? "location" : undefined}
								aria-expanded={page && !blocked.has(page.id) ? !folded : undefined}
								aria-label={label}
								data-fold-mark={foldMark(drag, number, page && blocked.has(page.id))}
								data-folded={folded || undefined}
								data-page-number={number}
								data-last-number={folded ? last : undefined}
								data-page-active={active ? "true" : "false"}
								data-page-running={running ? "true" : "false"}
								data-page-loaded={page ? "true" : "false"}
								data-primary={active ? "true" : undefined}
								disabled={!page && !canLoad}
								aria-busy={!page && loadingEarlier ? true : undefined}
								title={selecting ? undefined : label + "\n回车或空格展开或收起 · 左右拖动，收起两轮之间的回复 · Shift 点击可从当前轮开始"}
								onKeyDown={(event) => handleKey(event, index)}
								onPointerDown={(event) => startPress(event, index)}
								onClick={(event) => select(index, event.shiftKey)}
								className="clearlooks-btn relative inline-flex shrink-0 items-center justify-center text-xs tabular-nums"
							>
								{folded && <ChevronRightIcon aria-hidden="true" />}
								{range}
								{running && (
									<span
										aria-label="执行中"
										className={`absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2 animate-pulse ${active ? "bg-[var(--bot-yellow-dot)] ring-brand" : "bg-[var(--bot-green-dot)] ring-background"}`}
									/>
								)}
							</button>
						</div>
					);
				})}
			</div>
		</nav>
	);

	const toolbar = (
		<div data-slot="turn-toolbar">
			{rail}
			<TurnDirectory {...directory} />
			<button type="button" className="fold-action" aria-label="搜索当前对话" title="搜索当前对话 (⌘F / Ctrl+F)"
				onClick={onFind}><SearchIcon aria-hidden /></button>
			{hasFolds && (
				<button type="button" className="fold-action" aria-label="全部展开" title="全部展开"
					onClick={() => {
						buttons.current[current]?.focus({ preventScroll: true });
						onExpandAll();
					}}>
					<UnfoldVerticalIcon />
					<span>全部展开</span>
				</button>
			)}
		</div>
	);
	if (embedded) return toolbar;
	return (
		<div className="clearlooks-chrome bg-background/95 border-border flex shrink-0 items-center border-b px-2 md:px-3">
			{toolbar}
		</div>
	);
}
