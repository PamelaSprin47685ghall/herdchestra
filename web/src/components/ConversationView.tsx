import { createPortal } from "react-dom";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TouchEvent, WheelEvent } from "react";
import {
	Loader2Icon,
	ChevronDownIcon,
	FileIcon,
	MessageSquareTextIcon,
	SparklesIcon,
	UserIcon,
} from "lucide-react";
import { ConversationEmptyState } from "@herd/deer-flow-ui/ai-elements/conversation";
import { CopyButton } from "@herd/deer-flow-ui/workspace/copy-button";
import { IncremarkMessage } from "./IncremarkMessage";
import type { UiMessage, WebState } from "../protocol/types";
import { renderIndexes } from "../protocol/store";
import {
	buildTurnGroupsResumable,
	canReuseGroups,
	countRunningTools,
	isStepGroupActive,
	resolveHistoryCursor,
	type TurnGroupCache,
} from "../lib/build-steps";
import {
	buildTurnPages,
	nextPageOverride,
	resolveActivePageIndex,
	resolvePagePaneState,
	selectPageTarget,
	type ExtraTurnGroup,
	type PageUserOverride,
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

const INTERACTIVE_TARGET_SELECTOR = [
	"button",
	"a",
	"input",
	"textarea",
	"select",
	"[role='button']",
	"[role='tab']",
	"[role='combobox']",
	"[role='menuitem']",
	"[role='option']",
	"[role='switch']",
	"[role='checkbox']",
	"[role='radio']",
	"[contenteditable]:not([contenteditable='false'])",
].join(",");

function isInteractiveTarget(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	if (target instanceof HTMLElement && target.isContentEditable) return true;
	return target.closest(INTERACTIVE_TARGET_SELECTOR) !== null;
}

function middleEllipsizePath(path: string, maxLength = 56): string {
	const characters = Array.from(path);
	if (characters.length <= maxLength) return path;
	const tailLength = Math.ceil((maxLength - 1) / 2);
	const headLength = Math.floor((maxLength - 1) / 2);
	return `${characters.slice(0, headLength).join("")}…${characters.slice(-tailLength).join("")}`;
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
	onInspectSubagent,
	canAttachments = false,
	hasMoreHistory = false,
	historyOldestId = null,
	earlierTurns = 0,
	pagerSlot = null,
}: {
	messages: WebState["messages"];
	toolExecutions: WebState["toolExecutions"];
	streaming: boolean;
	streamRev?: number;
	streamDirtyFrom?: number;
	submitSeq?: number;
	cwd?: string | null;
	onLoadHistory?: (before: string) => Promise<boolean>;
	onInspectSubagent?: (scopeId: string) => void;
	canAttachments?: boolean;
	hasMoreHistory?: boolean;
	historyOldestId?: string | null;
	earlierTurns?: number;
	pagerSlot?: HTMLElement | null;
}) {
	const [pinnedPageId, setPinnedPageId] = useState<string | null>(null);
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const [pendingJumpTurn, setPendingJumpTurn] = useState<number | null>(null);
	const jumpAttemptsRef = useRef(0);
	/** Single source of truth for explicit manual pane toggles per page. */
	const [overrideByPage, setOverrideByPage] = useState<Record<string, PageUserOverride>>({});
	const hadOutputByPageRef = useRef<Record<string, boolean>>({});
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
	const emptyCwd = cwd && cwd !== "/" && cwd !== "\\" ? middleEllipsizePath(cwd) : null;

	const activePageHasOutput = Boolean(
		activePage && (Boolean(activePage.processing?.body) || activePage.extras.length > 0),
	);
	const activePageId = activePage?.id ?? null;

	// When final output first arrives on a live page that previously had no output,
	// clear any stale 2-pane collapse override so the new 3-pane opens with final output expanded.
	useEffect(() => {
		if (!activePageId) return;
		const hadBefore = hadOutputByPageRef.current[activePageId] === true;
		hadOutputByPageRef.current[activePageId] = activePageHasOutput;
		if (!hadBefore && activePageHasOutput) {
			setOverrideByPage((previous) =>
				previous[activePageId] === "steps-closed"
					? { ...previous, [activePageId]: null }
					: previous,
			);
		}
	}, [activePageId, activePageHasOutput]);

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

	const handleSelectPlaceholder = useCallback((virtualIndex: number) => {
		jumpAttemptsRef.current = 0;
		setPendingJumpTurn(virtualIndex);
	}, []);

	useEffect(() => {
		if (pendingJumpTurn === null) return;
		if (pendingJumpTurn >= earlierTurns) {
			const targetLocal = Math.max(0, Math.min(pages.length - 1, pendingJumpTurn - earlierTurns));
			selectIndex(targetLocal);
			setPendingJumpTurn(null);
			return;
		}
		if (!hasMoreHistory || !onLoadHistory) {
			setPendingJumpTurn(null);
			return;
		}
		if (loadingEarlier) return;
		if (jumpAttemptsRef.current >= 32) {
			setPendingJumpTurn(null);
			return;
		}
		jumpAttemptsRef.current += 1;
		void handleLoadEarlier();
	}, [pendingJumpTurn, earlierTurns, pages.length, hasMoreHistory, onLoadHistory, loadingEarlier, selectIndex, handleLoadEarlier]);

	useEffect(() => {
		if (pages.length <= 1) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (isInteractiveTarget(event.target)) return;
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
						<span className="tool-chip max-w-[28rem] truncate font-mono">{name}</span>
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

	const handleStepsToggle = useCallback(
		(nextOpen: boolean) => {
			if (!activePageId) return;
			const next = nextPageOverride({
				target: "steps",
				nextOpen,
				hasOutput: activePageHasOutput,
			});
			setOverrideByPage((previous) =>
				previous[activePageId] === next ? previous : { ...previous, [activePageId]: next },
			);
		},
		[activePageId, activePageHasOutput],
	);

	const handleBodyToggle = useCallback(
		(nextOpen: boolean) => {
			if (!activePageId) return;
			const next = nextPageOverride({
				target: "body",
				nextOpen,
				hasOutput: activePageHasOutput,
			});
			setOverrideByPage((previous) =>
				previous[activePageId] === next ? previous : { ...previous, [activePageId]: next },
			);
		},
		[activePageId, activePageHasOutput],
	);

	if (isEmpty) {
		return (
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden p-4">
				<ConversationEmptyState className="min-w-0">
					<span
						aria-hidden
						className="clearlooks-frame flex size-14 items-center justify-center text-3xl"
					>
						🐘
					</span>
					<div className="min-w-0 max-w-full space-y-1.5">
						<h3 className="text-base font-semibold">
							{streaming ? "Herdchestra 正在准备回复" : "Herdchestra 工作台已就绪"}
						</h3>
						{emptyCwd && (
							<p
								className="text-muted-foreground max-w-full text-sm break-all"
								title={cwd ?? undefined}
							>
								当前项目：{emptyCwd}
							</p>
						)}
						<p className="text-muted-foreground text-sm">
							Enter 发送，Shift+Enter 换行{canAttachments ? "，支持粘贴截图" : ""}。
						</p>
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
	const hasBody = Boolean(proc?.body);
	const hasOutputPane = hasBody || activePage.extras.length > 0;
	const lastAssistantMessage = proc
		? [...proc.messages].reverse().find((message) => message.role === "assistant")
		: undefined;
	const hasOutputError = Boolean(
		lastAssistantMessage?.isError ||
		(!hasBody && activePage.extras.some((group) => group.message?.isError)),
	);
	const outputTone = hasOutputError ? "red" : undefined;
	const waiting =
		streaming &&
		isLastPage &&
		!hasSteps &&
		!hasOutputPane &&
		(proc === null || proc.streaming);
	const hasWorkPane = hasSteps || waiting;
	const pane = resolvePagePaneState({
		hasSteps: hasWorkPane,
		hasOutput: hasOutputPane,
		stepRunning: stepRunning || waiting,
		override: overrideByPage[activePage.id] ?? null,
	});
	const outputPreview = proc?.body
		? proc.body
				.replace(/```[\s\S]*?```/g, " ")
				.replace(/[#*`>_~[\]]+/g, "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 72)
		: "";

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			{pagerSlot
				? createPortal(
						<TurnPager
							embedded
							pages={pages}
							activeIndex={activeIndex}
							earlierTurns={earlierTurns}
							runningPageIds={runningPageIds}
							hasMoreHistory={hasMoreHistory}
							loadingEarlier={loadingEarlier}
							onSelectIndex={selectIndex}
							onSelectPlaceholder={onLoadHistory ? handleSelectPlaceholder : undefined}
							onLoadEarlier={onLoadHistory ? () => void handleLoadEarlier() : undefined}
						/>,
						pagerSlot,
					)
				: (
						<TurnPager
							pages={pages}
							activeIndex={activeIndex}
							earlierTurns={earlierTurns}
							runningPageIds={runningPageIds}
							hasMoreHistory={hasMoreHistory}
							loadingEarlier={loadingEarlier}
							onSelectIndex={selectIndex}
							onSelectPlaceholder={onLoadHistory ? handleSelectPlaceholder : undefined}
							onLoadEarlier={onLoadHistory ? () => void handleLoadEarlier() : undefined}
						/>
					)}

			<div
				data-slot="turn-page-stage"
				data-page-id={activePage.id}
				data-page-number={activePage.number}
				data-page-steer={activePage.isSteer ? "true" : "false"}
				data-pane-count={pane.panes}
				data-layout-mode={pane.mode}
				onWheel={handleStageWheel}
				onTouchStart={handleTouchStart}
				onTouchEnd={handleTouchEnd}
				className="min-h-0 flex-1 overflow-hidden p-3"
			>
				<div
					key={activePage.id}
					className="flex h-full w-full flex-col gap-2.5 overflow-hidden"
				>
					{/* Pane 1 — 用户提问：在 1/2/3 栏中保持完全一致的 Clearlooks 窗体、顶栏与自然高度 */}
					{activePage.user && (
						<section
							data-slot="turn-page-section-user"
							className={
								pane.mode === "1-pane"
									? "clearlooks-frame flex max-h-full shrink-0 flex-col overflow-hidden"
									: "clearlooks-frame flex max-h-[28%] shrink-0 flex-col overflow-hidden"
							}
						>
							<div
								data-tone={activePage.isSteer ? "orange" : undefined}
								className={`clearlooks-bar flex w-full shrink-0 items-center gap-2 border-b px-3.5 py-2 text-sm ${
									activePage.isSteer
										? "bot-surface"
										: "border-border/80 text-foreground"
								}`}
							>
								<UserIcon
									className={`size-4 shrink-0 ${
										activePage.isSteer ? "opacity-85" : "text-brand opacity-85"
									}`}
								/>
								<span className="truncate font-medium">
									{activePage.isSteer ? "用户插话" : "用户提问"}
								</span>
								<span className="text-muted-foreground ml-auto shrink-0 text-[11px] tabular-nums">
									#{activePage.number}
								</span>
							</div>
							<div
								data-slot="turn-page-user"
								className="clearlooks-well min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-2.5 text-[15px] leading-relaxed"
							>
								<div className="break-words whitespace-pre-wrap">
									<UserBlocks message={activePage.user.message} />
								</div>
							</div>
						</section>
					)}

					{/* Pane 2 — 正在工作 / 已执行：等待态与步骤态共用同一 Clearlooks 窗体文法 */}
					{waiting && !hasSteps && (
						<section
							data-slot="processing-steps"
							data-steps-tone="yellow"
							className="clearlooks-frame flex min-h-0 w-full flex-1 flex-col overflow-hidden"
						>
							<div
								data-tone="yellow"
								className="clearlooks-bar bot-surface flex w-full shrink-0 items-center gap-2 border-b px-3.5 py-2 text-sm"
							>
								<Loader2Icon className="text-brand size-4 shrink-0 animate-spin" />
								<span className="herd-shimmer truncate font-medium">正在工作…</span>
							</div>
							<div className="clearlooks-well text-muted-foreground flex min-h-0 flex-1 items-start gap-2.5 overflow-y-auto px-4 py-3.5 text-sm">
								<SparklesIcon className="text-brand mt-0.5 size-4 shrink-0 animate-pulse" />
								<span className="herd-shimmer">正在思考与规划…</span>
							</div>
						</section>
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
							open={pane.stepsExpanded}
							openClassName="flex-1"
							onOpenChange={handleStepsToggle}
							onInspectSubagent={onInspectSubagent}
						/>
					)}

					{/* Pane 3 — 最终输出：2 栏直答与 3 栏统一拥有 Clearlooks 标题栏 + 内凹正文槽 */}
					{hasOutputPane && (
						<section
							data-slot="turn-page-section-body"
							className={
								pane.bodyExpanded
									? "clearlooks-frame flex min-h-0 flex-1 flex-col overflow-hidden"
									: "clearlooks-frame shrink-0 overflow-hidden"
							}
						>
							<div
								data-slot="turn-page-body"
								data-body-open={pane.bodyExpanded ? "true" : "false"}
								className="contents"
							>
								<div
									data-tone={outputTone}
									className={`clearlooks-bar flex w-full shrink-0 items-center gap-1 pr-2 ${
										hasOutputError ? "bot-surface" : "text-foreground"
									} ${pane.bodyExpanded ? (hasOutputError ? "border-b" : "border-b border-border/80") : ""}`}
								>
									{pane.isThreePane ? (
										<button
											type="button"
											aria-expanded={pane.bodyExpanded}
											onClick={() => handleBodyToggle(!pane.bodyExpanded)}
											className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-2 text-left text-sm"
											data-body-open={pane.bodyExpanded ? "true" : "false"}
										>
											<MessageSquareTextIcon className={`size-4 shrink-0 opacity-85 ${hasOutputError ? "" : "text-brand"}`} />
											<span className="shrink-0 font-medium">{hasBody ? "最终输出" : "其他记录"}</span>
											{!pane.bodyExpanded && outputPreview && (
												<span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
													{outputPreview}
												</span>
											)}
										</button>
									) : (
										<div className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-2 text-sm">
											<MessageSquareTextIcon className={`size-4 shrink-0 opacity-85 ${hasOutputError ? "" : "text-brand"}`} />
											<span className="shrink-0 font-medium">{hasBody ? "最终输出" : "其他记录"}</span>
										</div>
									)}
									{proc && hasBody && (!streaming || proc.bodyFinished) && (
										<CopyButton
											clipboardData={proc.body}
											className="text-muted-foreground hover:text-foreground size-6 shrink-0"
										/>
									)}
									{pane.isThreePane && (
										<button
											type="button"
											aria-label={pane.bodyExpanded ? "折叠最终输出" : "展开最终输出"}
											aria-expanded={pane.bodyExpanded}
											onClick={() => handleBodyToggle(!pane.bodyExpanded)}
											className="text-muted-foreground hover:text-foreground inline-flex size-6 shrink-0 items-center justify-center"
										>
											<ChevronDownIcon
												className={`size-4 shrink-0 transition-transform ${
													pane.bodyExpanded ? "rotate-180" : "rotate-0"
												}`}
											/>
										</button>
									)}
								</div>
								{pane.bodyExpanded && (
									<div className="clearlooks-well min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3.5 [--steps-scroll-pad:0.875rem]">
										{proc && hasBody && (
											<div className="max-w-none">
												<IncremarkMessage streaming={streaming && !proc.bodyFinished}>
													{proc.body}
												</IncremarkMessage>
											</div>
										)}
										{activePage.extras.map(renderExtra)}
									</div>
								)}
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
		previous.onInspectSubagent === next.onInspectSubagent &&
		previous.canAttachments === next.canAttachments &&
		previous.hasMoreHistory === next.hasMoreHistory &&
		previous.historyOldestId === next.historyOldestId,
);
