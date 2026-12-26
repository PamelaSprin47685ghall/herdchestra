import { usePreferences } from "../../hooks/use-preferences";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2Icon, ChevronDownIcon, Loader2Icon, SparklesIcon } from "lucide-react";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@herd/deer-flow-ui/ui/collapsible";
import { IncremarkMessage } from "../IncremarkMessage";
import { useWindowedScroll } from "../../hooks/use-windowed-scroll";
import { StepFooterBar, ToolStepCard } from "../ToolStepCard";
import { mergeToolBlock, stripAnsi } from "../../protocol/tool-view";
import type { ToolExecution } from "../../protocol/types";
import type { StepEntry, StepSegment } from "../../lib/build-steps";
import { summarizeSteps } from "../../lib/step-summary";
import {
	INITIAL_TOOL_ACCORDION,
	reduceToolAccordion,
	resolveOpenToolKey,
	toolHasResult,
	type ToolAccordionItem,
	type ToolAccordionState,
} from "../../lib/tool-accordion";

const BOTTOM_RESUME_OVERSCROLL_PX = 160;

function ThinkingStepCard({ text, streaming, stepKey }: { text: string; streaming: boolean; stepKey: string }) {
	return (
		<section
			data-slot="thinking-step" data-find-step={stepKey}
			className="clearlooks-subframe overflow-clip"
		>
			<div
				data-slot="thinking-step-footer"
				className="tool-card-footer flex items-start gap-2 px-3.5 py-2.5"
			>
				<SparklesIcon
					aria-hidden
					className={`text-brand mt-[2px] size-4 shrink-0 ${streaming ? "animate-pulse" : "opacity-85"}`}
				/>
				<div className="text-muted-foreground min-w-0 font-serif text-[13px] leading-relaxed italic">
					{text ? (
						<IncremarkMessage streaming={streaming}>{text}</IncremarkMessage>
					) : (
						<span className="herd-shimmer">正在思考…</span>
					)}
				</div>
			</div>
		</section>
	);
}

function ThinkingHistory({ collapsed, ...props }: Parameters<typeof ThinkingStepCard>[0] & { collapsed: boolean }) {
	if (!collapsed) return <ThinkingStepCard {...props} />;
	return (
		<details>
			<summary className="text-muted-foreground cursor-pointer px-3.5 py-2 text-xs">思考过程</summary>
			<ThinkingStepCard {...props} />
		</details>
	);
}

