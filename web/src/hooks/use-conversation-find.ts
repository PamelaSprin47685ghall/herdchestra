import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { locateMessage, matchRange, targetPart, type SearchTarget } from "../lib/conversation-search";
import type { TurnPage } from "../lib/turn-pages";
import type { useTurnFolding } from "./use-turn-folding";

export function useConversationFind(pages: TurnPage[], folding: ReturnType<typeof useTurnFolding>) {
	const [focusSeq, setFocusSeq] = useState(0);
	const [target, setTarget] = useState<SearchTarget | null>(null);
	const [error, setError] = useState("");
	const previousFocus = useRef<HTMLElement | null>(null);
	const { cancelPending, reveal, clearReveal } = folding;
	useLayoutEffect(() => { if (!target) clearReveal(); }, [target, clearReveal]);
	const open = useCallback(() => {
		if (!focusSeq) previousFocus.current = document.activeElement as HTMLElement | null;
		cancelPending();
		setFocusSeq((value) => value + 1);
	}, [focusSeq, cancelPending]);
	const close = useCallback(() => {
		setFocusSeq(0);
		setTarget(null);
		setError("");
		previousFocus.current?.focus({ preventScroll: true });
	}, []);
	const choose = useCallback((next: SearchTarget | null) => {
		cancelPending();
		setError("");
		setTarget(next);
	}, [cancelPending]);
	const enabled = pages.length > 0;
	useEffect(() => {
		if (!enabled) return;
		const keydown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || event.altKey || document.querySelector('[role="dialog"][data-state="open"]')) return;
			if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "f") open();
			else if (focusSeq && event.key === "Escape") close();
			else return;
			event.preventDefault();
			event.stopPropagation();
		};
		window.addEventListener("keydown", keydown, true);
		return () => window.removeEventListener("keydown", keydown, true);
	}, [enabled, focusSeq, open, close]);

	const index = useMemo(() => target ? locateMessage(pages, target.hit.id) : -1, [pages, target]);
	const jumped = useRef<SearchTarget | null>(null);
	useLayoutEffect(() => {
		if (!target || index < 0 || jumped.current === target) return;
		jumped.current = target;
		reveal(index);
	}, [index, target, reveal]);
	const row = folding.rowByPage[index];
	const { jumpTo, rowOffset } = folding.scroll;
	const alignedTarget = useRef<SearchTarget | null>(null);
	const align = useCallback((delta: number) => {
		if (!target || alignedTarget.current === target || row === undefined) return;
		alignedTarget.current = target;
		jumpTo(row, rowOffset(row) + delta);
	}, [target, row, jumpTo, rowOffset]);
	const missing = Boolean(target && index < 0 && jumped.current !== target && !error);
	return { focusSeq, open, close, choose, align, target, index, missing, error, setError };
}

// Wait for virtual rows, disclosures and Markdown to commit. Highlight the
// matching range without wrapping text nodes or moving the browser selection.
export function useFindRange(page: TurnPage, target: SearchTarget | null, align?: (delta: number) => void) {
	const root = useRef<HTMLElement>(null);
	const part = useMemo(() => target ? targetPart(page, target) : null, [page, target]);
	const [fallback, setFallback] = useState<SearchTarget | null>(null);
	const { part: area, key, occurrence } = part ?? {};
	useEffect(() => {
		const article = root.current;
		const viewport = article?.closest<HTMLElement>('[data-slot="turn-page-stage"]');
		if (!target || !article || !viewport || !area) return;
		let aligned = false;
		let frame = 0;
		const registry = typeof Highlight !== "undefined" ? CSS.highlights : undefined;
		const locate = () => {
			const container = area === "excerpt" ? article.querySelector('[data-slot="find-original"] mark') :
				area === "step" ? article.querySelector('[data-find-step="' + CSS.escape(key!) + '"]') :
				area === "prompt" ? article.querySelector('[data-slot="prompt-text"]') :
				area === "extra" ? article.querySelector('[data-find-extra="' + CSS.escape(target.hit.id) + '"]') :
				article.querySelector('[data-slot="turn-page-body"] [data-quotable]');
			if (!container) return;
			const range = matchRange(container, target.hit.match, occurrence ?? 0);
			if (!range || !range.getClientRects().length) return;
			if (registry) registry.set("conversation-find", new Highlight(range));
			else if (!aligned) range.startContainer.parentElement?.animate([{ backgroundColor: "#facc15" }, {}], 1800);
			setFallback(null);
			if (aligned) return;
			aligned = true;
			const steps = container.closest<HTMLElement>('[data-slot="processing-steps-scroll"]');
			if (steps) steps.scrollTop += range.getBoundingClientRect().top - steps.getBoundingClientRect().top - 36;
			const bounds = viewport.getBoundingClientRect();
			const rect = range.getBoundingClientRect();
			align?.(rect.top - bounds.top - viewport.clientHeight * 0.32);
			// A match can be far to the right in an unwrapped code line.
			const horizontal = range.startContainer.parentElement?.closest<HTMLElement>(".overflow-x-auto, .overflow-auto");
			if (horizontal) {
				const box = horizontal.getBoundingClientRect();
				if (rect.left < box.left || rect.right > box.right) horizontal.scrollLeft += rect.left - box.left - 24;
			}
		};
		const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(locate); };
		const observer = new MutationObserver(schedule);
		observer.observe(article, { childList: true, subtree: true, characterData: true });
		schedule();
		// Markdown syntax and abbreviated tool parameters can be present only in
		// source. Show the matched excerpt at the turn instead of losing it.
		const timer = window.setTimeout(() => { if (!aligned && area !== "excerpt") setFallback(target); }, 450);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
			clearTimeout(timer);
			registry?.delete("conversation-find");
		};
	}, [target, area, key, occurrence, align]);
	return { root, area, key, fallback: target && fallback === target ? target.hit : null };
}
