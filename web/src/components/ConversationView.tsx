import { usePreferences } from "../hooks/use-preferences";
import { sendKeys } from "../lib/preferences";
import { createPortal } from "react-dom";
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ConversationSearch } from "./conversation/ConversationSearch";
import { BrandMark } from "./BrandMark";
import { useConversationFind, useFindRange } from "../hooks/use-conversation-find";
import type { SearchVisit } from "../lib/global-search";
import type { SearchHistory, SearchTarget } from "../lib/conversation-search";
import { useHistoryEdges } from "../hooks/use-history-edges";
import { readWindow, RecentHistory, compareTurns, type HistoryDirection, type HistoryWindow } from "../lib/history-window";
import { useTurnFolding } from "../hooks/use-turn-folding";
import { failedReply, failureLabels, retryText } from "../lib/reply-failure";
import { describeSubmitError } from "../lib/composer-action";
import { foldMark, hasTurnError, turnRangeLabel, type TurnRow } from "../lib/turn-folding";
import {
	ArrowDownIcon,
	CircleAlertIcon,
	RotateCwIcon,
	Loader2Icon,
	GitBranchIcon,
	ChevronDownIcon,
	ChevronRightIcon,
	FileIcon,
	MessageSquareTextIcon,
	SparklesIcon,
	UserIcon,
} from "lucide-react";
import { ConversationEmptyState } from "@herd/deer-flow-ui/ai-elements/conversation";
import { CopyButton } from "@herd/deer-flow-ui/workspace/copy-button";
import { createCacheScope, MarkdownCacheContext } from "./MarkdownCacheContext";
import { IncremarkMessage } from "./Markdown";
import type { UiMessage, WebState } from "../protocol/types";
import { renderIndexes } from "../protocol/store";
import {
	countRunningTools,
	isRealUser,
	isStepGroupActive,
	resolveHistoryCursor,
} from "../lib/build-steps";
import {
	projectTurns,
	nextPageOverride,
	resolvePagePaneState,
	turnBookmarks,
	type TurnPage,
	type ExtraTurnGroup,
	type PageUserOverride,
} from "../lib/turn-pages";
import { dayDivider } from "../lib/reply-time";
import { MessageTime, ReplyTime } from "./conversation/ReplyTime";
import { ProcessingSteps } from "./conversation/steps";
import { TurnFileChanges } from "./conversation/TurnFileChanges";
import { TurnPager } from "./conversation/TurnPager";
import {
	BoundarySummary,
	NeutralMessage,
	OrphanToolResult,
	TerminalRun,
	UserBlocks,
	userMessageText,
} from "./conversation/content-blocks";

function middleEllipsizePath(path: string, maxLength = 56): string {
	const characters = Array.from(path);
	if (characters.length <= maxLength) return path;
	const tailLength = Math.ceil((maxLength - 1) / 2);
	const headLength = Math.floor((maxLength - 1) / 2);
	return `${characters.slice(0, headLength).join("")}…${characters.slice(-tailLength).join("")}`;
}

type ReplyRetry = {
	onRetryReply?: (text: string) => Promise<void>;
	retryBlocked?: string;
	retryAttempt?: number;
};

type ReplyBranch = {
	onForkReply?: (messageId: string, timestamp?: number) => void;
	forkBlocked?: string;
};

