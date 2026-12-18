import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrainIcon, ChevronDownIcon } from "lucide-react";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@herd/deer-flow-ui/ui/collapsible";
import { StreamingIndicator } from "@herd/deer-flow-ui/workspace/streaming-indicator";
import { IncremarkMessage } from "../IncremarkMessage";
import { useWindowedScroll } from "../../hooks/use-windowed-scroll";
import { ToolStepCard } from "../ToolStepCard";
import { mergeToolBlock, stripAnsi } from "../../protocol/tool-view";
import type { ToolExecution } from "../../protocol/types";
import type { StepEntry, StepSegment } from "../../lib/build-steps";
import { summarizeSteps } from "../../lib/step-summary";
import { resolveStepsTone } from "../../lib/botanical-tone";
import {
	INITIAL_TOOL_ACCORDION,
	reduceToolAccordion,
	resolveOpenToolKey,
	toolHasResult,
	type ToolAccordionItem,
	type ToolAccordionState,
} from "../../lib/tool-accordion";

function ThinkingStepCard({ text, streaming }: { text: string; streaming: boolean }) {
	return (
		<section
			data-slot="thinking-step"
			className="clearlooks-subframe font-serif overflow-hidden"
		>
			<div className="clearlooks-bar text-muted-foreground border-border/80 flex w-full items-center gap-2 border-b px-3 py-1.5 text-xs">
				<BrainIcon className="text-brand size-3.5 shrink-0" />
				<span className={streaming ? "herd-shimmer font-medium" : "font-medium"}>
					{streaming ? "正在思考…" : "思考过程"}
				</span>
			</div>
			<div className="clearlooks-well text-muted-foreground px-3.5 py-2.5 text-[13px] leading-relaxed italic">
				<IncremarkMessage streaming={streaming}>{text}</IncremarkMessage>
			</div>
		</section>
	);
}

export function ProcessingSteps({
	segments,
	totalSteps,
	hasStreamingStep,
	runningTools,
	turnStreaming = false,
	tools,
	open,
	onOpenChange,
	openClassName = "flex-1",
	onInspectArtifact,
	onInspectSubagent,
}: {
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
	onInspectArtifact?: (path: string) => void;
	onInspectSubagent?: (scopeId: string) => void;
}) {
	const running = turnStreaming || hasStreamingStep || runningTools > 0;
	const [internalOpen, setInternalOpen] = useState(running);
	const isControlled = open !== undefined;
	const currentOpen = isControlled ? open : internalOpen;
	const [everOpened, setEverOpened] = useState(currentOpen);
	const shouldRenderSteps = currentOpen || everOpened;
	const [accordion, setAccordion] = useState<ToolAccordionState>(INITIAL_TOOL_ACCORDION);
	const toolItemsRef = useRef<ToolAccordionItem[]>([]);
	const lastScrollTopRef = useRef(0);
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
		autoFollow: accordion.mode === "follow",
	});

	const summary = useMemo(() => summarizeSteps(segments), [segments]);
	const stepsTone = useMemo(() => {
		let hasError = false;
		let hasWaiting = false;
		for (const segment of segments) {
			for (const step of segment.steps) {
				if (step.kind !== "tool") continue;
				const merged = mergeToolBlock(step.tool, tools[step.tool.id]);
				if (merged.isError || merged.status === "failed" || merged.status === "error") {
					hasError = true;
				} else if (merged.name === "ask" && merged.status === "running") {
					hasWaiting = true;
				}
			}
		}
		return resolveStepsTone({ running, hasError, hasWaiting });
	}, [segments, tools, running]);

	const handleToolToggle = useCallback((clickedKey: string, nextOpen: boolean) => {
		setAccordion((previous) =>
			reduceToolAccordion(previous, {
				type: "toggle",
				key: clickedKey,
				nextOpen,
				items: toolItemsRef.current,
			}),
		);
	}, []);

	const resumeFollow = useCallback(() => {
		setAccordion((previous) => reduceToolAccordion(previous, { type: "resume_follow" }));
		windowed.scrollToEnd();
	}, [windowed]);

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
	const openToolKey = resolveOpenToolKey(toolAccordionItems, accordion);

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
						<BrainIcon className="size-4 shrink-0 opacity-85" />
						<span className="inline-flex min-w-0 flex-1 items-center gap-2">
							{running ? (
								<>
									<span className="herd-shimmer truncate font-medium">
										正在执行 {totalSteps} 步{summary.detail ? ` · ${summary.detail}` : ""}
									</span>
									<StreamingIndicator size="sm" />
								</>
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
				{currentOpen && accordion.mode === "review" && toolAccordionItems.length > 0 && (
					<button
						type="button"
						onClick={resumeFollow}
						className="clearlooks-btn h-6 shrink-0 px-2 text-[11px] font-medium"
						title="回到自动跟踪最新工具"
					>
						恢复跟踪
					</button>
				)}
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
								? "min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-2.5"
								: "hidden"
						}
						onWheelCapture={(event) => {
							if (Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
								event.stopPropagation();
							}
							windowed.onWheel(event);
							// Pushing down at the bottom while in review mode signals intent to resume auto-follow.
							if (event.deltaY > 0 && accordion.mode === "review") {
								const el = windowed.scrollRef.current;
								if (el && el.scrollHeight - el.scrollTop - el.clientHeight <= 12) {
									setAccordion((prev) => reduceToolAccordion(prev, { type: "reach_bottom" }));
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
								setAccordion((prev) => reduceToolAccordion(prev, { type: "reach_bottom" }));
							}
						}}
						onScroll={() => {
							windowed.onScroll();
							const el = windowed.scrollRef.current;
							if (!el) return;
							const movedDown = el.scrollTop > lastScrollTopRef.current + 1;
							lastScrollTopRef.current = el.scrollTop;
							if (
								movedDown &&
								accordion.mode === "review" &&
								el.scrollHeight - el.scrollTop - el.clientHeight <= 12
							) {
								setAccordion((prev) => reduceToolAccordion(prev, { type: "reach_bottom" }));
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
										onInspectArtifact={onInspectArtifact}
										onInspectSubagent={onInspectSubagent}
									/>
								) : step.kind === "thinking" ? (
									<ThinkingStepCard
										key={step.key}
										text={step.text}
										streaming={running && step.streaming}
									/>
								) : step.format === "pre" ? (
									<pre
										key={step.key}
										className="tool-terminal clearlooks-well max-h-72 overflow-auto p-3 font-mono text-xs whitespace-pre-wrap"
									>
										{stripAnsi(step.text)}
									</pre>
								) : (
									<div key={step.key} className="clearlooks-subframe font-serif px-3.5 py-2.5 text-sm">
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
