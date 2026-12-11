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

function ThinkingStepCard({ text, streaming }: { text: string; streaming: boolean }) {
	const [open, setOpen] = useState(streaming);
	const userTouched = useRef(false);
	useEffect(() => {
		if (!userTouched.current) setOpen(streaming);
	}, [streaming]);
	const preview = text.replace(/\s+/g, " ").trim().slice(0, 96);

	return (
		<Collapsible
			open={open}
			onOpenChange={(next) => {
				userTouched.current = true;
				setOpen(next);
			}}
			className="border-t border-border/70 first:border-t-0"
		>
			<CollapsibleTrigger asChild>
				<button
					type="button"
					className="text-muted-foreground hover:text-foreground clearlooks-header flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors"
				>
					<BrainIcon className="text-brand size-3.5 shrink-0" />
					<span className={streaming ? "herd-shimmer font-medium" : "font-medium"}>
						{streaming ? "正在思考…" : "思考过程"}
					</span>
					{!open && preview && (
						<span className="text-muted-foreground/75 min-w-0 flex-1 truncate text-[11px]">
							{preview}
						</span>
					)}
					<ChevronDownIcon
						className={`ml-auto size-3.5 shrink-0 transition-transform ${open ? "rotate-180" : ""}`}
					/>
				</button>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<div className="text-muted-foreground mt-2 border-l-2 border-brand/30 pl-3 text-[13px]">
					<IncremarkMessage streaming={streaming}>{text}</IncremarkMessage>
				</div>
			</CollapsibleContent>
		</Collapsible>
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
	const userOpen = useRef<boolean | null>(null);
	const wasRunning = useRef(running);
	const wasControlledOpen = useRef(open);

	useEffect(() => {
		if (open !== undefined && wasControlledOpen.current !== open) {
			wasControlledOpen.current = open;
			if (open === true) {
				userOpen.current = null;
				setInternalOpen(true);
			}
			return;
		}
		if (wasRunning.current === running) return;
		wasRunning.current = running;
		if (isControlled) return;
		if (userOpen.current !== null) {
			setInternalOpen(userOpen.current);
			return;
		}
		setInternalOpen(running);
	}, [running, isControlled, open]);

	useEffect(() => {
		if (currentOpen) setEverOpened(true);
		onOpenChange?.(currentOpen);
	}, [currentOpen, onOpenChange]);

	const setOpen = useCallback((next: boolean) => {
		userOpen.current = next;
		setInternalOpen(next);
		onOpenChange?.(next);
	}, [onOpenChange]);

	const windowed = useWindowedScroll({
		total: totalSteps,
		running,
		open: currentOpen,
		page: 30,
		runningTail: 12,
		autoFollow: true,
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

	if (!totalSteps) return null;
	const window = windowed.range;
	const visibleSteps = !everOpened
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

	return (
		<Collapsible
			open={currentOpen}
			onOpenChange={setOpen}
			data-steps-tone={stepsTone}
			data-slot="processing-steps"
			className={
				currentOpen
					? `flex min-h-0 w-full flex-col overflow-hidden ${openClassName}`
					: "w-full shrink-0 overflow-hidden"
			}
		>
			<CollapsibleTrigger asChild>
				<button
					type="button"
					data-tone={stepsTone}
					className="clearlooks-header bot-surface mx-3 mt-2 flex w-auto shrink-0 items-center gap-2 px-3 py-2 text-left text-sm"
				>
					<BrainIcon className="size-4 shrink-0 opacity-85" />
					<span className="inline-flex min-w-0 flex-1 items-center gap-2">
						{running ? (
							<>
								<span className="herd-shimmer truncate font-medium">
									正在执行 {summary.label || `${totalSteps} 个步骤`}…
								</span>
								<StreamingIndicator size="sm" />
							</>
						) : (
							<span className="truncate font-medium">
								已执行 {summary.label || `${totalSteps} 个步骤`}
							</span>
						)}
					</span>
					<ChevronDownIcon
						className={`ml-auto size-4 shrink-0 transition-transform ${currentOpen ? "rotate-180" : "rotate-0"}`}
					/>
				</button>
			</CollapsibleTrigger>
			{everOpened && (
				<CollapsibleContent className="flex min-h-0 flex-1 flex-col overflow-hidden">
					<div
						ref={windowed.scrollRef}
						data-slot="processing-steps-scroll"
						className={
							currentOpen
								? "min-h-0 flex-1 space-y-0 overflow-y-auto overscroll-contain px-3 pb-3 pt-1"
								: "hidden"
						}
						onWheelCapture={(event) => {
							if (Math.abs(event.deltaY) >= Math.abs(event.deltaX)) {
								event.stopPropagation();
							}
							windowed.onWheel(event);
						}}
						onTouchMoveCapture={(event) => {
							event.stopPropagation();
							windowed.onTouchMove();
						}}
						onKeyDownCapture={(event) => {
							event.stopPropagation();
							windowed.onKeyDown(event);
						}}
						onScroll={windowed.onScroll}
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
						<div ref={windowed.contentRef} className="space-y-0">
							{visibleSteps.map((step) =>
								step.kind === "tool" ? (
									<ToolStepCard
										key={step.key}
										tool={step.tool}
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
										className="bg-muted/40 max-h-72 overflow-auto rounded-md border p-3 font-mono text-xs whitespace-pre-wrap"
									>
										{stripAnsi(step.text)}
									</pre>
								) : (
									<div key={step.key} className="text-sm">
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
