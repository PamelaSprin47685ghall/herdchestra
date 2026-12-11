import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TouchEvent, WheelEvent } from "react";
import { ChevronDownIcon, ChevronUpIcon, FileDiffIcon, FileIcon, SparklesIcon } from "lucide-react";
import { ConversationEmptyState } from "@herd/deer-flow-ui/ai-elements/conversation";
import { Message, MessageContent } from "@herd/deer-flow-ui/ai-elements/message";
import { CopyButton } from "@herd/deer-flow-ui/workspace/copy-button";
import { StreamingIndicator } from "@herd/deer-flow-ui/workspace/streaming-indicator";
import { IncremarkMessage } from "./IncremarkMessage";
import type { UiMessage, WebState } from "../protocol/types";
import { renderIndexes } from "../protocol/store";
import {
	buildTurnGroupsResumable,
	canReuseGroups,
	countRunningTools,
	isStepGroupActive,
	resolveHistoryCursor,
	type TurnGroup,
	type TurnGroupCache,
} from "../lib/build-steps";
import {
	buildTurnPages,
	computePageLayout,
	computeThreePaneFocus,
	resolveActivePageIndex,
	selectPageTarget,
	type ExtraTurnGroup,
} from "../lib/turn-pages";
import { ProcessingSteps } from "./conversation/steps";
import { TurnPager } from "./conversation/TurnPager";
import {
	BoundarySummary,
	NeutralMessage,
	OrphanToolResult,
	TerminalRun,
	UserBlocks,
} from "./conversation/content-blocks";

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	return (
		tag === "INPUT" ||
		tag === "TEXTAREA" ||
		tag === "SELECT" ||
		target.isContentEditable
	);
}

function insideHorizontalScroller(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	let node: HTMLElement | null = target;
	while (node) {
		if (node.dataset.slot === "turn-page-stage") return false;
		if (node.scrollWidth > node.clientWidth + 2) {
			const style = window.getComputedStyle(node);
			if (style.overflowX === "auto" || style.overflowX === "scroll") return true;
		}
		node = node.parentElement;
	}
	return false;
}