function ConversationViewInner({
	onForkReply, forkBlocked, showSteps,
	searchVisit, onRememberTurn,
	onReadReply,
	onRetryReply,
	retryBlocked,
	retryAttempt,
	replyStart,
	messages: liveMessages,
	toolExecutions,
	streaming: liveStreaming,
	streamRev: liveRev = 0,
	streamDirtyFrom: liveDirtyFrom = 0,
	submitSeq = 0,
	cwd,
	onLoadHistory,
	onSearchHistory,
	onInspectSubagent,
	canAttachments = false,
	hasMoreHistory: liveHasMore = false,
	historyOldestId = null,
	earlierTurns: liveEarlier = 0,
	pagerSlot = null,
	foldSession,
	hasPendingInteraction = false,
}: ReplyRetry & ReplyBranch & {
	showSteps?: React.Ref<() => void>;
	replyStart?: number;
	searchVisit?: SearchVisit;
	onRememberTurn?: (session: string, turn: number) => void;
	onReadReply?: () => void;
	messages: WebState["messages"];
	toolExecutions: WebState["toolExecutions"];
	streaming: boolean;
	streamRev?: number;
	streamDirtyFrom?: number;
	submitSeq?: number;
	cwd?: string | null;
	onLoadHistory?: (before: string, limit?: number) => Promise<boolean>;
	onSearchHistory?: SearchHistory;
	onInspectSubagent?: (scopeId: string) => void;
	canAttachments?: boolean;
	hasMoreHistory?: boolean;
	historyOldestId?: string | null;
	earlierTurns?: number;
	pagerSlot?: HTMLElement | null;
	foldSession?: string;
	hasPendingInteraction?: boolean;
}) {
	const { sendKey } = usePreferences();
	const [markdownCache] = useState(createCacheScope);
	const recent = useMemo(() => new RecentHistory(), [foldSession, liveMessages[0]]);
	const [reader, setReader] = useState<HistoryWindow | null>(null);
	const [legacy, setLegacy] = useState(false);
	const [pageError, setPageError] = useState("");
	const paging = useRef<AbortController | null>(null);
	const liveBefore = resolveHistoryCursor(historyOldestId, liveMessages);
	const messages = reader?.messages ?? liveMessages;
	const earlierTurns = reader?.earlierTurns ?? liveEarlier;
	const hasMoreHistory = reader ? reader.start > 0 : liveHasMore;
	const streamRev = reader ? 0 : liveRev;
	const streamDirtyFrom = reader ? 0 : liveDirtyFrom;
	const [loadingHistory, setLoadingHistory] = useState(false);
	const [retryEdge, setRetryEdge] = useState<HistoryDirection | null>(null);
	const requestedCursor = useRef<string | null>(null);
	const { attachedToolIds } = renderIndexes(messages);
	// Publish only committed projections so interrupted renders cannot replace
	// the previous message lineage or the page references used by React.memo.
	const committed = useRef<ReturnType<typeof projectTurns> | null>(null);
	const projection = useMemo(
		() => projectTurns(messages, committed.current),
		[messages, streamRev, streamDirtyFrom],
	);
	useLayoutEffect(() => { committed.current = projection; }, [projection]);
	const { lastGroupId } = projection;
	const totalTurns = useMemo(() => liveEarlier + (reader
		? liveMessages.filter(isRealUser).length : turnBookmarks(projection.pages).length), [reader, liveMessages, liveEarlier, projection]);
	const comparingLatest = Boolean(reader?.comparison && !reader.hasLater && earlierTurns + turnBookmarks(reader.comparison).length === totalTurns);
	const pages = useMemo(() => {
		if (!reader?.comparison) return projection.pages;
		if (!comparingLatest) return reader.comparison;
		const latest = projectTurns(liveMessages, null).pages.at(-1);
		if (latest?.id !== reader.comparison.at(-1)?.id || !latest) return reader.comparison;
		return [...reader.comparison.slice(0, -1), latest];
	}, [reader, comparingLatest, liveMessages, projection]);
	const showsLatest = !reader || comparingLatest;
	const streaming = showsLatest && liveStreaming;
	const isEmpty = messages.length === 0;
	const emptyCwd = cwd && cwd !== "/" && cwd !== "\\" ? middleEllipsizePath(cwd) : null;

	const leadingFragment = useMemo(() => pages.length - turnBookmarks(pages).length, [pages]);
	const [overrides] = useState(() => new Map<string, PageUserOverride>());

	const { runningPageIds, runningTools } = useMemo(() => {
		const runningPageIds = new Set<string>();
		const runningTools = new Map<string, number>();
		if (!streaming) return { runningPageIds, runningTools };
		const lastPageId = pages[pages.length - 1]?.id;
		for (const page of pages) {
			const proc = page.processing;
			if (!proc) {
				if (page.id === lastPageId) runningPageIds.add(page.id);
				continue;
			}
			const liveTools = countRunningTools(proc.segments, toolExecutions);
			if (liveTools > 0) runningTools.set(page.id, liveTools);
			const liveStreamingStep = proc.hasStreamingStep;
			const turnActive = isStepGroupActive({
				isLastGroup: proc.id === lastGroupId,
				sessionStreaming: streaming,
				hasBody: Boolean(proc.body.trim()),
				runningStepsOrTools: liveStreamingStep || liveTools > 0,
			});
			if (turnActive || (proc.streaming && proc.totalSteps === 0 && proc.body === "")) {
				runningPageIds.add(page.id);
			}
		}
		return { runningPageIds, runningTools };
	}, [pages, streaming, toolExecutions, lastGroupId]);

	const [retryPending, setRetryPending] = useState(false);
	const folding = useTurnFolding({
		retrying: showsLatest && Boolean(retryAttempt || retryPending),
		pages, runningPageIds, streaming, hasPendingInteraction: showsLatest && hasPendingInteraction, session: foldSession,
		submitSeq, empty: isEmpty, earlierTurns, leadingFragment, totalTurns,
	});
	const { scroll, pendingRequest, cancelPending, select } = folding;
	const { toLatest, restore, pinHistory } = scroll;
	const find = useConversationFind(pages, folding);

	// A selected conversation may still be hidden or showing an old history window.
	useEffect(() => {
		if (!onReadReply || isEmpty || !showsLatest || scroll.showLatest || streaming || pendingRequest) return;
		let frame = 0;
		const check = () => {
			cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				if (document.visibilityState === "visible" && document.hasFocus() && scroll.viewportRef.current?.clientHeight) {
					onReadReply();
				}
			});
		};
		check();
		window.addEventListener("focus", check);
		document.addEventListener("visibilitychange", check);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("focus", check);
			document.removeEventListener("visibilitychange", check);
		};
	}, [onReadReply, isEmpty, showsLatest, scroll.showLatest, scroll.viewportRef, streaming, pendingRequest]);
	const { missing, setError, choose, target } = find;
	const directoryJump = useRef<AbortController | null>(null);
	const [directoryTarget, setDirectoryTarget] = useState<string | null>(null);
	useLayoutEffect(() => () => directoryJump.current?.abort(), [foldSession, submitSeq]);
	useLayoutEffect(() => {
		if (!directoryTarget) return;
		const index = pages.findIndex(page => page.id === directoryTarget && !page.outline);
		if (index < 0) return;
		const number = earlierTurns + index - leadingFragment + 1;
		select(number);
		setDirectoryTarget(null);
		const bookmark = folding.bookmarks.find(item => item.first <= number && item.last >= number);
		const bar = pagerSlot ?? scroll.viewportRef.current?.parentElement;
		bar?.querySelector<HTMLButtonElement>(`[data-slot="turn-bookmarks"] button[data-page-number="${bookmark?.first}"]`)?.focus({ preventScroll: true });
	}, [directoryTarget, pages, earlierTurns, leadingFragment, select, folding.bookmarks, pagerSlot, scroll.viewportRef]);
	async function visitDirectoryTurn(id: string) {
		directoryJump.current?.abort();
		choose(null);
		setPageError("");
		if (pages.some(page => page.id === id && !page.outline)) { setDirectoryTarget(id); return; }
		if (!onSearchHistory) return;
		const controller = new AbortController();
		directoryJump.current = controller;
		try {
			const range = await recent.open(onSearchHistory, id, controller.signal);
			if (controller.signal.aborted) return;
			if (!range) throw new Error();
			setReader(range);
			setDirectoryTarget(id);
		} catch {
			if (!controller.signal.aborted) setPageError("无法定位所选回合，请重新打开目录");
		}
	}
	const returnToLatest = useCallback(() => {
		choose(null);
		paging.current?.abort();
		paging.current = null;
		setRetryEdge(null);
		setReader(null);
		toLatest();
	}, [choose, toLatest]);

	useImperativeHandle(showSteps, () => () => {
		returnToLatest();
		requestAnimationFrame(() => {
			const button = scroll.viewportRef.current?.querySelector<HTMLButtonElement>(
				'[data-current-turn] [data-slot="processing-steps"] button[aria-expanded]',
			);
			if (!button) return;
			if (button.getAttribute("aria-expanded") === "false") button.click();
			button.scrollIntoView({ block: "nearest" });
			button.focus({ preventScroll: true });
		});
	}, [returnToLatest, scroll.viewportRef]);

	// Live snapshots and streaming continue in the main log while the user
	// reads a historical range. A new submission always returns to that log.
	useLayoutEffect(() => {
		setReader(null);
		choose(null);
	}, [submitSeq, choose]);
	// Apply a cross-session jump only after its own snapshot arrives. Reuse
	// the same history window, disclosure and highlighting logic as local find.
	const applied = useRef<SearchVisit | undefined>(undefined);
	const [seed, setSeed] = useState({ serial: 0, query: "" });
	const { open: openFind, close: closeFind } = find;
	useLayoutEffect(() => {
		if (!searchVisit || applied.current === searchVisit || isEmpty) return;
		applied.current = searchVisit;
		if (searchVisit.target) {
			setSeed(prev => ({ serial: prev.serial + 1, query: searchVisit.query }));
			openFind();
			choose(searchVisit.target);
		} else {
			closeFind();
			if (searchVisit.turn && searchVisit.turn <= totalTurns) select(searchVisit.turn);
		}
	}, [searchVisit, isEmpty, totalTurns, choose, openFind, closeFind, select]);
	useEffect(() => {
		if (!find.focusSeq && seed.query) setSeed(prev => ({ ...prev, query: "" }));
	}, [find.focusSeq, seed.query]);
	useEffect(() => {
		if (foldSession && !isEmpty && !pendingRequest && !target) {
			onRememberTurn?.(foldSession, reader || scroll.showLatest ? earlierTurns + folding.activeIndex + 1 : 0);
		}
	}, [foldSession, isEmpty, pendingRequest, target, onRememberTurn, reader, scroll.showLatest, earlierTurns, folding.activeIndex]);
	// A sliding window can change both edges without changing the row
	// count or column height. Restore by ID before the browser paints.
	useLayoutEffect(() => { restore(); }, [reader, restore]);
	useLayoutEffect(() => {
		setPageError("");
		setRetryEdge(null);
		return () => {
			paging.current?.abort();
			paging.current = null;
		};
	}, [reader, submitSeq]);

	const before = reader ? reader.messages[0].id : liveBefore;
	const loadEdge = useCallback(async (direction: HistoryDirection) => {
		if (paging.current || !liveMessages.length) return;
		if (direction === "before" && before && requestedCursor.current === before) return;
		const current = reader ?? { messages: liveMessages, start: -1, earlierTurns: liveEarlier, hasLater: false };
		const controller = new AbortController();
		paging.current = controller;
		setLoadingHistory(true);
		setRetryEdge(null);
		setPageError("");
		try {
			if (onSearchHistory && !legacy) {
				const id = current.messages[direction === "before" ? 0 : current.messages.length - 1].id;
				const page = await readWindow(onSearchHistory, id, controller.signal, direction, current, () => pinHistory(direction));
				if (controller.signal.aborted) return;
				if (page) {
					setReader(page);
					return; // Keep the guard until the new cursor commits.
				}
				setLegacy(true);
			}
			if (direction !== "before" || !before || !onLoadHistory) throw new Error("无法加载历史");
			requestedCursor.current = before;
			if (!(await onLoadHistory(before, missing ? 200 : undefined))) throw new Error("无法加载历史");
			paging.current = null;
		} catch {
			if (!controller.signal.aborted) {
				paging.current = null;
				requestedCursor.current = null;
				if (missing) setError("历史加载失败");
				setRetryEdge(direction);
				cancelPending();
			}
		} finally {
			setLoadingHistory(false);
		}
	}, [reader, onSearchHistory, cancelPending, liveEarlier, liveMessages, pinHistory, onLoadHistory, legacy, before, missing, setError]);

	const hasLater = Boolean(reader?.hasLater);
	const checkEdges = useHistoryEdges(scroll.viewportRef, scroll.columnRef,
		Boolean(before && hasMoreHistory && (onLoadHistory || onSearchHistory)), hasLater,
		Boolean(isEmpty || loadingHistory || pendingRequest || missing || folding.drag || retryEdge), loadEdge, reader?.evicted, !reader && !legacy);

	// A token arriving in the live log must not keep aborting a remote
	// bookmark or comparison. Read the latest log when starting a jump.
	const liveRange = useRef(liveMessages);
	useLayoutEffect(() => { liveRange.current = liveMessages; }, [liveMessages]);
	const loadLegacy = legacy || !onSearchHistory ? loadEdge : null;
	const inLive = missing && target && reader && liveMessages.some((m) => m.id === target.hit.id);
	useEffect(() => {
		if (!missing || !target || loadingHistory) return;
		if (inLive) { setReader(null); return; }
		if (reader && !reader.comparison && reader.messages.some((m) => m.id === target.hit.id)) {
			setError("无法显示对应消息");
			return;
		}
		if (!onSearchHistory || loadLegacy) {
			if (hasMoreHistory && before && onLoadHistory && requestedCursor.current !== before) void loadLegacy?.("before");
			else setError("该消息已不在当前对话中");
			return;
		}
		const controller = new AbortController();
		void recent.open(onSearchHistory, target.hit.id, controller.signal).then((page) => {
			if (controller.signal.aborted) return;
			if (page) setReader(page);
			else setLegacy(true);
		}).catch(() => { if (!controller.signal.aborted) setError("无法定位这条历史消息"); });
		return () => controller.abort();
	}, [recent, missing, target, inLive, reader, loadingHistory, loadLegacy, onSearchHistory, hasMoreHistory, before, onLoadHistory, setError]);

	// Search and bookmarks share a bounded set of recent positions. A
	// shift-click comparison only needs the bodies at the two endpoints.
	useEffect(() => {
		if (!pendingRequest || loadingHistory) return;
		const first = typeof pendingRequest === "number" ? pendingRequest : Math.min(pendingRequest.from, pendingRequest.to);
		const last = typeof pendingRequest === "number" ? pendingRequest : Math.max(pendingRequest.from, pendingRequest.to);
		if (first > liveEarlier && last <= totalTurns && reader) {
			setReader(null);
			return;
		}
		if (!onSearchHistory || loadLegacy) {
			if (hasMoreHistory && before && onLoadHistory) void loadLegacy?.("before");
			else cancelPending();
			return;
		}
		const controller = new AbortController();
		const { signal } = controller;
		setPageError("");
		const live = { messages: liveRange.current, start: -1, earlierTurns: liveEarlier, hasLater: false };
		const load = first === last ? recent.open(onSearchHistory, first, signal)
			: compareTurns(onSearchHistory, recent, first, last, totalTurns, signal, reader ? [reader, live] : [live]);
		void load.then((page) => {
			if (signal.aborted) return;
			if (page) setReader(page);
			else {
				setReader(null);
				setLegacy(true);
			}
		}).catch(() => {
			if (signal.aborted) return;
			setPageError("无法加载所选轮次，请重试");
			cancelPending();
		});
		return () => controller.abort();
	}, [pendingRequest, reader, liveEarlier, totalTurns, recent, onSearchHistory, loadLegacy,
		loadingHistory, hasMoreHistory, before, onLoadHistory, cancelPending]);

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
		(group: ExtraTurnGroup, reveal?: SearchTarget | null) => {
			if (group.kind === "terminal") return <TerminalRun key={group.id} message={group.message} />;
			if (group.kind === "boundary") return <BoundarySummary key={group.id} message={group.message} reveal={reveal} />;
			return <div key={group.id}>{renderOther(group.message)}</div>;
		},
		[renderOther],
	);

	if (isEmpty) {
		return (
			<div data-slot="conversation-empty" className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden p-4">
				<ConversationEmptyState className="min-w-0">
					<BrandMark size={64} />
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
							{sendKeys[sendKey]} 发送，{sendKey === "enter" ? "Shift+Enter" : "Enter"} 换行{canAttachments ? "，支持粘贴截图" : ""}。
						</p>
					</div>
				</ConversationEmptyState>
			</div>
		);
	}

	if (!pages.length) {
		return (
			<div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center gap-2 px-4 text-sm">
				<SparklesIcon className="size-4 animate-pulse" />
				{streaming ? "正在生成…" : "正在准备会话…"}
			</div>
		);
	}

	const pager = (
		<TurnPager
			directory={{ pages, first: earlierTurns - leadingFragment + 1, total: totalTurns,
				current: earlierTurns + folding.activeIndex + 1, folded: folding.folded, request: onSearchHistory, select: visitDirectoryTurn }}
			embedded={Boolean(pagerSlot)}
			bookmarks={folding.bookmarks}
			activeIndex={earlierTurns + scroll.activeIndex - leadingFragment}
			hasFolds={folding.hasFolds}
			drag={folding.drag}
			blocked={folding.blocked}
			beginPress={folding.beginPress}
			onSelect={(request, rail) => {
				if (target) choose(null);
				select(request, rail);
			}}
			onExpandAll={folding.expandAll}
			onFind={find.open}
			runningPageIds={runningPageIds}
			loadingEarlier={loadingHistory}
			canLoad={Boolean((onLoadHistory && hasMoreHistory) || (reader && onSearchHistory))}
		/>
	);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
			{pagerSlot ? createPortal(pager, pagerSlot) : pager}
			{find.focusSeq > 0 && (
				<ConversationSearch key={seed.serial} initialQuery={seed.query} messages={liveMessages} before={liveHasMore ? liveBefore : null}
					request={onSearchHistory} paused={loadingHistory || missing || Boolean(pendingRequest)}
					target={find.target} onTarget={find.choose} onClose={find.close} focusSeq={find.focusSeq}
					locating={missing} error={find.error} />
			)}
			<div role="status" data-slot="fold-hint" data-preview={folding.drag ? true : undefined}>{folding.hint}</div>
			<div
				ref={scroll.viewportRef}
				data-slot="turn-page-stage"
				role="region"
				aria-label="对话记录"
				tabIndex={0}
				onClickCapture={(event) => {
					if (!(event.target instanceof Element)) return;
					const button = event.target.closest("button[aria-expanded]");
					if (button) scroll.holdPosition(button);
				}}
				onScroll={() => checkEdges(scroll.onScroll(hasLater))}
				className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain"
			>
				<div ref={scroll.columnRef} data-slot="conversation-column" className="relative">
					{!reader && !legacy && before && hasMoreHistory && onSearchHistory && !retryEdge && (
						<button type="button" className="text-muted-foreground hover:text-foreground mx-auto block px-4 py-2 text-xs"
							disabled={loadingHistory || Boolean(pendingRequest)} onClick={() => void loadEdge("before")}>
							{loadingHistory ? "正在加载…" : "加载更早消息"}
						</button>
					)}
					<div
						ref={scroll.listRef}
						data-slot="conversation-list"
						data-dragging={folding.drag?.source === "gutter" || undefined}
						className="relative flex flex-col"
						onPointerDown={(event) => {
							if (!(event.target instanceof Element)) return;
							const button = event.target.closest<HTMLButtonElement>("button[data-fold-control]");
							const number = Number(button?.closest("article")?.dataset.pageNumber);
							if (!button || button.disabled || !number) return;
							folding.beginGutterPress(event.nativeEvent, button, number);
						}}
						onClickCapture={(event) => {
							if (!event.shiftKey || !(event.target instanceof Element)) return;
							const control = event.target.closest("button[data-fold-control]");
							const to = Number(control?.closest("article")?.dataset.pageNumber);
							const from = earlierTurns + Math.max(0, folding.activeIndex) + 1;
							if (!to || from === to) return;
							event.preventDefault();
							event.stopPropagation();
							folding.select({ source: "gutter", from, to });
						}}
					>
						<MarkdownCacheContext.Provider value={markdownCache}>
						{folding.rows.map((row, rowIndex) => {
							const index = row.first;
							const page = pages[index];
							const number = earlierTurns + index - leadingFragment + 1;
							const mark = foldMark(folding.drag, number, folding.blocked.has(page.id));
							if (row.folded) {
								return (
									<FoldedTurns key={page.id} row={row} page={page} number={number} mark={mark}
										onToggle={folding.toggleRow} />
								);
							}
							if (page.outline) {
								return <button key={page.id} data-page-id={page.id} data-page-number={number}
									className="clearlooks-btn text-xs" onClick={() => select(number)}>加载第 {number} 轮</button>;
							}
							const height = scroll.placeholderHeight(rowIndex, page.id);
							if (height !== null && folding.drag?.from !== number && !runningPageIds.has(page.id)) {
								return <TurnPlaceholder key={page.id} id={page.id} number={number} height={height} />;
							}
							return (
								<ConversationTurn
									onForkReply={onForkReply} forkBlocked={forkBlocked}
									measure={scroll.measure}
									searchTarget={find.index === index ? find.target : null}
									alignMatch={find.index === index ? find.align : undefined}
									key={page.id}
									page={page}
									number={page.user ? number : undefined}
									index={index}
									mark={mark}
									foldBlocked={folding.blocked.get(page.id)}
									onToggle={folding.toggleRow}
									overrides={overrides}
									isLastPage={showsLatest && index === pages.length - 1}
									onRetryReply={showsLatest && index === pages.length - 1 ? onRetryReply : undefined}
									onRetryPending={index === pages.length - 1 ? setRetryPending : undefined}
									retryBlocked={index === pages.length - 1 ? retryBlocked : undefined}
									previousTime={pages[index - 1]?.user?.message.timestamp}
									replyStart={showsLatest && index === pages.length - 1 ? replyStart : undefined}
									retryAttempt={showsLatest && index === pages.length - 1 ? retryAttempt : undefined}
									streaming={streaming}
									turnStreaming={runningPageIds.has(page.id)}
									liveRunningTools={runningTools.get(page.id) ?? 0}
									cwd={cwd ?? ""}
									toolExecutions={toolExecutions}
									onInspectSubagent={onInspectSubagent}
									renderExtra={renderExtra}
								/>
							);
						})}
						</MarkdownCacheContext.Provider>
					</div>
				</div>
			</div>
			{retryEdge && (
				<button type="button" className="clearlooks-btn absolute bottom-3 left-3 z-10 px-3 py-2 text-xs"
					onClick={() => void loadEdge(retryEdge)}>
					{retryEdge === "before" ? "加载更早对话失败，点击重试" : "加载后续对话失败，点击重试"}
				</button>
			)}
			{pageError && <div role="status" className="absolute bottom-3 left-3 bg-background p-2 text-xs">{pageError}</div>}
			{(reader || scroll.showLatest) && !folding.drag && (
				<button
					type="button"
					aria-label="回到最新消息"
					title="回到最新消息"
					onClick={returnToLatest}
					className={"bg-background text-foreground border-border hover:bg-muted absolute bottom-3 z-10 flex size-8 items-center justify-center rounded-full border shadow-sm " +
						(reader ? "right-3" : "left-1/2 -translate-x-1/2")}
				>
					<ArrowDownIcon className="size-4" />
				</button>
			)}
		</div>
	);
}

