import { usePreferences } from "./use-preferences";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { latestWindow, turnWindow, WINDOW_THRESHOLD } from "../lib/turn-window";
import { turnIndexAt, turnScrollTarget } from "../lib/turn-pages";

type Anchor = { node: HTMLElement; offset: number; fromEnd: number; aligned: boolean };

// The list and column are positioned containers. Exclude the top gutter but
// include the history control above the list when aligning a prompt.
function turnStart(list: HTMLElement, turn: HTMLElement) {
	return list.offsetTop + turn.offsetTop - (list.firstElementChild as HTMLElement).offsetTop;
}

export function useConversationScroll(count: number, submitSeq: number) {
	const { follow } = usePreferences();
	const followingEnabled = useRef(follow);
	const viewportRef = useRef<HTMLDivElement>(null);
	const columnRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const anchor = useRef<Anchor | null>(null);
	const lastTop = useRef(0);
	const [activeIndex, setActiveIndex] = useState(count - 1);
	const [windowRows, setWindowRows] = useState(() => latestWindow(count));
	const [heights] = useState(() => new Map<string, number>());
	const [focused, setFocused] = useState<string>();
	const [showLatest, setShowLatest] = useState(false);

	const sync = useCallback((mode: "follow" | "align" | "read") => {
		const viewport = viewportRef.current;
		const list = listRef.current;
		const column = columnRef.current;
		if (!viewport || !list || !column || !list.children.length) return;
		const bottom = Math.max(0, column.offsetHeight - viewport.clientHeight);
		const top = viewport.scrollTop;
		// A compact fold changes the preceding gap by up to one top inset.
		// While preserving a clicked row, keep the prompt in that inset active
		// rather than selecting the tail of the previous answer.
		const inset = mode === "align" ? (list.firstElementChild as HTMLElement).offsetTop : 0;
		const count = list.children.length;
		const startAt = (i: number) => turnStart(list, list.children[i] as HTMLElement);
		const index = turnIndexAt(count, top + inset + 2, startAt);
		const last = turnIndexAt(count, top + viewport.clientHeight, startAt);
		const focus = document.activeElement?.closest<HTMLElement>("[data-page-id]");
		setFocused(focus?.parentElement === list ? focus.dataset.pageId : undefined);
		setWindowRows((previous) => turnWindow(previous, count, index, last));
		const node = list.children[index] as HTMLElement;
		anchor.current = mode === "follow" && followingEnabled.current ? null : {
			node,
			offset: top - turnStart(list, node),
			fromEnd: column.offsetHeight - top,
			aligned: mode === "align",
		};
		lastTop.current = top;
		setActiveIndex(anchor.current ? index : list.children.length - 1);
		setShowLatest(top < bottom - 4);
	}, []);

	// A null anchor follows live output. Otherwise keep the same turn at
	// the same offset when older history arrives or Markdown changes height.
	const restore = useCallback(() => {
		const viewport = viewportRef.current;
		const column = columnRef.current;
		const list = listRef.current;
		if (!viewport || !column || !list || !list.children.length) return;
		const saved = anchor.current;
		// A bookmark jump can target a placeholder. Once its article mounts,
		// recover the same prompt even if history was prepended in between.
		if (saved && saved.node.parentElement !== list) {
			const id = saved.node.dataset.pageId;
			const replacement = Array.from(list.children).find((child) => (child as HTMLElement).dataset.pageId === id);
			if (replacement) saved.node = replacement as HTMLElement;
		}
		const { top, space } = turnScrollTarget(column.offsetHeight, viewport.clientHeight, saved && {
			...saved,
			turnTop: saved.node.parentElement === list ? turnStart(list, saved.node) : undefined,
		});
		// Only a deliberate jump may need room below a short final turn.
		column.style.marginBottom = space + "px";
		viewport.scrollTop = top;
		sync(!saved ? "follow" : saved.aligned ? "align" : "read");
	}, [sync]);

	const observer = useRef<ResizeObserver | null>(null);
	const measure = useCallback((node: HTMLElement | null) => {
		if (!node) return;
		const resize = observer.current ??= new ResizeObserver((entries) => {
			for (const entry of entries) {
				const id = (entry.target as HTMLElement).dataset.pageId;
				const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
				if (id && height > 0) heights.set(id, height);
			}
			// Incremark fills a newly mounted row after its first commit. The
			// column may be back at its old height by the time observers fire.
			// Preserve the anchor unless there is an unhandled user scroll.
			if (viewportRef.current?.scrollTop === lastTop.current) restore();
		});
		resize.observe(node);
		return () => { resize.unobserve(node); };
	}, [heights, restore]);

	const toLatest = useCallback(() => {
		anchor.current = null;
		restore();
	}, [restore]);

	const rowOffset = useCallback((index: number) => {
		const list = listRef.current;
		const node = list?.children[index] as HTMLElement | undefined;
		if (!list || !node || !viewportRef.current) return 0;
		return viewportRef.current.scrollTop - turnStart(list, node);
	}, []);

	const jumpTo = useCallback((index: number, offset = 0) => {
		const node = listRef.current?.children[index] as HTMLElement | undefined;
		if (!node) return;
		anchor.current = { node, offset, fromEnd: 0, aligned: true };
		restore();
	}, [restore]);

	const onScroll = useCallback((hasLater: boolean) => {
		const viewport = viewportRef.current;
		const list = listRef.current;
		const column = columnRef.current;
		if (!viewport || !column || !list?.firstElementChild) return;
		const top = viewport.scrollTop;
		if (Math.abs(top - lastTop.current) < 0.5) return;
		const bottom = Math.max(0, column.offsetHeight - viewport.clientHeight);
		const movingDown = top > lastTop.current;
		// Reflow can clamp scrollTop before ResizeObserver runs. A smaller
		// scrollTop at the new bottom is still following the latest turn.
		if (!hasLater && !anchor.current && top >= bottom - 1) {
			lastTop.current = top;
			return;
		}
		if (!hasLater && movingDown && top >= bottom - 4) {
			toLatest();
			return;
		}
		// Retire the extra room as the reader scrolls back into the transcript.
		const space = Math.max(0, top + viewport.clientHeight - column.offsetHeight);
		column.style.marginBottom = space + "px";
		sync(space > 0 ? "align" : "read");
		return movingDown ? "after" : "before";
	}, [sync, toLatest]);

	// Sample again at response time, including a scroll not yet dispatched.
	// A history edge is not the live tail: appending must not chase it.
	const pinHistory = useCallback((direction: "before" | "after") => {
		const viewport = viewportRef.current;
		const list = listRef.current;
		if (!viewport || !list?.children.length) return;
		if (!anchor.current || viewport.scrollTop !== lastTop.current) sync("read");
		if (direction === "after") return anchor.current?.node.dataset.pageId;
		const index = turnIndexAt(list.children.length, viewport.scrollTop + viewport.clientHeight,
			(i) => turnStart(list, list.children[i] as HTMLElement));
		return (list.children[index] as HTMLElement).dataset.pageId;
	}, [sync]);

	// A manual disclosure can grow the transcript while the reader is at
	// the bottom. Keep the clicked header in place instead of chasing it.
	const holdPosition = useCallback((button: Element) => {
		if (!anchor.current) sync("read");
		// The bottom toggle can be screens below the start of a long prompt.
		// Once collapsed, the old reading offset would land in a later turn.
		const saved = anchor.current;
		if (saved && saved.offset > 0 && saved.node.contains(button) &&
			button.matches('[data-slot="prompt-toggle"][aria-expanded="true"]')) {
			saved.offset = 0;
		}
	}, [sync]);

	const ready = count > 0;
	useLayoutEffect(() => {
		if (followingEnabled.current === follow) return;
		followingEnabled.current = follow;
		if (!follow && !anchor.current) sync("read");
		if (follow && !showLatest) sync("follow");
	}, [follow, showLatest, sync]);

	const previousSubmit = useRef(submitSeq);
	useLayoutEffect(() => {
		const submitted = previousSubmit.current !== submitSeq;
		previousSubmit.current = submitSeq;
		if (ready && (!submitted || followingEnabled.current)) toLatest();
	}, [ready, submitSeq, toLatest]);

	// Correct estimates before painting, including jumps across unmeasured rows.
	useLayoutEffect(() => { restore(); }, [windowRows, restore]);

	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		const column = columnRef.current;
		if (!viewport || !column) return;
		restore();
		const observer = new ResizeObserver(restore);
		observer.observe(viewport);
		observer.observe(column);
		return () => observer.disconnect();
	}, [count, restore]);

	// An initial history snapshot starts at the tail. While reading, keep
	// the current window mounted through small changes such as folding a row.
	const range = windowRows.count === count || (windowRows.count > 0 && showLatest)
		? windowRows : latestWindow(count);
	const placeholderHeight = (index: number, id: string) => {
		if (id === focused || count <= WINDOW_THRESHOLD || (index >= range.first && index <= range.last)) return null;
		return heights.get(id) ?? 240;
	};

	return { measure, placeholderHeight, viewportRef, columnRef, listRef, activeIndex, showLatest, onScroll, pinHistory, restore, jumpTo, rowOffset, toLatest, holdPosition };
}