function ConversationViewInner({
	messages,
	toolExecutions,
	streaming,
	streamRev = 0,
	streamDirtyFrom = 0,
	submitSeq = 0,
	cwd,
	onLoadHistory,
	onInspectArtifact,
	onInspectSubagent,
	onOpenWorkbench,
	hasMoreHistory = false,
	historyOldestId = null,
}: {
	messages: WebState["messages"];
	toolExecutions: WebState["toolExecutions"];
	streaming: boolean;
	streamRev?: number;
	streamDirtyFrom?: number;
	submitSeq?: number;
	cwd?: string | null;
	onLoadHistory?: (before: string) => Promise<boolean>;
	onInspectArtifact?: (path: string) => void;
	onInspectSubagent?: (scopeId: string) => void;
	onOpenWorkbench?: () => void;
	hasMoreHistory?: boolean;
	historyOldestId?: string | null;
}) {
	const [pinnedPageId, setPinnedPageId] = useState<string | null>(null);
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const [stepsOpenByPage, setStepsOpenByPage] = useState<Record<string, boolean>>({});
	/** Explicit 3-pane focus choice (true = expand steps); absent = derive from run state. */
	const [stepsFocusByPage, setStepsFocusByPage] = useState<Record<string, boolean>>({});
	const [bodyOpenByPage, setBodyOpenByPage] = useState<Record<string, boolean>>({});
	const wheelCooldownRef = useRef(0);
	const touchStartRef = useRef<{ x: number; y: number } | null>(null);

	useEffect(() => {
		if (submitSeq > 0) setPinnedPageId(null);
	}, [submitSeq]);

	const { attachedToolIds } = renderIndexes(messages);
	const groupCache = useRef<{
		messages: WebState["messages"];
		streamRev: number;
		cache: TurnGroupCache;
	} | null>(null);

	const groups = useMemo(() => {
		const previous = groupCache.current;
		const reusable = canReuseGroups(previous, messages);
		const settled = reusable && previous ? previous.cache : null;
		const next = buildTurnGroupsResumable(messages, settled);
		groupCache.current = { messages, streamRev, cache: next.cache };
		return next.groups;
	}, [messages, streamRev, streamDirtyFrom]);

	const groupsRef = useRef(groups);
	if (groups.length > 0) groupsRef.current = groups;
	const displayGroups = groups.length > 0 ? groups : groupsRef.current;
	const pages = useMemo(() => buildTurnPages(displayGroups), [displayGroups]);
	const lastGroupId = displayGroups[displayGroups.length - 1]?.id;
	const activeIndex = resolveActivePageIndex(pages, pinnedPageId);
	const activePage = activeIndex >= 0 ? pages[activeIndex] : null;
	const isEmpty = messages.length === 0;

	const runningPageIds = useMemo(() => {
		const active = new Set<string>();
		if (!streaming) return active;
		const lastPageId = pages[pages.length - 1]?.id;
		for (const page of pages) {
			const proc = page.processing;
			if (!proc) {
				if (page.id === lastPageId) active.add(page.id);
				continue;
			}
			const liveTools = countRunningTools(proc.segments, toolExecutions);
			const liveStreamingStep = proc.hasStreamingStep;
			const turnActive = isStepGroupActive({
				isLastGroup: proc.id === lastGroupId,
				sessionStreaming: streaming,
				hasBody: Boolean(proc.body.trim()),
				runningStepsOrTools: liveStreamingStep || liveTools > 0,
			});
			if (turnActive || (proc.streaming && proc.totalSteps === 0 && proc.body === "")) {
				active.add(page.id);
			}
		}
		return active;
	}, [pages, streaming, toolExecutions, lastGroupId]);

	const selectIndex = useCallback(
		(targetIndex: number) => {
			setPinnedPageId(selectPageTarget(pages, targetIndex));
		},
		[pages],
	);

	const handleLoadEarlier = useCallback(async () => {
		if (!onLoadHistory || loadingEarlier) return;
		const before = resolveHistoryCursor(historyOldestId, messages);
		if (!before) return;
		const currentId = activePage?.id ?? null;
		setLoadingEarlier(true);
		try {
			const loaded = await onLoadHistory(before);
			if (loaded && currentId && pinnedPageId === null) {
				setPinnedPageId(currentId);
			}
		} finally {
			setLoadingEarlier(false);
		}
	}, [onLoadHistory, loadingEarlier, historyOldestId, messages, activePage?.id, pinnedPageId]);

	useEffect(() => {
		if (pages.length <= 1) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (isEditableTarget(event.target)) return;
			if (event.metaKey || event.ctrlKey) return;
			if (event.key === "ArrowLeft" && activeIndex > 0) {
				event.preventDefault();
				selectIndex(activeIndex - 1);
			} else if (event.key === "ArrowRight" && activeIndex < pages.length - 1) {
				event.preventDefault();
				selectIndex(activeIndex + 1);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [pages.length, activeIndex, selectIndex]);

	const handleStageWheel = useCallback(
		(event: WheelEvent<HTMLDivElement>) => {
			if (pages.length <= 1) return;
			const absX = Math.abs(event.deltaX);
			const absY = Math.abs(event.deltaY);
			const horizontal = absX > 28 && absX > absY * 1.3;
			const shiftWheel = event.shiftKey && absY > 28;
			if (!horizontal && !shiftWheel) return;
			if (insideHorizontalScroller(event.target)) return;
			const now = Date.now();
			if (now - wheelCooldownRef.current < 260) return;
			const delta = horizontal ? event.deltaX : event.deltaY;
			if (delta > 0 && activeIndex < pages.length - 1) {
				wheelCooldownRef.current = now;
				event.preventDefault();
				selectIndex(activeIndex + 1);
			} else if (delta < 0 && activeIndex > 0) {
				wheelCooldownRef.current = now;
				event.preventDefault();
				selectIndex(activeIndex - 1);
			}
		},
		[pages.length, activeIndex, selectIndex],
	);

	const handleTouchStart = useCallback((event: TouchEvent<HTMLDivElement>) => {
		const touch = event.touches[0];
		if (!touch) return;
		touchStartRef.current = { x: touch.clientX, y: touch.clientY };
	}, []);

	const handleTouchEnd = useCallback(
		(event: TouchEvent<HTMLDivElement>) => {
			const start = touchStartRef.current;
			touchStartRef.current = null;
			const touch = event.changedTouches[0];
			if (!start || !touch || pages.length <= 1) return;
			const dx = touch.clientX - start.x;
			const dy = touch.clientY - start.y;
			if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
			if (dx < 0 && activeIndex < pages.length - 1) {
				selectIndex(activeIndex + 1);
			} else if (dx > 0 && activeIndex > 0) {
				selectIndex(activeIndex - 1);
			}
		},
		[pages.length, activeIndex, selectIndex],
	);

	const renderOther = useCallback(
		(message: UiMessage) => {
			if (message.role === "toolResult") {
				return (
					<OrphanToolResult
						message={message}
						tools={toolExecutions}
						attachedToolIds={attachedToolIds}
					/>
				);
			}
			if (message.role === "fileMention") {
				const path = message.path?.trim();
				if (!path) return null;
				const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
				return (
					<div className="text-muted-foreground flex items-center gap-1.5 text-xs" title={path}>
						<FileIcon className="size-3.5 shrink-0" />
						<span className="bg-muted max-w-[28rem] truncate rounded px-1.5 py-0.5 font-mono">
							{name}
						</span>
						<span className="shrink-0">文件引用</span>
					</div>
				);
			}
			return <NeutralMessage message={message} />;
		},
		[toolExecutions, attachedToolIds],
	);

	const renderExtra = useCallback(
		(group: ExtraTurnGroup) => {
			if (group.kind === "terminal") return <TerminalRun key={group.id} message={group.message} />;
			if (group.kind === "boundary") return <BoundarySummary key={group.id} message={group.message} />;
			return <div key={group.id}>{renderOther(group.message)}</div>;
		},
		[renderOther],
	);

	const handleStepsOpenChange = useCallback(
		(open: boolean) => {
			if (!activePage) return;
			setStepsOpenByPage((previous) =>
				previous[activePage.id] === open ? previous : { ...previous, [activePage.id]: open },
			);
		},
		[activePage],
	);

	/**
	 * Manual 3-pane toggle: clicking either pane header hands the expanded
	 * slot to that pane and collapses the sibling (用户提问 + 一栏展开 + 一栏合拢).
	 */
	const handleStepsToggle = useCallback(
		(nextOpen: boolean) => {
			if (!activePage) return;
			setStepsFocusByPage((previous) =>
				previous[activePage.id] === nextOpen
					? previous
					: { ...previous, [activePage.id]: nextOpen },
			);
			setStepsOpenByPage((previous) =>
				previous[activePage.id] === nextOpen
					? previous
					: { ...previous, [activePage.id]: nextOpen },
			);
			if (nextOpen) {
				setBodyOpenByPage((previous) =>
					previous[activePage.id] === false
						? previous
						: { ...previous, [activePage.id]: false },
				);
			} else {
				// Collapsing steps hands the expanded slot back to the final output.
				setBodyOpenByPage((previous) =>
					previous[activePage.id] === true
						? previous
						: { ...previous, [activePage.id]: true },
				);
			}
		},
		[activePage],
	);

	const handleBodyOpenChange = useCallback(
		(open: boolean) => {
			if (!activePage) return;
			setBodyOpenByPage((previous) =>
				previous[activePage.id] === open ? previous : { ...previous, [activePage.id]: open },
			);
			if (open) {
				setStepsOpenByPage((previous) =>
					previous[activePage.id] === false
						? previous
						: { ...previous, [activePage.id]: false },
				);
				setStepsFocusByPage((previous) =>
					previous[activePage.id] === false
						? previous
						: { ...previous, [activePage.id]: false },
				);
			} else {
				// Collapsing the final output hands the expanded slot to steps.
				setStepsOpenByPage((previous) =>
					previous[activePage.id] === true
						? previous
						: { ...previous, [activePage.id]: true },
				);
				setStepsFocusByPage((previous) =>
					previous[activePage.id] === true
						? previous
						: { ...previous, [activePage.id]: true },
				);
			}
		},
		[activePage],
	);

	if (isEmpty) {
		return (
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden px-4">
				<ConversationEmptyState
					icon={
						<span
							aria-hidden
							className="bg-card flex size-14 items-center justify-center rounded-2xl border text-3xl shadow-xs"
						>
							🐘
						</span>
					}
					title={streaming ? "Herdchestra 正在准备回复" : "Herdchestra 工作台已就绪"}
					description={
						cwd ? `当前项目：${cwd}` : "Enter 发送，Shift+Enter 换行，支持粘贴截图。"
					}
				>
					<div className="mt-4 flex flex-wrap justify-center gap-2 text-xs">
						{onOpenWorkbench && (
							<button
								type="button"
								onClick={onOpenWorkbench}
								className="bg-card hover:bg-accent inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 transition-colors"
							>
								<FileDiffIcon className="text-brand size-3.5" />
								<span>查看改动</span>
							</button>
						)}
					</div>
				</ConversationEmptyState>
			</div>
		);
	}

	if (!activePage) {
		return (
			<div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center gap-2 px-4 text-sm">
				<SparklesIcon className="size-4 animate-pulse" />
				{streaming ? "正在生成…" : "正在准备会话…"}
			</div>
		);
	}

	const isLastPage = activeIndex === pages.length - 1;
	const proc = activePage.processing;
	const liveRunningTools =
		proc && streaming ? countRunningTools(proc.segments, toolExecutions) : 0;
	const liveHasStreamingStep = Boolean(proc && streaming && proc.hasStreamingStep);
	const turnStreaming = proc
		? isStepGroupActive({
				isLastGroup: proc.id === lastGroupId,
				sessionStreaming: streaming,
				hasBody: Boolean(proc.body.trim()),
				runningStepsOrTools: liveHasStreamingStep || liveRunningTools > 0,
			})
		: false;
	const hasSteps = Boolean(proc && proc.totalSteps > 0);
	const stepRunning = turnStreaming || liveHasStreamingStep || liveRunningTools > 0;
	const stepsOpen = stepsOpenByPage[activePage.id] ?? stepRunning;
	const hasBody = Boolean(proc?.body);
	const hasOutputPane = hasBody || activePage.extras.length > 0;
	const waiting =
		streaming &&
		isLastPage &&
		!hasSteps &&
		!hasBody &&
		(proc === null || proc.streaming);
	const isThreePane = hasSteps && hasOutputPane;
	const manualStepsFocus = stepsFocusByPage[activePage.id];
	const derivedStepsOpen = manualStepsFocus ?? stepsOpen;
	const bodyOpen = hasBody ? (bodyOpenByPage[activePage.id] ?? true) : true;
	// 默认 (无人手动点开已执行): 用户提问 + 正在工作(合拢) + 最终输出(展开)。
	const threePaneFocus = computeThreePaneFocus({
		hasSteps,
		hasBody: hasOutputPane,
		// Focus must not gate on bodyOpen: handleStepsToggle sets bodyOpen=false
		// in the same batch as stepsFocus=true; AND-ing them would flip back to body.
		stepsOpen: derivedStepsOpen,
	});
	const stepsExpanded = isThreePane ? threePaneFocus === "steps" : stepsOpen;
	const bodyExpanded = isThreePane ? threePaneFocus === "body" : bodyOpen;
	const layout = computePageLayout({
		hasSteps,
		stepsOpen: stepsExpanded,
		hasBody: hasOutputPane,
	});

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<TurnPager
				pages={pages}
				activeIndex={activeIndex}
				runningPageIds={runningPageIds}
				hasMoreHistory={hasMoreHistory}
				loadingEarlier={loadingEarlier}
				onSelectIndex={selectIndex}
				onLoadEarlier={onLoadHistory ? () => void handleLoadEarlier() : undefined}
			/>

			<div
				data-slot="turn-page-stage"
				data-page-id={activePage.id}
				data-page-number={activePage.number}
				data-page-steer={activePage.isSteer ? "true" : "false"}
				data-pane-count={layout.panes}
				data-layout-mode={layout.mode}
				onWheel={handleStageWheel}
				onTouchStart={handleTouchStart}
				onTouchEnd={handleTouchEnd}
				className="min-h-0 flex-1 overflow-hidden"
			>
				<div
					key={activePage.id}
					className="clearlooks-panel mx-auto flex h-full w-full max-w-[var(--chat-max-w)] flex-col overflow-hidden px-3 [margin-block:0.75rem]"
				>
					{activePage.user && (
						<section
							data-slot="turn-page-section-user"
							className={
								layout.mode === "1-pane"
									? "flex min-h-0 flex-1 flex-col overflow-hidden border-b border-border/70 py-3"
									: "shrink-0 border-b border-border/70 py-3"
							}
						>
							<div
								data-slot="turn-page-user"
								className={
									layout.mode === "1-pane"
										? "min-h-0 flex-1 overflow-y-auto overscroll-contain"
										: "max-h-[26%] overflow-y-auto overscroll-contain"
								}
							>
								<div className="flex items-start gap-2.5">
									<span className="text-muted-foreground mt-0.5 shrink-0 text-xs font-medium">你</span>
									<div className="min-w-0 flex-1 text-[15px] leading-relaxed">
										{activePage.isSteer && (
											<span className="bg-brand/12 text-brand mb-1 inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium">
												插话
											</span>
										)}
										<div className="break-words whitespace-pre-wrap">
											<UserBlocks message={activePage.user.message} />
										</div>
									</div>
								</div>
								{waiting && (
									<div className="text-muted-foreground mt-3 flex items-center gap-2.5 text-sm">
										<SparklesIcon className="text-brand size-4 animate-pulse" />
										<span className="herd-shimmer">正在思考与规划…</span>
										<StreamingIndicator size="sm" />
									</div>
								)}
							</div>
						</section>
					)}

					{!activePage.user && waiting && (
						<div className="text-muted-foreground flex shrink-0 items-center gap-2.5 text-sm">
							<SparklesIcon className="text-brand size-4 animate-pulse" />
							<span className="herd-shimmer">正在思考与规划…</span>
							<StreamingIndicator size="sm" />
						</div>
					)}

					{proc && hasSteps && (
						<ProcessingSteps
							key={activePage.id}
							segments={proc.segments}
							totalSteps={proc.totalSteps}
							hasStreamingStep={liveHasStreamingStep}
							runningTools={liveRunningTools}
							turnStreaming={turnStreaming}
							tools={toolExecutions}
							open={stepsExpanded}
							openClassName={layout.mode === "3-pane-expanded" ? "flex-[3]" : "flex-1"}
							onOpenChange={(nextOpen) => {
								if (isThreePane) handleStepsToggle(nextOpen);
								else handleStepsOpenChange(nextOpen);
							}}
							onInspectArtifact={onInspectArtifact}
							onInspectSubagent={onInspectSubagent}
						/>
					)}

					{hasOutputPane && isThreePane && hasBody && (
						<section
							data-slot="turn-page-section-body"
							className={
								bodyExpanded
									? "flex min-h-0 flex-[2] flex-col overflow-hidden border-t border-border/70"
									: "shrink-0 overflow-hidden border-t border-border/70"
							}
						>
							<div
								data-slot="turn-page-body"
								data-body-open={bodyExpanded ? "true" : "false"}
								className="contents"
							>
								<button
									type="button"
									aria-expanded={bodyExpanded}
									onClick={() => handleBodyOpenChange(!bodyExpanded)}
									className="clearlooks-header text-muted-foreground hover:text-foreground mx-3 mt-2 flex shrink-0 items-center gap-2 px-3 py-2 text-left text-sm transition-colors"
									data-body-open={bodyExpanded ? "true" : "false"}
								>
									<span className="truncate font-medium">最终输出</span>
									<span className="ml-auto shrink-0">
										{bodyExpanded ? (
											<ChevronUpIcon className="size-4 -rotate-180" />
										) : (
											<ChevronDownIcon className="size-4" />
										)}
									</span>
								</button>
								{bodyExpanded && proc && (
									<div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3">
										<div className="max-w-none">
											<IncremarkMessage streaming={streaming && !proc.bodyFinished}>
												{proc.body}
											</IncremarkMessage>
										</div>
										{(!streaming || proc.bodyFinished) && (
											<div className="flex items-center gap-1 opacity-0 transition-opacity hover:opacity-100 focus-within:opacity-100">
												<CopyButton clipboardData={proc.body} className="text-muted-foreground size-7" />
											</div>
										)}
										{activePage.extras.map(renderExtra)}
									</div>
								)}
							</div>
						</section>
					)}

					{hasOutputPane && !isThreePane && (
						<section
							data-slot="turn-page-section-body"
							className="min-h-0 flex-1 overflow-hidden"
						>
							<div
								data-slot="turn-page-body"
								className="h-full min-h-0 space-y-3 overflow-y-auto overscroll-contain px-3 py-3"
							>
								{proc && hasBody && (
									<div className="max-w-none">
										<IncremarkMessage streaming={streaming && !proc.bodyFinished}>
											{proc.body}
										</IncremarkMessage>
									</div>
								)}
								{proc && hasBody && (!streaming || proc.bodyFinished) && (
									<div className="flex items-center gap-1 opacity-0 transition-opacity hover:opacity-100 focus-within:opacity-100">
										<CopyButton clipboardData={proc.body} className="text-muted-foreground size-7" />
									</div>
								)}
								{activePage.extras.map(renderExtra)}
							</div>
						</section>
					)}
				</div>
			</div>
		</div>
	);
}

export const ConversationView = memo(
	ConversationViewInner,
	(previous, next) =>
		previous.messages === next.messages &&
		previous.streamRev === next.streamRev &&
		previous.streamDirtyFrom === next.streamDirtyFrom &&
		previous.submitSeq === next.submitSeq &&
		previous.toolExecutions === next.toolExecutions &&
		previous.streaming === next.streaming &&
		previous.cwd === next.cwd &&
		previous.onLoadHistory === next.onLoadHistory &&
		previous.onInspectArtifact === next.onInspectArtifact &&
		previous.onInspectSubagent === next.onInspectSubagent &&
		previous.onOpenWorkbench === next.onOpenWorkbench &&
		previous.hasMoreHistory === next.hasMoreHistory &&
		previous.historyOldestId === next.historyOldestId,
);