// One box per row preserves the scroll, gutter and bookmark index space.
// Its height excludes the adjacent-row gap, shared with mounted articles.
const TurnPlaceholder = memo(function TurnPlaceholder({ id, number, height }: {
	id: string;
	number: number;
	height: number;
}) {
	return <div data-slot="turn-placeholder" data-page-id={id} data-page-number={number}
		aria-hidden="true" style={{ height }} />;
});

function FoldedTurns({ row, page, number, mark, onToggle }: {
	mark: ReturnType<typeof foldMark>;
	row: TurnRow;
	page: TurnPage;
	number: number;
	onToggle: (index: number) => void;
}) {
	const count = row.last - row.first + 1;
	const range = turnRangeLabel(number, number + count - 1);
	const summary = count > 1 ? "已收起 " + count + " 轮" : page.preview || "附件消息";
	const markers = [
		row.failed && (count === 1 ? "回复失败" : "含失败回复"),
		row.steering && "含插话",
		row.attachments && "含附件",
	].filter(Boolean).join(" · ");
	return (
		<article data-slot="folded-turns" data-page-id={page.id} data-page-number={number}
			data-last-number={number + count - 1} data-fold-mark={mark}>
			<button
				type="button"
				aria-expanded={false}
				data-fold-control=""
				aria-label={`展开第 ${range} 轮，${count > 1 ? summary : page.preview}${markers ? "，" + markers : ""}`}
				title={count > 1 ? "展开这组回复" : "展开这一轮"}
				onClick={() => onToggle(row.first)}
			>
				<ChevronRightIcon aria-hidden="true" className="size-4 shrink-0" />
				<span className="fold-number">{range}</span>
				<span className="truncate">{summary}</span>
				{markers && <span className="fold-marker">{markers}</span>}
				<span className="fold-open">展开</span>
			</button>
		</article>
	);
}

