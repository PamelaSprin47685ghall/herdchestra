import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { QuoteIcon } from "lucide-react";
import { quoteText } from "../../lib/quote";

function messageAt(node: Node) {
	const element = node instanceof Element ? node : node.parentElement;
	if (element?.closest("button, input, textarea, [role=button], .clearlooks-code-bar")) return null;
	return element?.closest("[data-quotable]");
}

function selectedExcerpt(scope: HTMLElement) {
	const selection = window.getSelection();
	if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
	const range = selection.getRangeAt(0);
	const source = messageAt(range.startContainer);
	if (!source || !scope.contains(source) || source !== messageAt(range.endContainer)) return null;
	const text = quoteText(selection.toString());
	if (!text) return null;

	const stage = source.closest('[data-slot="turn-page-stage"]')?.getBoundingClientRect();
	if (!stage) return null;
	const top = Math.max(0, stage.top);
	const bottom = Math.min(window.innerHeight, stage.bottom);
	const rects = Array.from(range.getClientRects()).filter(r => r.width && r.bottom > top && r.top < bottom);
	if (!rects.length) return null;
	// Leave space below touch selection handles and out of the native copy menu.
	const first = rects[0];
	const last = rects[rects.length - 1];
	const touch = window.matchMedia("(pointer: coarse)").matches;
	const gap = touch ? 28 : 8;
	const below = first.top - top < 36 + gap || (touch && last.bottom + gap + 36 <= bottom);
	const anchor = below ? last : first;
	const x = Math.max(8, Math.min(window.innerWidth - 88, anchor.left + anchor.width / 2 - 40));
	const y = Math.max(top, Math.min(bottom - 36, below ? last.bottom + gap : first.top - gap - 36));
	return { text, source, x, y };
}

export function SelectionQuote({ inputRef, onQuote }: {
	inputRef: RefObject<HTMLTextAreaElement | null>;
	onQuote: (text: string) => void;
}) {
	const [target, setTarget] = useState<ReturnType<typeof selectedExcerpt>>(null);

	useEffect(() => {
		const scope = inputRef.current?.closest("main");
		if (!scope) return;
		let frame = 0;
		let dragging = false;
		const hide = () => {
			cancelAnimationFrame(frame);
			setTarget(null);
		};
		const update = () => {
			if (dragging) return;
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => setTarget(selectedExcerpt(scope)));
		};
		const down = (event: PointerEvent) => {
			if ((event.target as Element).closest("[data-slot=selection-quote]")) return;
			dragging = event.pointerType === "mouse" && event.button === 0;
			hide();
		};
		const up = () => {
			if (!dragging) return;
			dragging = false;
			update();
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key === "Escape") hide();
		};
		const listeners = new AbortController();
		const { signal } = listeners;
		document.addEventListener("selectionchange", update, { signal });
		document.addEventListener("pointerdown", down, { signal });
		document.addEventListener("pointerup", up, { signal });
		document.addEventListener("pointercancel", up, { signal });
		document.addEventListener("keydown", escape, { signal });
		window.addEventListener("resize", hide, { signal });
		window.addEventListener("scroll", hide, { capture: true, signal });
		return () => {
			cancelAnimationFrame(frame);
			listeners.abort();
		};
	}, [inputRef]);

	if (!target) return null;
	return createPortal(
		<button
			type="button"
			data-slot="selection-quote"
			className="bg-popover text-popover-foreground hover:bg-accent fixed z-50 inline-flex h-9 w-20 items-center justify-center gap-1.5 rounded-full border text-sm font-medium shadow-md select-none"
			style={{ left: target.x, top: target.y }}
			onPointerDown={event => event.preventDefault()}
			onClick={() => {
				setTarget(null);
				if (!target.source.isConnected) return;
				window.getSelection()?.removeAllRanges();
				onQuote(target.text);
			}}
		>
			<QuoteIcon className="size-4" aria-hidden="true" />
			引用
		</button>,
		document.body,
	);
}
