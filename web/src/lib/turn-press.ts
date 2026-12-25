import type { FoldRange, FoldSource } from "./turn-folding";

export const HOLD_MS = 350;

export type PressTarget = {
	source: FoldSource;
	from: number;
	viewport: HTMLElement;
	hit: (position: number) => number;
};

export type BeginTurnPress = (event: PointerEvent, button: HTMLButtonElement, target: PressTarget) => void;

export function onBookmarkWheel(event: WheelEvent) {
	// Leave browser zoom and purely horizontal trackpad momentum native.
	if (event.defaultPrevented || event.ctrlKey || event.metaKey || !event.deltaY) return;
	const rail = event.currentTarget as HTMLElement;
	const max = rail.scrollWidth - rail.clientWidth;
	if (max <= 0) return;

	// Ownership depends on overflow, not on whether this particular delta
	// moves the rail. Repeated wheel ticks at either end stay here.
	event.preventDefault();
	event.stopPropagation();
	const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.clientWidth : 1;
	const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
	rail.scrollLeft = Math.max(0, Math.min(max, rail.scrollLeft + delta * unit));
}

// Slow near the edge of the activation zone, faster at the actual boundary.
// The pointer can be held still at the boundary to traverse long answers.
export function scrollRate(position: number, start: number, end: number, horizontal: boolean) {
	const zone = Math.min((end - start) / 4, horizontal ? 24 : 56);
	if (zone <= 0) return 0;
	const distance = Math.min(position - start, end - position);
	if (distance >= zone) return 0;
	const direction = position < start + zone ? -1 : 1;
	const strength = 1 - Math.max(0, distance) / zone;
	return direction * (0.08 + 0.92 * strength ** 2) * (horizontal ? 480 : 1200);
}

// The click that browsers synthesize after pointerup must not also open the
// group we just folded. A new press or a keyboard activation is independent.
function suppressReleaseClick(view: Window) {
	const guard = new AbortController();
	const options = { capture: true, signal: guard.signal };
	view.addEventListener("click", (event) => {
		if (!event.detail) return;
		guard.abort();
		event.preventDefault();
		event.stopImmediatePropagation();
	}, options);
	// Escape can precede release by an arbitrary amount of time.
	view.addEventListener("pointerdown", () => guard.abort(), options);
}

export function trackTurnPress(
	down: PointerEvent,
	button: HTMLButtonElement,
	target: PressTarget,
	preview: (range: FoldRange | null) => void,
	commit: (range: FoldRange) => void,
) {
	const { source, from, viewport } = target;
	const view = button.ownerDocument.defaultView!;
	const horizontal = source === "rail";
	const coordinate = (event: PointerEvent) => horizontal ? event.clientX : event.clientY;
	const origin = coordinate(down);
	const tolerance = down.pointerType === "touch" ? 10 : 6;
	const controller = new AbortController();
	const { signal } = controller;
	const capture = { capture: true, signal };
	let selecting = false;
	let position = origin;
	let to = from;
	let frame = 0;
	let lastTime = 0;
	let moved = false;

	const updateTarget = () => {
		const bounds = viewport.getBoundingClientRect();
		const start = horizontal ? bounds.left : bounds.top;
		const end = horizontal ? bounds.right : bounds.bottom;
		const next = target.hit(Math.max(start, Math.min(end - 1, position)));
		if (next > 0 && next !== to) {
			to = next;
			preview({ source, from, to });
		}
	};
	const tick = (time: number) => {
		frame = 0;
		const bounds = viewport.getBoundingClientRect();
		const speed = horizontal
			? scrollRate(position, bounds.left, bounds.right, true)
			: scrollRate(position, bounds.top, bounds.bottom, false);
		// A sticky arrow may already be at the top. Moving down from it
		// should never start an upward scroll.
		if (speed * (position - origin) <= 0) return;
		const key = horizontal ? "scrollLeft" : "scrollTop";
		const before = viewport[key];
		const limit = horizontal ? viewport.scrollWidth - viewport.clientWidth : viewport.scrollHeight - viewport.clientHeight;
		if (speed < 0 ? before <= 0 : before >= limit) return;
		viewport[key] += speed * Math.max(0, Math.min(40, time - lastTime)) / 1000;
		if (viewport[key] !== before) {
			lastTime = time;
			updateTarget();
		}
		if (!signal.aborted) frame = view.requestAnimationFrame(tick);
	};

	const finish = (apply: boolean, swallow = true) => {
		if (signal.aborted) return;
		controller.abort();
		view.clearTimeout(timer);
		view.cancelAnimationFrame(frame);
		if (button.hasPointerCapture(down.pointerId)) button.releasePointerCapture(down.pointerId);
		if (swallow) suppressReleaseClick(view);
		if (selecting) {
			preview(null);
			if (apply && from !== to) commit({ source, from, to });
		}
	};
	const cancel = () => finish(false);
	const startFold = () => {
		if (!button.isConnected) return cancel();
		selecting = true;
		button.setPointerCapture(down.pointerId);
		preview({ source, from, to });
	};
	const timer = view.setTimeout(startFold, HOLD_MS);

	view.addEventListener("pointermove", (event) => {
		if (event.pointerId !== down.pointerId) return;
		if (!(event.buttons & 1)) return cancel();
		position = coordinate(event);
		// A mouse or pen can select directly on the rail. A finger needs
		// the hold so ordinary horizontal swipes can still browse bookmarks.
		const directDrag = horizontal && down.pointerType !== "touch" && Math.abs(position - origin) >= tolerance;
		if (!selecting && (directDrag || event.timeStamp - down.timeStamp >= HOLD_MS)) {
			view.clearTimeout(timer);
			startFold();
			if (signal.aborted) return;
		}
		if (!selecting) {
			const distance = Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY);
			// Cancel accidental clicks during native pans or off-axis movement.
			if (distance >= tolerance) cancel();
			return;
		}
		if (!moved && Math.abs(position - origin) < tolerance) return;
		moved = true;
		updateTarget();
		if (!frame) {
			lastTime = performance.now();
			frame = view.requestAnimationFrame(tick);
		}
	}, capture);
	view.addEventListener("pointerup", (event) => {
		if (event.pointerId !== down.pointerId) return;
		// Apply exactly the range the user saw, even if the last release
		// coordinate differs from the last pointermove on a touch device.
		finish(true, selecting);
	}, capture);
	view.addEventListener("pointercancel", (event) => {
		if (event.pointerId === down.pointerId) cancel();
	}, capture);
	button.addEventListener("lostpointercapture", cancel, { signal });
	view.addEventListener("pointerdown", () => finish(false, false), capture);
	view.addEventListener("blur", cancel, { signal });
	view.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || event.isComposing) return;
		event.preventDefault();
		event.stopPropagation();
		cancel();
	}, capture);
	viewport.addEventListener("scroll", () => {
		if (!selecting) cancel();
		else if (moved) updateTarget();
	}, { signal, passive: true });
	// Register before the first touchmove. Only a deliberate hold takes
	// ownership of the gesture. Do not intercept wheel or native quick pans.
	button.addEventListener("touchmove", (event) => {
		if (selecting && event.cancelable) event.preventDefault();
	}, { signal, passive: false });
	button.addEventListener("contextmenu", (event) => {
		if (selecting || down.pointerType === "touch") event.preventDefault();
	}, { signal });
	return cancel;
}