type TurnRetry = ReplyRetry & { onRetryPending?: (pending: boolean) => void };

const ConversationTurn = memo(function ConversationTurn({
	cwd,
	onForkReply, forkBlocked,
	measure,
	searchTarget,
	alignMatch,
	onRetryPending,
	onRetryReply,
	retryBlocked,
	retryAttempt,
	replyStart,
	previousTime,
	page,
	number,
	index,
	mark,
	foldBlocked,
	onToggle,
	overrides,
	isLastPage,
	streaming,
	turnStreaming,
	liveRunningTools,
	toolExecutions,
	onInspectSubagent,
	renderExtra,
}: TurnRetry & ReplyBranch & {
	cwd: string;
	replyStart?: number;
	previousTime?: number;
	measure: (node: HTMLElement | null) => void | (() => void);
	searchTarget: SearchTarget | null;
	alignMatch?: (delta: number) => void;
	page: TurnPage;
	number?: number;
	index: number;
	mark: ReturnType<typeof foldMark>;
	foldBlocked?: string;
	onToggle: (index: number) => void;
	overrides: Map<string, PageUserOverride>;
	isLastPage: boolean;
	streaming: boolean;
	turnStreaming: boolean;
	liveRunningTools: number;
	toolExecutions: WebState["toolExecutions"];
	onInspectSubagent?: (scopeId: string) => void;
	renderExtra: (group: ExtraTurnGroup, reveal?: SearchTarget | null) => ReactNode;
}) {
	const { time, duration, thinking, tools } = usePreferences();
	const { root, area, key: stepKey, fallback } = useFindRange(page, searchTarget, alignMatch);
	const attach = useCallback((node: HTMLElement | null) => {
		root.current = node;
		const cleanup = measure(node);
		return () => { root.current = null; if (typeof cleanup === "function") cleanup(); };
	}, [measure, root]);
	// Preserve each section independently when folding or windowing unmounts the turn.
	const [override, updateOverride] = useState(() => overrides.get(page.id));
	const setPaneOpen = useCallback((target: keyof PageUserOverride, open: boolean) => {
		const next = nextPageOverride(overrides.get(page.id), target, open);
		overrides.set(page.id, next);
		updateOverride(next);
	}, [overrides, page.id]);
	useLayoutEffect(() => {
		if (!area || area === "prompt" || area === "excerpt") return;
		setPaneOpen(area === "step" ? "steps" : "body", true);
	}, [area, searchTarget, setPaneOpen]);
	const proc = page.processing;
	const liveHasStreamingStep = Boolean(proc && streaming && proc.hasStreamingStep);
	const hasSteps = Boolean(proc && proc.totalSteps > 0);
	const stepRunning = turnStreaming || liveHasStreamingStep || liveRunningTools > 0;
	const hasBody = Boolean(proc?.body);
	const hasOutputPane = hasBody || page.extras.length > 0;
	const hasOutputError = hasTurnError(page);
	const failed = failedReply(page);
	const outputTone = hasOutputError ? "red" : undefined;
	const waiting =
		streaming &&
		isLastPage &&
		!hasSteps &&
		!hasOutputPane &&
		(proc === null || proc.streaming);
	const hasWorkPane = hasSteps || waiting;
	const showAlongside = (thinking || tools) && proc?.segments.some(segment =>
		segment.steps.some(step => (thinking && step.kind === "thinking") || (tools && step.kind === "tool")));
	const pane = resolvePagePaneState({
		showAlongside,
		hasSteps: hasWorkPane,
		hasOutput: hasOutputPane,
		stepRunning: stepRunning || waiting,
		override,
	});
	const outputPreview = !pane.bodyExpanded && proc?.body
		? proc.body
				.replace(/```[\s\S]*?```/g, " ")
				.replace(/[#*`>_~[\]]+/g, "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 72)
		: "";

	const [tapped, setTapped] = useState<"prompt" | "reply" | null>(null);
	useEffect(() => {
		if (!tapped) return;
		const timer = window.setTimeout(() => setTapped(null), 4000);
		return () => window.clearTimeout(timer);
	}, [tapped]);
	const prompt = page.user ? userMessageText(page.user.message) : "";
	const direct = pane.bodyExpanded && hasBody && !hasOutputError;
	const divider = time && dayDivider(page.user?.message.timestamp, previousTime);
	const answer = proc?.messages.findLast(message => message.role === "assistant");
	const timing = answer?.replyTiming ?? page.user?.message.replyTiming;
	const running = isLastPage && (streaming || Boolean(retryAttempt) || replyStart != null);
	const clock = duration && <ReplyTime timing={running ? undefined : timing} start={running ? replyStart : undefined}
		inline={hasSteps || waiting} />;
	const finished = !running && (timing?.endedAt ?? answer?.timestamp);

	return (
		<article
			ref={attach}
			data-slot="conversation-turn"
			data-current-turn={isLastPage || undefined}
			data-tapped={tapped ?? undefined}
			onClick={event => {
				if (!event.detail || !window.matchMedia("(hover: none)").matches) return;
				const target = event.target;
				if (!(target instanceof Element) || target.closest("button, a, input, textarea, summary, [role=button]") ||
					window.getSelection()?.isCollapsed === false) return;
				const side = target.closest('[data-slot="prompt-row"]') ? "prompt"
					: target.closest('[data-slot="turn-page-section-body"]') ? "reply" : null;
				setTapped(side === tapped ? null : side);
			}}
			data-fold-mark={mark}
			data-page-id={page.id}
			data-page-number={number}
			data-page-steer={page.isSteer ? "true" : "false"}
			data-pane-count={pane.panes}
			data-layout-mode={pane.mode}
			aria-label={number ? `第 ${number} 轮` : "之前的记录"}
			className="flex min-w-0 flex-col"
		>
			{divider && <div className="conversation-date">{divider}</div>}
			{searchTarget?.hit.excerpt && <div data-slot="find-original" className="bg-muted rounded-md p-3 text-sm">
				<div className="text-muted-foreground mb-1 text-xs">原文片段 · 超出预览范围</div>
				<div className="break-all whitespace-pre-wrap">
					{searchTarget.hit.prefix}<mark>{searchTarget.hit.match}</mark>{searchTarget.hit.suffix}
				</div>
			</div>}
			{fallback && <div className="text-muted-foreground break-all text-xs" data-slot="find-excerpt">
				原文匹配 · {fallback.prefix}<mark>{fallback.match}</mark>{fallback.suffix}
			</div>}
			{page.user && (
				<div data-slot="fold-gutter">
					<button
						type="button"
						data-fold-control=""
						aria-expanded={true}
						disabled={Boolean(foldBlocked)}
						title={foldBlocked || `收起第 ${number} 轮 · 长按上下拖动可批量收起`}
						aria-description="长按上下拖动，收起经过的所有轮次。也可以按住 Shift 点击，从当前轮开始收起。"
						aria-label={foldBlocked ? `第 ${number} 轮${foldBlocked}，保持展开` : `收起第 ${number} 轮`}
						onClick={() => onToggle(index)}
					>
						<ChevronDownIcon aria-hidden="true" className="size-4 shrink-0" />
						<span className="fold-number">{number}</span>
					</button>
				</div>
			)}
			{page.user && (
				<div data-slot="prompt-row">
					<section
						data-slot="turn-page-section-user"
						className="clearlooks-frame flex min-w-0 flex-col"
					>
						{page.isSteer ? (
							<div data-tone="orange" className="clearlooks-bar flex items-center gap-1.5 text-xs font-medium">
								<UserIcon className="size-3.5" />
								<span>用户插话</span>
							</div>
						) : (
							<span className="sr-only">用户提问</span>
						)}
						<div data-slot="turn-page-user" className="clearlooks-well min-w-0">
							<UserBlocks message={page.user.message} text={prompt} reveal={area === "prompt" ? searchTarget : null} />
						</div>
					</section>
					<span className="message-actions prompt-actions">
						{prompt && <CopyButton clipboardData={prompt} className="text-muted-foreground hover:text-foreground" />}
						{time && <MessageTime timestamp={page.user.message.timestamp} label="发送时间" />}
					</span>
				</div>
			)}

			{!hasWorkPane && clock}
			{waiting && !hasSteps && (
				<section
					data-slot="processing-steps"
					data-steps-tone="yellow"
					className="clearlooks-frame flex w-full flex-col overflow-clip"
				>
					<div
						data-tone="yellow"
						className="clearlooks-bar bot-surface flex w-full shrink-0 items-center gap-2 border-b px-3.5 py-2 text-sm"
					>
						<Loader2Icon className="text-brand size-4 shrink-0 animate-spin" />
						<span className="herd-shimmer truncate font-medium">正在工作…</span>
						{clock}
					</div>
					<div className="clearlooks-well text-muted-foreground flex items-start gap-2.5 px-4 py-3.5 text-sm">
						<SparklesIcon className="text-brand mt-0.5 size-4 shrink-0 animate-pulse" />
						<span className="herd-shimmer">正在思考与规划…</span>
					</div>
				</section>
			)}

			{proc && hasSteps && (
				<ProcessingSteps
					replyTime={clock}
					findStep={stepKey}
					readingDefaults={Boolean(showAlongside && !stepRunning && override?.steps === undefined)}
					segments={proc.segments}
					totalSteps={proc.totalSteps}
					hasStreamingStep={liveHasStreamingStep}
					runningTools={liveRunningTools}
					turnStreaming={turnStreaming}
					tools={toolExecutions}
					open={pane.stepsExpanded}
					openClassName="shrink-0"
					onOpenChange={open => setPaneOpen("steps", open)}
					onInspectSubagent={onInspectSubagent}
				/>
			)}

			{hasOutputPane && (
				<section
					data-slot="turn-page-section-body"
					data-direct={direct || undefined}
					className="clearlooks-frame flex min-w-0 flex-col overflow-clip"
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
							{!direct ? (
								<button
									type="button"
									aria-expanded={pane.bodyExpanded}
									onClick={() => setPaneOpen("body", !pane.bodyExpanded)}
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
							<span className={direct ? "message-actions reply-actions" : "inline-flex items-center gap-0.5"}>
								{proc && hasBody && (!streaming || proc.bodyFinished) && (<>
									<CopyButton clipboardData={proc.body} className="text-muted-foreground hover:text-foreground" />
									{onForkReply && answer && !running && !failed && !hasOutputError && !answer.streaming &&
										!answer.synthetic && !answer.isError && (!timing || timing.outcome === "completed") && (
										<button type="button" aria-label="从这里创建分支" title={forkBlocked || "从这里创建分支"}
											className="text-muted-foreground hover:text-foreground inline-flex items-center justify-center disabled:opacity-50"
											disabled={Boolean(forkBlocked)} onClick={() => onForkReply(answer.id, answer.timestamp)}>
											<GitBranchIcon aria-hidden="true" className="size-4" />
										</button>
									)}
									{time && finished && <MessageTime timestamp={finished} label="回复时间" />}
								</>)}
								<button
									type="button"
									aria-label={pane.bodyExpanded ? "折叠最终输出" : "展开最终输出"}
									title={pane.bodyExpanded ? "折叠最终输出" : "展开最终输出"}
									aria-expanded={pane.bodyExpanded}
									onClick={() => setPaneOpen("body", !pane.bodyExpanded)}
									className="text-muted-foreground hover:text-foreground hover:bg-accent inline-flex size-7 shrink-0 items-center justify-center rounded-md"
								>
									<ChevronDownIcon
										className={`size-4 shrink-0 transition-transform ${
											pane.bodyExpanded ? "rotate-180" : "rotate-0"
										}`}
									/>
								</button>
							</span>
						</div>
						{pane.bodyExpanded && (
							<div className="clearlooks-well min-w-0 space-y-3 px-4 py-3.5 [--steps-scroll-pad:0.875rem]">
								{proc && hasBody && (
									<div className="max-w-none" data-quotable="">
										<IncremarkMessage streaming={streaming && !proc.bodyFinished}>
											{proc.body}
										</IncremarkMessage>
									</div>
								)}
								{page.extras.map((group) => (
									<div key={group.id} data-find-extra={group.message.id}>
										{renderExtra(group, group.message.id === searchTarget?.hit.id ? searchTarget : null)}
									</div>
								))}
							</div>
						)}
					</div>
				</section>
			)}
			{retryAttempt ? (
				<div role="status" className="text-muted-foreground flex items-center gap-2 px-2 text-sm">
					<Loader2Icon className="size-4 animate-spin" />
					模型请求失败，正在进行第 {retryAttempt} 次自动重试…
				</div>
			) : failed && (!isLastPage || !streaming) ? (
				<ReplyFailure key={failed.id} failed={failed} prompt={page.user?.message}
					onRetryReply={onRetryReply} retryBlocked={retryBlocked} onRetryPending={onRetryPending} />
			) : null}
			{proc && hasSteps && !turnStreaming && (!hasOutputPane || pane.bodyExpanded) && <TurnFileChanges segments={proc.segments} cwd={cwd} />}
		</article>
	);
});

function ReplyFailure({ failed, prompt, onRetryReply, retryBlocked, onRetryPending }: TurnRetry & {
	failed: UiMessage;
	prompt?: UiMessage;
}) {
	const [pending, setPending] = useState<"sending" | "accepted" | null>(null);
	const [notice, setNotice] = useState("");
	const text = retryText(failed, prompt);
	const resend = failed.replyFailure === "empty";
	const run = async () => {
		if (!onRetryReply || !text || pending || retryBlocked) return;
		setNotice("");
		setPending("sending");
		try {
			await onRetryReply(text);
			setPending("accepted");
		} catch (error) {
			setPending(null);
			setNotice(error instanceof Error && error.message === "draft_conflict"
				? "终端有未发送的草稿，请先处理草稿再重试。"
				: describeSubmitError(error).text);
		}
	};
	// Folding unmounts this control. Keep it visible until the retry settles
	// so reopening cannot reset the pending state and submit a second retry.
	const retrying = pending !== null;
	useEffect(() => {
		if (!retrying || !onRetryPending) return;
		onRetryPending(true);
		return () => onRetryPending(false);
	}, [retrying, onRetryPending]);

	// A command receipt means the editor accepted it. Wait for a new
	// turn before unlocking, but recover if the host declines /retry.
	useEffect(() => {
		if (pending !== "accepted") return;
		const timer = window.setTimeout(() => {
			setPending(null);
			setNotice("尚未确认是否开始重试，请先核对会话记录。");
		}, 15000);
		return () => window.clearTimeout(timer);
	}, [pending]);
	return (
		<div data-slot="reply-failure" className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2 py-1 text-sm">
			<div role="alert" className="flex min-w-0 items-start gap-2">
				<CircleAlertIcon className="text-destructive mt-0.5 size-4 shrink-0" />
				<span>{failureLabels[failed.replyFailure ?? "failed"]}</span>
			</div>
			{onRetryReply && text && (
				<button type="button" className="hover:bg-muted inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium disabled:opacity-60"
					disabled={Boolean(pending || retryBlocked)} onClick={run}>
					<RotateCwIcon className={pending ? "size-3.5 animate-spin" : "size-3.5"} />
					{pending ? "正在重试…" : resend ? "重新发送" : "重试"}
				</button>
			)}
			{onRetryReply && (notice || retryBlocked || !text) && (
				<span role="status" className="text-muted-foreground basis-full pl-6 text-xs">
					{notice || retryBlocked || "请核对原消息和附件后手动重发。"}
				</span>
			)}
		</div>
	);
}

export const ConversationView = memo(ConversationViewInner);
