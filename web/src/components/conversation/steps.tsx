import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BrainIcon, ChevronDownIcon } from "lucide-react";
import {
	ChainOfThought,
	ChainOfThoughtContent,
	ChainOfThoughtHeader,
} from "@herd/deer-flow-ui/ai-elements/chain-of-thought";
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
			className="bg-muted/35 rounded-xl border border-dashed px-3 py-2"
		>
			<CollapsibleTrigger asChild>
				<button
					type="button"
					className="text-muted-foreground hover:text-foreground flex w-full items-center gap-2 text-left text-xs transition-colors"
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
	bodyFinished,
	turnStreaming = false,
	tools,
	onInspectArtifact,
	onInspectSubagent,
}: {
	segments: readonly StepSegment[];
	totalSteps: number;
	hasStreamingStep: boolean;
	runningTools: number;
	bodyFinished: boolean;
	turnStreaming?: boolean;
	tools: Record<string, ToolExecution>;
	onInspectArtifact?: (path: string) => void;
	onInspectSubagent?: (scopeId: string) => void;
}) {
	const running = turnStreaming || hasStreamingStep || runningTools > 0 || !bodyFinished;
	const [open, setOpenState] = useState(running);
	const [everOpened, setEverOpened] = useState(open);
	const userOpen = useRef<boolean | null>(null);
	const wasRunning = useRef(running);

	useEffect(() => {
		if (wasRunning.current === running) return;
		wasRunning.current = running;
		if (userOpen.current !== null) {
			setOpenState(userOpen.current);
			return;
		}
		setOpenState(running);
	}, [running]);

	useEffect(() => {
		if (open) setEverOpened(true);
	}, [open]);

	const setOpen = useCallback((next: boolean) => {
		userOpen.current = next;
		setOpenState(next);
	}, []);

	const windowed = useWindowedScroll({
		total: totalSteps,
		running,
		open,
		page: 30,
		runningTail: 12,
		autoFollow: true,
	});

	const summary = useMemo(() => summarizeSteps(segments), [segments]);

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
		<ChainOfThought open={open} onOpenChange={setOpen} className="w-full">
			<ChainOfThoughtHeader>
				<span className="inline-flex items-center gap-2">
					{running ? (
						<>
							<span className="herd-shimmer">
								正在执行 {summary.label || `${totalSteps} 个步骤`}…
							</span>
							<StreamingIndicator size="sm" />
						</>
					) : (
						<span>已执行 {summary.label || `${totalSteps} 个步骤`}</span>
					)}
				</span>
			</ChainOfThoughtHeader>
			{everOpened && (
				<ChainOfThoughtContent>
					<div
						ref={windowed.scrollRef}
						className={
							open
								? "max-h-[60vh] space-y-2 overflow-y-auto overscroll-contain pt-2"
								: "hidden"
						}
						onWheelCapture={(event) => {
							event.stopPropagation();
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
						{open && window.start > 0 && (
							<button
								type="button"
								className="text-muted-foreground hover:text-foreground w-full py-1 text-xs"
								onClick={windowed.expandEarlier}
							>
								加载更早的 {Math.min(30, window.start)} 个步骤
							</button>
						)}
						<div
							ref={windowed.contentRef}
							className="border-border/70 space-y-2.5 border-l-2 pl-3.5"
						>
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
										streaming={step.streaming}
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
										<IncremarkMessage streaming={step.streaming}>
											{step.text}
										</IncremarkMessage>
									</div>
								),
							)}
						</div>
					</div>
				</ChainOfThoughtContent>
			)}
		</ChainOfThought>
	);
}
