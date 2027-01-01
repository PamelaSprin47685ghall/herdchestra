import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { historyEdge, type HistoryDirection } from "../lib/history-window";

// A fold or a viewport resize may expose the end without a scroll event.
// Measure the real column, excluding temporary space below an aligned jump.
export function useHistoryEdges(
	viewportRef: RefObject<HTMLElement | null>, columnRef: RefObject<HTMLElement | null>,
	before: boolean, after: boolean, paused: boolean, load: (direction: HistoryDirection) => void,
	evicted?: HistoryDirection, requireMotion = false,
) {
	const motion = useRef<HistoryDirection | undefined>(undefined);
	const schedule = useRef<(() => void) | null>(null);
	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		const column = columnRef.current;
		if (!viewport || !column || paused || (!before && !after)) return;
		let frame = 0;
		const check = () => {
			frame = 0;
			const height = viewport.clientHeight;
			const top = viewport.scrollTop;
			// A short first paint is not a request to download more history.
			if (requireMotion && !motion.current) return;
			const edge = historyEdge(before, after, height, top, column.offsetHeight - top - height, motion.current, evicted);
			motion.current = undefined;
			if (edge) load(edge);
		};
		const queue = () => { if (!frame) frame = requestAnimationFrame(check); };
		schedule.current = queue;
		const observer = new ResizeObserver(queue);
		observer.observe(viewport);
		observer.observe(column);
		queue();
		return () => {
			schedule.current = null;
			observer.disconnect();
			cancelAnimationFrame(frame);
		};
	}, [viewportRef, columnRef, before, after, paused, load, evicted, requireMotion]);

	return useCallback((direction: HistoryDirection | undefined) => {
		if (!direction) return;
		motion.current = direction;
		schedule.current?.();
	}, []);
}
