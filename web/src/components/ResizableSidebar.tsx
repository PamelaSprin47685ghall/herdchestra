import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";

const key = "herd.omp-ui.sidebar.width";
const defaultWidth = 256;
const minWidth = 208;
const maxWidth = 480;

function readWidth() {
	try {
		const value = Number(localStorage.getItem(key));
		if (Number.isInteger(value) && value >= minWidth && value <= maxWidth) return value;
	} catch { /* Browser storage may be unavailable. */ }
	return defaultWidth;
}

function availableWidth() {
	// Leave the composer and transcript at least 500 CSS pixels on desktop.
	return Math.max(minWidth, Math.min(maxWidth, window.innerWidth - 500));
}

export function ResizableSidebar({ open, children }: { open: boolean; children: ReactNode }) {
	const [preferred, setPreferred] = useState(readWidth);
	const [limit, setLimit] = useState(availableWidth);
	const [preview, setPreview] = useState<number | null>(null);
	const start = useRef<{ id: number; x: number; width: number } | null>(null);
	const width = Math.min(limit, preview ?? preferred);

	useEffect(() => {
		const resize = () => setLimit(availableWidth());
		const sync = (event: StorageEvent) => {
			if (event.key === key || event.key === null) setPreferred(readWidth());
		};
		window.addEventListener("resize", resize);
		window.addEventListener("storage", sync);
		return () => {
			window.removeEventListener("resize", resize);
			window.removeEventListener("storage", sync);
		};
	}, []);

	function save(value: number) {
		setPreferred(value);
		try { localStorage.setItem(key, String(value)); } catch { /* Keep the in-memory preference. */ }
	}

	function pointerWidth(event: PointerEvent) {
		const drag = start.current;
		if (drag?.id !== event.pointerId) return null;
		return Math.round(Math.max(minWidth, Math.min(limit, drag.width + event.clientX - drag.x)));
	}

	function endDrag() {
		start.current = null;
		setPreview(null);
	}

	if (!open) return null;
	return (
		<aside id="desktop-session-sidebar" className="bg-sidebar relative hidden shrink-0 border-r md:flex md:flex-col" style={{ width }}>
			{children}
			<div
				role="separator" aria-label="调整侧栏宽度" aria-orientation="vertical" aria-controls="desktop-session-sidebar"
				aria-valuemin={minWidth} aria-valuemax={limit} aria-valuenow={width} aria-valuetext={width + " 像素"} tabIndex={0}
				title="拖动调整宽度，左右方向键微调，双击恢复默认"
				className="group absolute inset-y-0 right-0 z-10 w-2 translate-x-1/2 cursor-col-resize touch-none select-none focus-visible:outline-none"
				onPointerDown={event => {
					if (event.button !== 0 || !event.isPrimary) return;
					event.preventDefault();
					event.currentTarget.focus({ preventScroll: true });
					event.currentTarget.setPointerCapture(event.pointerId);
					start.current = { id: event.pointerId, x: event.clientX, width };
				}}
				onPointerMove={event => {
					const next = pointerWidth(event);
					if (next !== null) setPreview(next);
				}}
				onPointerUp={event => {
					const next = pointerWidth(event);
					if (next === null) return;
					if (next !== start.current?.width) save(next);
					endDrag();
				}}
				onLostPointerCapture={endDrag}
				onDoubleClick={() => save(defaultWidth)}
				onKeyDown={event => {
					if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
					event.preventDefault();
					event.stopPropagation();
					const next = Math.max(minWidth, Math.min(limit, width + (event.key === "ArrowLeft" ? -8 : 8)));
					if (next !== width) save(next);
				}}
			>
				<span aria-hidden="true" className="group-hover:bg-brand/60 group-focus-visible:bg-brand group-active:bg-brand mx-auto block h-full w-0.5" />
			</div>
		</aside>
	);
}