export function ProcessingSteps({
	readingDefaults,
	findStep,
	segments,
	totalSteps,
	hasStreamingStep,
	runningTools,
	turnStreaming = false,
	tools,
	open,
	onOpenChange,
	openClassName = "flex-1",
	onInspectSubagent,
}: {
	readingDefaults?: boolean;
	findStep?: string;
	segments: readonly StepSegment[];
	totalSteps: number;
	hasStreamingStep: boolean;
	runningTools: number;
	turnStreaming?: boolean;
	tools: Record<string, ToolExecution>;
	/** Controlled open state; when omitted the component self-manages from `running`. */
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
	openClassName?: string;
	onInspectSubagent?: (scopeId: string) => void;
}) {
	const prefs = usePreferences();
	const running = turnStreaming || hasStreamingStep || runningTools > 0;
	const [internalOpen, setInternalOpen] = useState(running);
	const isControlled = open !== undefined;
	const currentOpen = isControlled ? open : internalOpen;
	const [everOpened, setEverOpened] = useState(currentOpen);
	const shouldRenderSteps = currentOpen || everOpened;
	const [accordion, setAccordion] = useState<ToolAccordionState>(INITIAL_TOOL_ACCORDION);
	const toolItemsRef = useRef<ToolAccordionItem[]>([]);
	const lastScrollTopRef = useRef(0);
	const bottomOverscrollRef = useRef(0);
	const userOpen = useRef<boolean | null>(null);
	const wasRunning = useRef(running);

	useEffect(() => {
		if (isControlled) return;
		if (wasRunning.current === running) return;
		wasRunning.current = running;
		if (userOpen.current !== null) {
			setInternalOpen(userOpen.current);
			return;
		}
		setInternalOpen(running);
	}, [running, isControlled]);

	useEffect(() => {
		if (currentOpen) setEverOpened(true);
	}, [currentOpen]);

	const setOpen = useCallback(
		(next: boolean) => {
			if (!isControlled) {
				userOpen.current = next;
				setInternalOpen(next);
			}
			onOpenChange?.(next);
		},
		[isControlled, onOpenChange],
	);

	const windowed = useWindowedScroll({
		total: totalSteps,
		running,
		open: currentOpen,
		page: 30,
		runningTail: 12,
		showAll: Boolean(findStep),
		autoFollow: prefs.follow && !findStep && accordion.mode === "follow",
		resumeOverscrollPx: BOTTOM_RESUME_OVERSCROLL_PX,
	});

	const summary = useMemo(() => summarizeSteps(segments), [segments]);
	const stepsTone = "yellow";

	const collapseTools = readingDefaults && !prefs.tools;
	const handleToolToggle = useCallback((clickedKey: string, nextOpen: boolean) => {
		if (collapseTools) {
			setAccordion({ mode: "review", pinnedKey: nextOpen ? clickedKey : null });
			return;
		}
		setAccordion((previous) =>
			reduceToolAccordion(previous, {
				type: "toggle",
				key: clickedKey,
				nextOpen,
				items: toolItemsRef.current,
			}),
		);
	}, [collapseTools]);

	useLayoutEffect(() => {
		if (findStep) setAccordion({ mode: "review", pinnedKey: findStep });
	}, [findStep]);
	if (!totalSteps) return null;
	const window = windowed.range;
	const visibleSteps = !shouldRenderSteps
		? []
		: (() => {
				const out: StepEntry[] = [];
				const end = window.start + window.count;
				let index = 0;
				for (const segment of segments) {
					const next = index + segment.steps.length;
					if (next > window.start && index < end) {
						const from = Math.max(0, window.start - index);
						const to = Math.min(segment.steps.length, end - index);
						for (let i = from; i < to; i += 1) {
							const step = segment.steps[i];
							out.push(
								step.kind === "tool"
									? { ...step, tool: mergeToolBlock(step.tool, tools[step.tool.id]) }
									: step,
							);
						}
					}
					index = next;
					if (index >= end) break;
				}
				return out;
			})();

	// Enforce single-open tool accordion across all visible tool calls.
	const toolAccordionItems: ToolAccordionItem[] = [];
	for (const step of visibleSteps) {
		if (step.kind === "tool") {
			toolAccordionItems.push({ key: step.key, hasResult: toolHasResult(step.tool) });
		}
	}
	toolItemsRef.current = toolAccordionItems;
	const openToolKey = collapseTools && accordion.mode === "follow" ? null : resolveOpenToolKey(toolAccordionItems, accordion);

	return (
		<Collapsible
			open={currentOpen}
			onOpenChange={setOpen}
			data-steps-tone={stepsTone}
			data-tool-mode={accordion.mode}
			data-slot="processing-steps"
			className={
				currentOpen
					? `clearlooks-frame flex min-h-0 w-full flex-col overflow-hidden ${openClassName}`
					: "clearlooks-frame w-full shrink-0 overflow-hidden"
			}
		>
			<div
				data-tone={stepsTone}
				className={`clearlooks-bar bot-surface flex w-full shrink-0 items-center gap-1.5 pr-2 ${
					currentOpen ? "border-b" : ""
				}`}
			>
				<CollapsibleTrigger asChild>
					<button
						type="button"
						className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-2 text-left text-sm"
					>
						{running ? (
							<Loader2Icon className="text-brand size-4 shrink-0 animate-spin" />
						) : (
							<CheckCircle2Icon className="size-4 shrink-0 opacity-85" />
						)}
						<span className="inline-flex min-w-0 flex-1 items-center gap-2">
							{running ? (
								<span className="herd-shimmer truncate font-medium">
									正在执行 {totalSteps} 步{summary.detail ? ` · ${summary.detail}` : ""}
								</span>
							) : (
								<span className="truncate font-medium">
									已执行 {totalSteps} 步{summary.detail ? ` · ${summary.detail}` : ""}
								</span>
							)}
						</span>
						<ChevronDownIcon
							className={`ml-auto size-4 shrink-0 transition-transform ${currentOpen ? "rotate-180" : "rotate-0"}`}
						/>
					</button>
				</CollapsibleTrigger>
			</div>
			{shouldRenderSteps && (
				<CollapsibleContent
					className={
						currentOpen
							? "clearlooks-well flex min-h-0 flex-1 flex-col overflow-hidden"
							: "hidden"
					}
				>
					<div
						ref={windowed.scrollRef}
						data-slot="processing-steps-scroll"
						className={
							currentOpen
								? "min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-[var(--steps-scroll-pad)] [--steps-scroll-pad:0.625rem]"
								: "hidden"
						}
						onWheelCapture={(event) => {
							if (Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
								event.stopPropagation();
							}
							windowed.onWheel(event);
							// Require a small downward overscroll buffer past the bottom before resuming auto-follow.
							if (accordion.mode !== "review" || event.deltaY < 0) {
								bottomOverscrollRef.current = 0;
							} else if (event.deltaY > 0) {
								const el = windowed.scrollRef.current;
								if (!el || el.scrollHeight - el.scrollTop - el.clientHeight > 12) {
									bottomOverscrollRef.current = 0;
								} else {
									const deltaPx =
										event.deltaMode === 1
											? event.deltaY * 16
											: event.deltaMode === 2
												? event.deltaY * el.clientHeight
												: event.deltaY;
									bottomOverscrollRef.current += deltaPx;
									if (bottomOverscrollRef.current >= BOTTOM_RESUME_OVERSCROLL_PX) {
										bottomOverscrollRef.current = 0;
										setAccordion((prev) => reduceToolAccordion(prev, { type: "reach_bottom" }));
									}
								}
							}
						}}
						onTouchMoveCapture={(event) => {
							event.stopPropagation();
							windowed.onTouchMove();
						}}
						onKeyDownCapture={(event) => {
							event.stopPropagation();
							windowed.onKeyDown(event);
							if (event.key === "End" && accordion.mode === "review") {
								bottomOverscrollRef.current = 0;
								setAccordion((prev) => reduceToolAccordion(prev, { type: "reach_bottom" }));
							}
						}}
						onScroll={() => {
							windowed.onScroll();
							const el = windowed.scrollRef.current;
							if (!el) return;
							lastScrollTopRef.current = el.scrollTop;
							if (el.scrollHeight - el.scrollTop - el.clientHeight > 12) {
								bottomOverscrollRef.current = 0;
							}
						}}
					>
						{currentOpen && window.start > 0 && (
							<button
								type="button"
								className="text-muted-foreground hover:text-foreground w-full py-1 text-xs"
								onClick={windowed.expandEarlier}
							>
								加载更早的 {Math.min(30, window.start)} 个步骤
							</button>
						)}
						<div ref={windowed.contentRef} className="space-y-2">
							{visibleSteps.map((step) =>
								step.kind === "tool" ? (
									<ToolStepCard
										key={step.key}
										stepKey={step.key}
										tool={step.tool}
										open={step.key === openToolKey}
										onToggle={handleToolToggle}
										onInspectSubagent={onInspectSubagent}
									/>
								) : step.kind === "thinking" ? (
									<ThinkingHistory
										key={step.key} stepKey={step.key}
										collapsed={Boolean(readingDefaults && !prefs.thinking && findStep !== step.key)}
										text={step.text}
										streaming={running && step.streaming}
									/>
								) : step.format === "pre" ? (
									<pre
										key={step.key} data-find-step={step.key}
										className="tool-terminal clearlooks-well p-3 font-mono text-xs whitespace-pre-wrap"
									>
										{stripAnsi(step.text)}
									</pre>
								) : (
									<div key={step.key} data-find-step={step.key} className="clearlooks-subframe font-serif px-3.5 py-2.5 text-sm">
										<IncremarkMessage streaming={running && step.streaming}>
											{step.text}
										</IncremarkMessage>
									</div>
								),
							)}
						</div>
					</div>
				</CollapsibleContent>
			)}
		</Collapsible>
	);
}
