import { describe, expect, test } from "bun:test";
import { HOLD_MS, onBookmarkWheel, trackTurnPress } from "../../web/src/lib/turn-press";

function bookmarkRail() {
	const rail = Object.assign(new EventTarget(), { clientWidth: 320, scrollWidth: 800, scrollLeft: 180 });
	rail.addEventListener("wheel", onBookmarkWheel, { passive: false });
	const wheel = (deltaY, props = {}) => {
		const event = Object.assign(new Event("wheel", { cancelable: true, bubbles: true }), {
			deltaMode: 0, deltaY, deltaX: 0, ...props,
		});
		let stopped = false;
		event.stopPropagation = () => { stopped = true; };
		rail.dispatchEvent(event);
		return [rail.scrollLeft, event.defaultPrevented, stopped];
	};
	return { rail, wheel };
}

describe("bookmark wheel", () => {
	test("vertical ticks move only the rail and remain consumed at both ends", () => {
		const { wheel } = bookmarkRail();
		expect(wheel(60)).toEqual([240, true, true]);
		expect(wheel(500)).toEqual([480, true, true]);
		expect(wheel(120)).toEqual([480, true, true]);
		expect(wheel(-500)).toEqual([0, true, true]);
		expect(wheel(-120)).toEqual([0, true, true]);
		expect(wheel(12)).toEqual([12, true, true]);
	});

	test("folding or resizing to fit returns the next tick to the page", () => {
		const { rail, wheel } = bookmarkRail();
		rail.scrollLeft = 0;
		rail.scrollWidth = rail.clientWidth;
		expect(wheel(80)).toEqual([0, false, false]);
		rail.clientWidth = 200;
		expect(wheel(80)).toEqual([80, true, true]);
		rail.scrollLeft = 0;
		rail.clientWidth = 400;
		expect(wheel(-80)).toEqual([0, false, false]);
	});

	test("native horizontal swipes and zoom pass through, diagonal input uses just the dominant axis", () => {
		const { wheel } = bookmarkRail();
		expect(wheel(0, { deltaX: 90 })).toEqual([180, false, false]);
		expect(wheel(18, { ctrlKey: true })).toEqual([180, false, false]);
		expect(wheel(-36, { metaKey: true })).toEqual([180, false, false]);
		expect(wheel(-2, { deltaX: 70 })).toEqual([250, true, true]);
		expect(wheel(-60, { deltaX: 1 })).toEqual([190, true, true]);
	});

	test("line and page wheel modes are scaled in the rail's coordinates", () => {
		const { wheel } = bookmarkRail();
		expect(wheel(-3, { deltaMode: 1 })).toEqual([132, true, true]);
		expect(wheel(1, { deltaMode: 2 })).toEqual([452, true, true]);
	});
});

// The clock and the scrollable geometry are deterministic. Run the actual
// listeners on EventTargets without replacing global browser APIs.
function gesture(source = "rail", pointerType = "mouse", origin = 125) {
	let timer, frame, held, elapsed = 0;
	const preview = [], applied = [];
	const view = Object.assign(new EventTarget(), {
		setTimeout(fn, delay) { timer = { fn, delay }; return 1; },
		clearTimeout() { timer = null; },
		requestAnimationFrame(fn) { frame = fn; return 2; },
		cancelAnimationFrame() { frame = null; },
	});
	const viewport = Object.assign(new EventTarget(), {
		scrollTop: 0, scrollLeft: 0, clientWidth: 500, clientHeight: 500, scrollWidth: 1000, scrollHeight: 1000,
		getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 500 }),
	});
	const button = Object.assign(new EventTarget(), {
		ownerDocument: { defaultView: view }, isConnected: true,
		setPointerCapture(id) { held = id; },
		hasPointerCapture(id) { return held === id; },
		releasePointerCapture() { held = null; },
	});
	const event = (type, props) => Object.assign(Object.defineProperty(new Event(type, { cancelable: true }),
		"timeStamp", { value: elapsed }), {
		pointerType, pointerId: 1, buttons: 1, clientX: origin, clientY: origin, detail: 1, ...props,
	});
	const horizontal = source === "rail";
	const hit = (point) => 10 + Math.floor((point + (horizontal ? viewport.scrollLeft : viewport.scrollTop)) / 50);
	const cancel = trackTurnPress(event("pointerdown"), button, {
		source, from: hit(origin), viewport, hit,
	}, (range) => preview.push(range), (range) => applied.push(range));
	const send = (type, props, target = view) => target.dispatchEvent(event(type, props));
	return {
		button, viewport, preview, applied, cancel, send,
		advance: (ms) => { elapsed += ms; },
		move: (point) => send("pointermove", horizontal ? { clientX: point } : { clientY: point }),
		hold: () => { expect(timer?.delay).toBe(HOLD_MS); timer.fn(); },
		frame: (elapsed) => { const tick = frame; frame = null; tick?.(performance.now() + elapsed); },
		idle: () => !timer && !frame && !held,
	};
}

