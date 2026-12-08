import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CommandIcon, FileIcon, GitForkIcon, LayersIcon, SparklesIcon } from "lucide-react";
import { ConversationEmptyState } from "@herd/deer-flow-ui/ai-elements/conversation";
import { Message, MessageContent } from "@herd/deer-flow-ui/ai-elements/message";
import { CopyButton } from "@herd/deer-flow-ui/workspace/copy-button";
import { StreamingIndicator } from "@herd/deer-flow-ui/workspace/streaming-indicator";
import { IncremarkMessage } from "./IncremarkMessage";
import { ConversationOutline } from "./ConversationOutline";
import { WindowedScroll } from "./WindowedScroll";
import type { UiMessage, WebState } from "../protocol/types";
import { renderIndexes } from "../protocol/store";
import { buildConversationChapters } from "../lib/conversation-outline";
import {
	buildTurnGroupsResumable,
	canReuseGroups,
	isStepGroupActive,
	resolveHistoryCursor,
	type TurnGroup,
	type TurnGroupCache,
} from "../lib/build-steps";
import { ProcessingSteps } from "./conversation/steps";
import {
	BoundarySummary,
	NeutralMessage,
	OrphanToolResult,
	TerminalRun,
	UserBlocks,
} from "./conversation/content-blocks";

const groupKey = (group: TurnGroup) => group.id;

