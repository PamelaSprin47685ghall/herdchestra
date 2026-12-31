import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	describeFold, expandRow, foldBetween, foldBlockers, foldBounds, groupedBookmarks, resolveSelection,
	readFolds, saveFolds, visibleTurnRows, type FoldRange,
} from "../lib/turn-folding";
import { trackTurnPress, type BeginTurnPress } from "../lib/turn-press";
import { turnIndexAt, type TurnPage } from "../lib/turn-pages";
import { useConversationScroll } from "./use-conversation-scroll";

type Destination = { id: string; offset: number; focus: boolean; rail?: HTMLElement };
type Request = number | FoldRange;
const earliest = (request: Request) => typeof request === "number" ? request : Math.min(request.from, request.to);

export function useTurnFolding({
	pages, runningPageIds, streaming, hasPendingInteraction, retrying, session, submitSeq,
	empty, earlierTurns, leadingFragment, totalTurns,
}: {
	pages: readonly TurnPage[];
	runningPageIds: ReadonlySet<string>;
	streaming: boolean;
	hasPendingInteraction: boolean;
	retrying: boolean;
	session?: string;
	submitSeq: number;
	empty: boolean;
	earlierTurns: number;
	totalTurns: number;
	leadingFragment: number;
}) {
	// ConversationView is keyed by session. The example omits the storage key.
	const [folded, setFolded] = useState(() => readFolds(session));
	// The search overlay never edits the user's saved set of folded turns.
	const [revealed, setRevealed] = useState<string | null>(null);
	const clearReveal = useCallback(() => setRevealed(null), []);
	const shown = useMemo(() => {
		if (!revealed || !folded.has(revealed)) return folded;
		const next = new Set(folded);
		next.delete(revealed);
		return next;
	}, [folded, revealed]);
	const [selection, setSelection] = useState<FoldRange | null>(null);
	const [pending, setPending] = useState<{ request: Request; rail?: HTMLElement } | null>(null);
	const highlight = useRef<Animation | undefined>(undefined);
	const [notice, setNotice] = useState("");
	const stopPress = useRef<(() => void) | null>(null);
	const destination = useRef<Destination | null>(null);
	const blocked = useMemo(() => foldBlockers(pages, runningPageIds, streaming, hasPendingInteraction, retrying),
		[pages, runningPageIds, streaming, hasPendingInteraction, retrying]);
	const view = useMemo(() => visibleTurnRows(pages, shown, blocked),
		[pages, shown, blocked]);
	const { rows, rowByPage } = view;
	const bookmarks = useMemo(() => groupedBookmarks(pages, rows, earlierTurns, totalTurns), [pages, rows, earlierTurns, totalTurns]);
	const scroll = useConversationScroll(empty ? 0 : rows.length, submitSeq);
	const { jumpTo, rowOffset, listRef, viewportRef } = scroll;
	const activeIndex = (rows[scroll.activeIndex]?.first ?? 0) - leadingFragment;
	const base = earlierTurns - leadingFragment + 1;
	const needsWindow = useCallback((request: Request) => {
		const missing = (number: number) => {
			const page = pages[number - base];
			return !page?.user || Boolean(page.outline);
		};
		return typeof request === "number" ? missing(request) : missing(request.from) || missing(request.to);
	}, [pages, base]);
	const drag = selection && resolveSelection(selection, view, base);
	const cancelPending = useCallback(() => setPending(null), []);

	useEffect(() => saveFolds(session, folded), [session, folded]);
	useEffect(() => {
		// A reactivated turn must not quietly disappear again on completion.
		if (!folded.size || !blocked.size) return;
		const reopened = [...blocked.keys()].filter((id) => folded.has(id));
		if (!reopened.length) return;
		const next = new Set(folded);
		for (const id of reopened) next.delete(id);
		setFolded(next);
	}, [blocked, folded]);

	useEffect(() => {
		if (!notice) return;
		const timer = window.setTimeout(() => setNotice(""), 3500);
		return () => window.clearTimeout(timer);
	}, [notice]);

	useLayoutEffect(() => {
		cancelPending();
		setNotice("");
		return () => {
			stopPress.current?.();
			highlight.current?.cancel();
		};
	}, [submitSeq, cancelPending]);

	// Measure after the groups merge or expand. Locate by stable prompt ID.
	useLayoutEffect(() => {
		const target = destination.current;
		if (!target) return;
		destination.current = null;
		const index = rowByPage[pages.findIndex((p) => p.id === target.id)];
		if (index === undefined) return;
		jumpTo(index, target.offset);
		if (target.rail) {
			// Folding adjacent turns can remove the focused bookmark. Its first
			// neighbour now represents the entire group.
			const number = rows[index].first + base;
			target.rail.querySelector<HTMLButtonElement>(`button[data-page-number="${number}"]`)?.focus({ preventScroll: true });
		} else if (target.focus) {
			listRef.current?.children[index]?.querySelector<HTMLElement>("[data-fold-control]")?.focus({ preventScroll: true });
		}
	}, [pages, rows, rowByPage, base, jumpTo, listRef]);

	const toggleCurrentRow = (index: number, rail?: HTMLElement) => {
		const rowIndex = rowByPage[index];
		const row = rows[rowIndex];
		if (!row || blocked.has(pages[index].id)) return;
		cancelPending();
		const next = row.folded ? expandRow(pages, folded, row) : new Set(folded).add(pages[index].id);
		if (row.folded && pages.slice(row.first, row.last + 1).some((page) => page.outline)) {
			setPending({ request: row.first + base });
			setFolded(next);
			return;
		}
		destination.current = { id: pages[index].id, offset: rail ? 0 : Math.min(0, rowOffset(rowIndex)), focus: !rail, rail };
		setFolded(next);
	};
	// Streaming replaces the row map on every frame. Keep the handler passed
	// to memoized turns stable while resolving clicks against the committed map.
	const latestToggle = useRef(toggleCurrentRow);
	useLayoutEffect(() => { latestToggle.current = toggleCurrentRow; });
	const toggleRow = useCallback((index: number, rail?: HTMLElement) => {
		latestToggle.current(index, rail);
	}, []);

	// A search result may be inside a merged fold. Reveal only that turn.
	const reveal = useCallback((index: number) => {
		const row = rowByPage[index];
		if (row === undefined) return;
		const id = pages[index].id;
		const next = folded.has(id) ? id : null;
		if (revealed === next) return jumpTo(row);
		destination.current = { id, offset: 0, focus: false };
		setRevealed(next);
	}, [rowByPage, folded, revealed, pages, jumpTo]);

	const expandAll = () => {
		cancelPending();
		const row = rows[scroll.activeIndex];
		if (row) {
			destination.current = { id: pages[row.first].id, offset: rowOffset(scroll.activeIndex), focus: false };
		}
		const unloaded = pages.findIndex((page) => page.outline);
		if (unloaded >= 0) setPending({ request: base + unloaded });
		setFolded(new Set());
		setNotice("");
	};

	const select = useCallback((request: Request, rail?: HTMLElement) => {
		highlight.current?.cancel();
		setNotice("");
		if (typeof request !== "number" && request.source === "rail") {
			const { low, high } = foldBounds(resolveSelection(request, view, base));
			if (low > high) {
				cancelPending();
				setNotice("书签相邻，中间没有可收起的回复");
				return;
			}
		}
		if (needsWindow(request)) {
			// The parent resolves the endpoints before applying the gesture.
			setPending({ request, rail });
			return;
		}
		cancelPending();
		if (typeof request === "number") {
			const index = request - base;
			const page = pages[index];
			if (!page?.user) return;
			const rowIndex = rowByPage[index];
			const reason = blocked.get(page.id);
			if (rail && !reason) return toggleRow(index, rail);
			if (rail && reason) setNotice(reason + "，暂时无法收起");
			jumpTo(rowIndex);
			if (rows[rowIndex].folded) {
				const summary = listRef.current?.children[rowIndex]?.querySelector("button");
				highlight.current = summary?.animate?.([
					{ backgroundColor: "color-mix(in srgb, var(--brand) 32%, var(--muted))", offset: 0.45 },
					{ backgroundColor: "var(--muted)" },
				], { duration: 400, easing: "ease-out" });
			}
			return;
		}
		const { source, from, to } = request;
		const result = foldBetween(pages, folded, blocked, from - base, to - base, source, view);
		if (!result) return;
		if (result.skipped.length) setNotice(result.skipped.join("、") + "的轮次已保留展开");
		const gutter = source === "gutter";
		// Keep the first selected row where it was, or at the reading line
		// after edge scrolling. Bookmark comparisons start at the first report.
		const offset = gutter ? Math.min(0, rowOffset(rowByPage[result.first])) : 0;
		destination.current = { id: pages[result.first].id, offset, focus: gutter };
		setFolded(result.next);
	}, [needsWindow, base, cancelPending, pages, view, rows, jumpTo, rowByPage, folded, blocked, rowOffset, listRef, toggleRow]);

	useLayoutEffect(() => {
		if (pending === null) return;
		if (!needsWindow(pending.request)) return select(pending.request, pending.rail);
		const escape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			event.stopPropagation();
			cancelPending();
		};
		window.addEventListener("keydown", escape, true);
		return () => window.removeEventListener("keydown", escape, true);
	}, [pending, needsWindow, select, cancelPending]);

	// Scrolling during a hold may prepend history or update run state. Resolve
	// the range against the latest committed view, never the pointerdown view.
	const latest = useRef(select);
	useLayoutEffect(() => { latest.current = select; }, [select]);
	const beginPress: BeginTurnPress = useCallback((event, button, target) => {
		if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
		stopPress.current?.();
		stopPress.current = trackTurnPress(event, button, target, (range) => {
			// A preview does not change row heights or interrupt live follow.
			if (range) cancelPending();
			setSelection(range);
		}, (range) => latest.current(range));
	}, [cancelPending]);

	const beginGutterPress = (event: PointerEvent, button: HTMLButtonElement, from: number) => {
		const viewport = viewportRef.current;
		const list = listRef.current;
		if (!list || !viewport) return;
		beginPress(event, button, {
			source: "gutter", from, viewport,
			hit: (y) => {
				const children = list.children;
				const index = turnIndexAt(children.length, y, (i) => children[i].getBoundingClientRect().top);
				const row = children[index] as HTMLElement | undefined;
				const number = Number(row?.dataset.pageNumber);
				return number > from ? Number(row?.dataset.lastNumber ?? number) : number;
			},
		});
	};

	const pendingNumber = pending === null ? null : earliest(pending.request);
	const hint = drag ? describeFold(drag)
		: pendingNumber !== null ? "正在加载第 " + pendingNumber + " 轮…" : notice;
	return {
		pendingRequest: pending && needsWindow(pending.request) ? pending.request : null,
		scroll, rows, rowByPage, bookmarks, folded: shown, blocked, toggleRow, select, reveal, clearReveal, expandAll, activeIndex,
		beginPress, beginGutterPress, drag, hint, pendingNumber, cancelPending, hasFolds: view.hidden.size > 0,
	};
}