describe("bookmark and reply gestures", () => {
	test("a short press is still a normal click and small jitter is tolerated", () => {
		const g = gesture();
		g.move(130);
		g.send("pointerup");
		expect(g.idle()).toBe(true);
		expect(g.send("click")).toBe(true);
		expect(g.preview).toEqual([]);
	});

	test("hold previews changes, release commits just once and swallows only its own click", () => {
		const g = gesture();
		expect(HOLD_MS).toBe(350);
		g.move(128);
		g.hold();
		g.move(280);
		g.move(376);
		g.move(377);
		expect(g.preview.map((r) => r.to)).toEqual([12, 15, 17]);
		expect(g.applied).toEqual([]);
		g.send("pointerup", { pointerId: 7 });
		expect(g.button.hasPointerCapture(1)).toBe(true);
		g.send("pointerup");
		expect(g.preview.at(-1)).toBeNull();
		expect(g.applied).toEqual([{ source: "rail", from: 12, to: 17 }]);
		expect(g.idle()).toBe(true);
		expect(g.send("click", { detail: 0 })).toBe(true);
		expect(g.send("click")).toBe(false);
		expect(g.send("click")).toBe(true);
	});

	test("a gutter move at the threshold still selects when rendering delayed the timer", () => {
		for (const delay of [HOLD_MS - 1, HOLD_MS]) {
			const g = gesture("gutter");
			g.advance(delay);
			g.move(375);
			g.send("pointerup");
			expect(g.applied.length).toBe(delay === HOLD_MS ? 1 : 0);
			expect(g.send("click")).toBe(false);
			expect(g.idle()).toBe(true);
		}
	});

	test("a stationary hold and dragging back to the start do nothing", () => {
		for (const source of ["rail", "gutter"]) {
			const g = gesture(source);
			g.hold();
			if (source === "gutter") { g.move(355); g.move(124); }
			g.send("pointerup");
			expect(g.applied).toEqual([]);
			expect(g.send("click")).toBe(false);
		}
	});

	test("rail drag selects immediately in both directions and folds only on release", () => {
		for (const pointer of ["mouse", "pen"]) {
			for (const [start, end] of [[12, 17], [17, 12]]) {
				const g = gesture("rail", pointer, (start - 10) * 50 + 25);
				const range = { source: "rail", from: start, to: end };
				g.move((end - 10) * 50 + 25);
				expect(g.preview.at(-1)).toEqual(range);
				expect(g.applied).toEqual([]);
				g.send("pointerup");
				expect(g.applied).toEqual([range]);
				expect(g.send("click")).toBe(false);
				expect(g.idle()).toBe(true);
			}
		}
	});

	test("dragging back to the starting bookmark cancels without jumping", () => {
		const mouse = gesture();
		mouse.move(226);
		mouse.advance(HOLD_MS);
		mouse.move(125);
		mouse.send("pointerup");
		expect(mouse.viewport.scrollLeft).toBe(0);
		expect(mouse.preview.map((range) => range?.to)).toEqual([12, 14, 12, undefined]);
		expect(mouse.applied).toEqual([]);
		expect(mouse.send("click")).toBe(false);
		expect(mouse.idle()).toBe(true);
		mouse.send("pointerdown");
		expect(mouse.send("click")).toBe(true);
	});

	test("touch pans and ordinary scroll never fold", () => {
		for (const source of ["rail", "gutter"]) {
			const g = gesture(source, "touch");
			expect(g.send("touchmove", {}, g.button)).toBe(true);
			g.move(300);
			expect(g.idle()).toBe(true);
			expect(g.preview).toEqual([]);
			g.send("pointerdown");
			expect(g.send("click")).toBe(true);
		}
		const g = gesture();
		g.send("scroll", {}, g.viewport);
		expect(g.idle()).toBe(true);
	});

	test("upward gutter drag uses the last preview on touch release", () => {
		const g = gesture("gutter", "touch", 375);
		g.hold();
		expect(g.send("touchmove", {}, g.button)).toBe(false);
		g.move(125);
		g.send("pointerup", { clientY: 0 });
		expect(g.applied).toEqual([{ source: "gutter", from: 17, to: 12 }]);
		expect(g.send("touchmove", {}, g.button)).toBe(true);
	});

	test("the edge keeps scrolling and hit testing a stationary pointer on either axis", () => {
		for (const source of ["rail", "gutter"]) {
			const g = gesture(source);
			g.hold();
			g.move(570);
			expect(g.preview.at(-1).to).toBe(19);
			g.frame(35);
			g.frame(70);
			expect(g.preview.at(-1).to).toBeGreaterThan(19);
			expect(g.viewport[source === "rail" ? "scrollTop" : "scrollLeft"]).toBe(0);
			g.send("pointerup");
			expect(g.idle()).toBe(true);
			expect(g.applied[0]).toEqual(g.preview.at(-2));
		}
		const sticky = gesture("gutter", "mouse", 15);
		sticky.viewport.scrollTop = 200;
		sticky.hold();
		sticky.move(26);
		sticky.frame(35);
		expect(sticky.viewport.scrollTop).toBe(200);
		sticky.cancel();
	});

	test("escape, interrupted capture, blur and unmount cancel the entire gesture", () => {
		for (const type of ["keydown", "pointercancel", "lostpointercapture", "blur", "unmount"]) {
			const g = gesture("gutter");
			g.hold();
			g.move(499);
			if (type === "unmount") g.cancel();
			else g.send(type, { key: "Escape" }, type === "lostpointercapture" ? g.button : undefined);
			g.send("pointerup");
			expect(g.idle()).toBe(true);
			expect(g.send("click")).toBe(false);
			expect(g.applied).toEqual([]);
			expect(g.preview.at(-1)).toBeNull();
		}
	});
});