function ConversationViewInner({
	messages,
	toolExecutions,
	streaming,
	streamRev = 0,
	streamDirtyFrom = 0,
	cwd,
	onLoadHistory,
	onInspectArtifact,
	onInspectSubagent,
	onOpenPalette,
	onOpenWorkbench,
	hasMoreHistory = false,
	historyOldestId = null,
}: {
	messages: WebState["messages"];
	toolExecutions: WebState["toolExecutions"];
	streaming: boolean;
	streamRev?: number;
	streamDirtyFrom?: number;
	cwd?: string | null;
	onLoadHistory?: (before: string) => Promise<boolean>;
	onInspectArtifact?: (path: string) => void;
	onInspectSubagent?: (scopeId: string) => void;
	onOpenPalette?: () => void;
	onOpenWorkbench?: () => void;
	hasMoreHistory?: boolean;
	historyOldestId?: string | null;
}) {
	const [earlierNotice, setEarlierNotice] = useState<string | null>(null);

	useEffect(() => {
		if (!earlierNotice) return;
		const timer = window.setTimeout(() => setEarlierNotice(null), 4000);
		return () => clearTimeout(timer);
	}, [earlierNotice]);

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
	const chapters = useMemo(() => buildConversationChapters(displayGroups), [displayGroups]);
	const lastGroupId = displayGroups[displayGroups.length - 1]?.id;
	const isEmpty = messages.length === 0;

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

	const renderGroup = useCallback(
		(group: TurnGroup) => {
			if (group.kind === "user") {
				return (
					<Message from="user" className="ml-auto w-fit max-w-[82%] gap-1">
						<MessageContent className="rounded-2xl rounded-br-sm border border-brand/20 bg-brand-soft/85 px-4 py-2.5 text-ink shadow-xs">
							<UserBlocks message={group.message} />
						</MessageContent>
					</Message>
				);
			}
			if (group.kind === "processing") {
				const waiting = group.streaming && group.totalSteps === 0 && group.body === "";
				return (
					<div className="flex w-full flex-col gap-3">
						{group.totalSteps > 0 && (
							<ProcessingSteps
								segments={group.segments}
								totalSteps={group.totalSteps}
								hasStreamingStep={group.hasStreamingStep}
								runningTools={group.runningTools}
								bodyFinished={group.bodyFinished}
								turnStreaming={isStepGroupActive({
									isLastGroup: group.id === lastGroupId,
									sessionStreaming: streaming,
									hasBody: Boolean(group.body.trim()),
									runningStepsOrTools: group.hasStreamingStep || group.runningTools > 0,
								})}
								tools={toolExecutions}
								onInspectArtifact={onInspectArtifact}
								onInspectSubagent={onInspectSubagent}
							/>
						)}
						{waiting ? (
							<div className="text-muted-foreground flex items-center gap-2.5 text-sm">
								<SparklesIcon className="text-brand size-4 animate-pulse" />
								<span className="herd-shimmer">正在思考与规划…</span>
								<StreamingIndicator size="sm" />
							</div>
						) : null}
						{group.body ? (
							<Message from="assistant" className="group/msg mr-auto w-fit max-w-[94%] gap-1">
								<MessageContent className="bg-card text-card-foreground border-border w-full rounded-2xl rounded-bl-sm border px-5 py-3.5 shadow-xs">
									<IncremarkMessage streaming={!group.bodyFinished}>
										{group.body}
									</IncremarkMessage>
								</MessageContent>
								{group.bodyFinished && (
									<div className="mt-0.5 flex items-center gap-1 px-1 opacity-0 transition-opacity group-hover/msg:opacity-100 focus-within:opacity-100">
										<CopyButton clipboardData={group.body} className="text-muted-foreground size-7" />
									</div>
								)}
							</Message>
						) : null}
					</div>
				);
			}
			if (group.kind === "terminal") {
				return <TerminalRun message={group.message} />;
			}
			if (group.kind === "boundary") {
				return <BoundarySummary message={group.message} />;
			}
			return renderOther(group.message);
		},
		[lastGroupId, streaming, toolExecutions, renderOther, onInspectArtifact, onInspectSubagent],
	);

	return (
		<WindowedScroll
			items={displayGroups}
			stablePrefix={groups === displayGroups ? groupCache.current?.cache.sealed : undefined}
			getKey={groupKey}
			renderItem={renderGroup}
			className="min-h-0 flex-1"
			contentClassName={
				isEmpty
					? "mx-auto w-full max-w-[var(--chat-max-w)] px-4"
					: "mx-auto w-full max-w-[var(--chat-max-w)] space-y-5 px-4 pb-12 pt-3"
			}
			running={streaming}
			runningTail={100000}
			page={100000}
			autoFollow
			canLoadEarlier={Boolean(hasMoreHistory)}
			overlay={<ConversationOutline chapters={chapters} />}
			empty={
				isEmpty ? (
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
							cwd
								? `当前项目：${cwd}`
								: "借力 DeerFlow 组件体系构建的实时工作台。Enter 发送，Shift+Enter 换行，支持粘贴截图。"
						}
					>
						<div className="mt-4 flex flex-wrap justify-center gap-2 text-xs">
							{onOpenPalette && (
								<button
									type="button"
									onClick={onOpenPalette}
									className="bg-card hover:bg-accent inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 transition-colors"
								>
									<CommandIcon className="text-brand size-3.5" />
									<span>命令面板</span>
									<kbd className="text-muted-foreground font-mono text-[10px]">⌘K</kbd>
								</button>
							)}
							{onOpenWorkbench && (
								<button
									type="button"
									onClick={onOpenWorkbench}
									className="bg-card hover:bg-accent inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 transition-colors"
								>
									<LayersIcon className="text-brand size-3.5" />
									<span>产物与子会话工作台</span>
									<kbd className="text-muted-foreground font-mono text-[10px]">⌘.</kbd>
								</button>
							)}
							<span className="bg-muted/60 text-muted-foreground inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5">
								<GitForkIcon className="size-3.5" />
								<span>支持异步 QA 独立子会话实时检视</span>
							</span>
						</div>
					</ConversationEmptyState>
				) : displayGroups.length === 0 ? (
					<div className="text-muted-foreground flex items-center gap-2 px-1 py-6 text-sm">
						<SparklesIcon className="size-4 animate-pulse" />
						{streaming ? "正在生成…" : "正在准备会话…"}
					</div>
				) : undefined
			}
			footer={
				earlierNotice ? (
					<div className="text-muted-foreground border-t px-4 py-1.5 text-center text-xs">
						{earlierNotice}
					</div>
				) : null
			}
			onNeedEarlier={async () => {
				const before = resolveHistoryCursor(historyOldestId, messages);
				if (!before || !onLoadHistory) return false;
				const loaded = await onLoadHistory(before);
				if (loaded) setEarlierNotice("已加载更早消息，继续上滚查看");
				return loaded;
			}}
		/>
	);
}

export const ConversationView = memo(
	ConversationViewInner,
	(previous, next) =>
		previous.messages === next.messages &&
		previous.streamRev === next.streamRev &&
		previous.streamDirtyFrom === next.streamDirtyFrom &&
		previous.toolExecutions === next.toolExecutions &&
		previous.streaming === next.streaming &&
		previous.cwd === next.cwd &&
		previous.onLoadHistory === next.onLoadHistory &&
		previous.onInspectArtifact === next.onInspectArtifact &&
		previous.onInspectSubagent === next.onInspectSubagent &&
		previous.onOpenPalette === next.onOpenPalette &&
		previous.onOpenWorkbench === next.onOpenWorkbench &&
		previous.hasMoreHistory === next.hasMoreHistory &&
		previous.historyOldestId === next.historyOldestId,
);
