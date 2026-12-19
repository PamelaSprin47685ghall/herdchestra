import { useEffect, useRef } from "react";
import type { TurnPage } from "../../lib/turn-pages";

const NODE_SIZE = 28;
const CONNECTOR_WIDTH = 16;
const PITCH = NODE_SIZE + CONNECTOR_WIDTH;
const EDGE_PAD = 28;
const GOLDEN_RATIO = 0.618;
const MOBILE_BREAKPOINT = 640;

const IDLE_SIGMA = 3.2;
const HOVER_SIGMA = 2.4;
const IDLE_MIN_SCALE = 0.82;
const IDLE_MAX_SCALE = 1.06;
const HOVER_MIN_SCALE = 0.76;
const HOVER_MAX_SCALE = 1.3;
const IDLE_FADE_RADIUS = 8;
const HOVER_FADE_RADIUS = 9;

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export function TurnPager({
	pages,
	activeIndex,
	earlierTurns = 0,
	runningPageIds,
	hasMoreHistory = false,
	loadingEarlier = false,
	embedded = false,
	onSelectIndex,
	onSelectPlaceholder,
}: {
	pages: readonly TurnPage[];
	activeIndex: number;
	earlierTurns?: number;
	runningPageIds: ReadonlySet<string>;
	hasMoreHistory?: boolean;
	loadingEarlier?: boolean;
	embedded?: boolean;
	onSelectIndex: (index: number) => void;
	onSelectPlaceholder?: (virtualIndex: number) => void;
	onLoadEarlier?: () => void;
}) {
	const viewportRef = useRef<HTMLDivElement | null>(null);
	const trackRef = useRef<HTMLDivElement | null>(null);
	const nodeRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const connectorRefs = useRef<(HTMLSpanElement | null)[]>([]);

	const stateRef = useRef({
		hovered: false,
		pressing: false,
		pressMoved: false,
		pressStartX: 0,
		focusIndex: 0,
		suppressClickUntil: 0,
		pointerX: 0,
		viewportWidth: 0,
		currentOffset: 0,
		currentFocus: 0,
		currentHoverBlend: 0,
		initialized: false,
		rafId: 0,
		lastTs: 0,
		reducedMotion: false,
	});

	const unloadedCount = Math.max(0, Math.trunc(earlierTurns));
	const totalCount = unloadedCount + pages.length;
	const visible = totalCount > 1 || (totalCount === 1 && hasMoreHistory);
	const safeActiveLocal = pages.length > 0 ? clamp(activeIndex, 0, pages.length - 1) : 0;
	const safeVirtualActive = totalCount > 0 ? clamp(unloadedCount + safeActiveLocal, 0, totalCount - 1) : 0;

	const safeActiveRef = useRef(safeVirtualActive);
	const countRef = useRef(totalCount);
	safeActiveRef.current = safeVirtualActive;
	countRef.current = totalCount;

	const scheduleFrameRef = useRef<() => void>(() => {});

	const commitVirtualIndex = (virtualIndex: number) => {
		const target = clamp(virtualIndex, 0, Math.max(0, countRef.current - 1));
		if (target < unloadedCount) {
			onSelectPlaceholder?.(target);
		} else {
			onSelectIndex(target - unloadedCount);
		}
	};

	useEffect(() => {
		if (typeof window === "undefined") return;
		const media = window.matchMedia("(prefers-reduced-motion: reduce)");
		const update = () => {
			stateRef.current.reducedMotion = media.matches;
			scheduleFrameRef.current();
		};
		update();
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);

	useEffect(() => {
		if (!visible) return;
		const applyFrame = (ts: number) => {
			const s = stateRef.current;
			s.rafId = 0;

			const viewport = viewportRef.current;
			const track = trackRef.current;
			const count = countRef.current;
			if (!viewport || !track || count === 0) return;

			const viewW = s.viewportWidth || viewport.clientWidth;
			if (viewW <= 0) return;

			const isMobile = typeof window !== "undefined" ? window.innerWidth < MOBILE_BREAKPOINT : viewW < MOBILE_BREAKPOINT;
			const trackW = count * NODE_SIZE + Math.max(0, count - 1) * CONNECTOR_WIDTH;
			const activeIdx = safeActiveRef.current;
			const maxIdx = Math.max(0, count - 1);
			const centerOffset = (viewW - trackW) / 2;
			const firstCenter = NODE_SIZE / 2;
			const lastCenter = trackW - NODE_SIZE / 2;

			const rawSpan = isMobile ? viewW - EDGE_PAD * 2 : viewW * (GOLDEN_RATIO * 2 - 1);
			const effectiveSpan = isMobile ? Math.max(1, rawSpan) : Math.max(1, Math.min(viewW - EDGE_PAD * 2, Math.max(rawSpan, 240)));
			const leftAnchorX = isMobile ? EDGE_PAD : (viewW - effectiveSpan) / 2;
			const rightAnchorX = isMobile ? viewW - EDGE_PAD : (viewW + effectiveSpan) / 2;
			const anchorSpan = Math.max(1, rightAnchorX - leftAnchorX);
			const needsPan = maxIdx > 0 && lastCenter - firstCenter > anchorSpan;

			const activeU = maxIdx > 0 ? activeIdx / maxIdx : 0.5;
			const idleOffset = needsPan
				? leftAnchorX + activeU * anchorSpan - (firstCenter + activeIdx * PITCH)
				: centerOffset;

			let targetOffset = idleOffset;
			let targetFocus = activeIdx;
			const targetHoverBlend = s.hovered || s.pressing ? 1 : 0;

			if (s.hovered || s.pressing) {
				if (needsPan) {
					const u = clamp((s.pointerX - leftAnchorX) / anchorSpan, 0, 1);
					const ptrX = leftAnchorX + u * anchorSpan;
					const focusX = firstCenter + u * (lastCenter - firstCenter);
					targetOffset = ptrX - focusX;
					targetFocus = u * maxIdx;
				} else {
					const localX = s.pointerX - centerOffset;
					targetFocus = clamp((localX - firstCenter) / PITCH, 0, maxIdx);
				}
				s.focusIndex = Math.round(targetFocus);
			}

			const dt = s.lastTs > 0 ? Math.min(0.05, (ts - s.lastTs) / 1000) : 0.016;
			s.lastTs = ts;

			if (!s.initialized || s.reducedMotion) {
				s.currentOffset = targetOffset;
				s.currentFocus = targetFocus;
				s.currentHoverBlend = targetHoverBlend;
				s.initialized = true;
			} else {
				const lerpOffset = 1 - Math.exp(-dt * (s.hovered || s.pressing ? 16 : 10));
				const lerpFocus = 1 - Math.exp(-dt * 20);
				const lerpHover = 1 - Math.exp(-dt * 12);
				s.currentOffset += (targetOffset - s.currentOffset) * lerpOffset;
				s.currentFocus += (targetFocus - s.currentFocus) * lerpFocus;
				s.currentHoverBlend += (targetHoverBlend - s.currentHoverBlend) * lerpHover;
			}

			track.style.transform = `translate3d(${s.currentOffset.toFixed(2)}px, 0, 0)`;

			const blend = s.currentHoverBlend;
			const sigma = IDLE_SIGMA + (HOVER_SIGMA - IDLE_SIGMA) * blend;
			const minScale = IDLE_MIN_SCALE + (HOVER_MIN_SCALE - IDLE_MIN_SCALE) * blend;
			const maxScale = IDLE_MAX_SCALE + (HOVER_MAX_SCALE - IDLE_MAX_SCALE) * blend;
			const fadeRadius = IDLE_FADE_RADIUS + (HOVER_FADE_RADIUS - IDLE_FADE_RADIUS) * blend;
			const overflowsLeft = s.currentOffset < -1;
			const overflowsRight = s.currentOffset + trackW > viewW + 1;
			const anyEdgeOverflow = overflowsLeft || overflowsRight;
			const fadeSpan = Math.max(24, viewW * 0.14);

			for (let i = 0; i < count; i++) {
				const node = nodeRefs.current[i];
				if (node) {
					const dist = Math.abs(i - s.currentFocus);
					const influence = Math.exp(-(dist * dist) / (2 * sigma * sigma));
					const isActive = i === activeIdx;
					const scale = s.reducedMotion
						? isActive
							? 1.04
							: 1
						: minScale + (maxScale - minScale) * influence;
					const edgeX = s.currentOffset + firstCenter + i * PITCH;
					const leftEdge = overflowsLeft ? clamp(edgeX / fadeSpan, 0, 1) : 1;
					const rightEdge = overflowsRight ? clamp((viewW - edgeX) / fadeSpan, 0, 1) : 1;
					const edgeRatio = Math.min(leftEdge, rightEdge);
					const fadeT = clamp(1 - dist / fadeRadius, 0, 1);
					const dofOpacity = fadeT * fadeT * (3 - 2 * fadeT);
					const baseOpacity = dofOpacity * edgeRatio;
					const opacity = isActive
						? baseOpacity + (Math.max(edgeRatio, 0.9) - baseOpacity) * (1 - blend)
						: baseOpacity;
					const liftY = s.reducedMotion ? 0 : -influence * 1.5 * blend;

					node.style.transform = `translate3d(0, ${liftY.toFixed(2)}px, 0) scale(${scale.toFixed(3)})`;
					node.style.opacity = opacity.toFixed(3);
					node.style.pointerEvents = opacity < 0.02 ? "none" : "auto";
					node.style.zIndex = String(Math.round(influence * 100) + (isActive ? 10 : 0));
				}

				if (i > 0) {
					const connector = connectorRefs.current[i];
					if (connector) {
						const midDist = Math.abs(i - 0.5 - s.currentFocus);
						const fadeT = clamp(1 - midDist / fadeRadius, 0, 1);
						const dofOpacity = fadeT * fadeT * (3 - 2 * fadeT);
						const edgeX = s.currentOffset + i * PITCH - CONNECTOR_WIDTH / 2;
						const leftEdge = overflowsLeft ? clamp(edgeX / fadeSpan, 0, 1) : 1;
						const rightEdge = overflowsRight ? clamp((viewW - edgeX) / fadeSpan, 0, 1) : 1;
						const opacity = dofOpacity * Math.min(leftEdge, rightEdge);
						connector.style.opacity = opacity.toFixed(3);
					}
				}
			}

			const leftStop = overflowsLeft ? "transparent 0%, black 10%" : "black 0%";
			const rightStop = overflowsRight ? "black 90%, transparent 100%" : "black 100%";
			const maskStyle = anyEdgeOverflow
				? `linear-gradient(to right, ${leftStop}, ${rightStop})`
				: "none";
			viewport.style.maskImage = maskStyle;
			viewport.style.webkitMaskImage = maskStyle;

			const unsettled =
				Math.abs(targetOffset - s.currentOffset) > 0.25 ||
				Math.abs(targetFocus - s.currentFocus) > 0.005 ||
				Math.abs(targetHoverBlend - s.currentHoverBlend) > 0.005;

			if (unsettled && !s.reducedMotion) {
				s.rafId = requestAnimationFrame(applyFrame);
			} else {
				s.lastTs = 0;
			}
		};

		scheduleFrameRef.current = () => {
			if (stateRef.current.rafId === 0) {
				stateRef.current.rafId = requestAnimationFrame(applyFrame);
			}
		};

		const viewport = viewportRef.current;
		if (!viewport) return;

		stateRef.current.viewportWidth = viewport.clientWidth;
		scheduleFrameRef.current();

		const observer = new ResizeObserver((entries) => {
			const width = entries[0]?.contentRect.width ?? viewport.clientWidth;
			stateRef.current.viewportWidth = width;
			scheduleFrameRef.current();
		});
		observer.observe(viewport);

		return () => {
			observer.disconnect();
			if (stateRef.current.rafId !== 0) {
				cancelAnimationFrame(stateRef.current.rafId);
				stateRef.current.rafId = 0;
			}
		};
	}, [visible, totalCount]);

	useEffect(() => {
		scheduleFrameRef.current();
	}, [safeVirtualActive, totalCount]);

	if (!visible) return null;

	const isOverVisibleNode = (localX: number) => {
		const s = stateRef.current;
		if (!s.initialized) return true;
		const count = countRef.current;
		const firstCenter = NODE_SIZE / 2;
		for (let i = 0; i < count; i++) {
			const node = nodeRefs.current[i];
			if (!node) continue;
			const op = node.style.opacity === "" ? 1 : parseFloat(node.style.opacity);
			if (op < 0.18) continue;
			const center = s.currentOffset + firstCenter + i * PITCH;
			if (Math.abs(localX - center) <= PITCH * 0.75) return true;
		}
		return false;
	};

	const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const s = stateRef.current;
		const rect = viewport.getBoundingClientRect();
		const localX = event.clientX - rect.left;
		s.pressing = true;
		s.pressMoved = false;
		s.pressStartX = event.clientX;
		s.pointerX = localX;
		s.hovered = true;
		scheduleFrameRef.current();
	};

	const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const s = stateRef.current;
		const rect = viewport.getBoundingClientRect();
		const localX = event.clientX - rect.left;

		if (s.pressing) {
			if (Math.abs(event.clientX - s.pressStartX) > 4) s.pressMoved = true;
			s.pointerX = localX;
			s.hovered = true;
			scheduleFrameRef.current();
			return;
		}

		if (event.pointerType === "touch") return;
		if (!s.hovered && !isOverVisibleNode(localX)) return;
		s.hovered = true;
		s.pointerX = localX;
		scheduleFrameRef.current();
	};

	const handlePointerUp = () => {
		const s = stateRef.current;
		if (!s.pressing) return;
		const shouldCommit = s.pressMoved;
		const target = s.focusIndex;
		s.pressing = false;
		s.pressMoved = false;
		s.hovered = false;
		if (shouldCommit) {
			s.suppressClickUntil = performance.now() + 250;
			commitVirtualIndex(target);
		}
		scheduleFrameRef.current();
	};

	const handlePointerCancel = () => {
		const s = stateRef.current;
		s.pressing = false;
		s.pressMoved = false;
		s.hovered = false;
		scheduleFrameRef.current();
	};

	const handlePointerLeave = () => {
		const s = stateRef.current;
		if (s.pressing) return;
		s.hovered = false;
		scheduleFrameRef.current();
	};

	const rail = (
		<div
				ref={viewportRef}
				role="tablist"
				aria-label="页表"
				onPointerDown={handlePointerDown}
				onPointerMove={handlePointerMove}
				onPointerUp={handlePointerUp}
				onPointerCancel={handlePointerCancel}
				onPointerLeave={handlePointerLeave}
				className="relative flex h-9 w-full touch-pan-y items-center overflow-hidden select-none"
			>
				<div
					ref={trackRef}
					className="flex shrink-0 items-center will-change-transform"
				>
					{Array.from({ length: totalCount }, (_, virtualIndex) => {
						const isPlaceholder = virtualIndex < unloadedCount;
						const page = isPlaceholder ? null : pages[virtualIndex - unloadedCount];
						const pageNumber = virtualIndex + 1;
						const active = virtualIndex === safeVirtualActive;
						const running = page ? runningPageIds.has(page.id) : false;
						const key = page ? page.id : `placeholder:${pageNumber}`;
						return (
							<div key={key} className="flex shrink-0 items-center">
								{virtualIndex > 0 && (
									<span
										ref={(el) => {
											connectorRefs.current[virtualIndex] = el;
										}}
										aria-hidden
										className={`h-[2px] w-4 shrink-0 rounded-full transition-colors ${virtualIndex <= safeVirtualActive ? "bg-brand/45" : "bg-border"}`}
									/>
								)}
								<button
									ref={(el) => {
										nodeRefs.current[virtualIndex] = el;
									}}
									type="button"
									role="tab"
									aria-selected={active}
									aria-current={active ? "page" : undefined}
									data-page-number={pageNumber}
									data-page-active={active ? "true" : "false"}
									data-page-running={running ? "true" : "false"}
									data-page-loaded={isPlaceholder ? "false" : "true"}
									data-primary={active ? "true" : undefined}
									disabled={isPlaceholder && loadingEarlier}
									title={
										page
											? `第 ${pageNumber} 页${page.isSteer ? "（插话）" : ""}：${page.preview}`
											: `第 ${pageNumber} 页（未加载，点击加载并跳转）`
									}
									onClick={() => {
										if (performance.now() < stateRef.current.suppressClickUntil) return;
										commitVirtualIndex(virtualIndex);
									}}
									className={`clearlooks-btn relative inline-flex h-7 min-w-7 shrink-0 items-center justify-center px-1 text-xs tabular-nums will-change-transform ${active ? "" : "text-muted-foreground hover:text-foreground"} ${isPlaceholder ? "border-dashed" : ""}`}
								>
									<span>{pageNumber}</span>
									{running && (
										<span
											aria-label="执行中"
											className={`absolute -top-0.5 -right-0.5 size-2 rounded-full ${active ? "bg-[var(--bot-yellow-dot)] ring-2 ring-brand animate-pulse" : "bg-[var(--bot-green-dot)] ring-2 ring-background animate-pulse"}`}
										/>
									)}
								</button>
							</div>
						);
					})}
				</div>
		</div>
	);

	if (embedded) return rail;

	return (
		<nav
			aria-label="回合翻页导航"
			className="clearlooks-chrome bg-background/95 border-border flex shrink-0 items-center border-b px-2 py-1 md:px-3"
		>
			{rail}
		</nav>
	);
}
