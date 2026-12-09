import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { BundledLanguage } from "shiki";
import {
	ActivityIcon,
	BanIcon,
	BrainIcon,
	CheckCircle2Icon,
	ChevronRightIcon,
	CpuIcon,
	FileCode2Icon,
	FileDiffIcon,
	GitForkIcon,
	LayersIcon,
	Loader2Icon,
	RefreshCwIcon,
	SearchIcon,
	SparklesIcon,
	TerminalSquareIcon,
	XCircleIcon,
	XIcon,
} from "lucide-react";
import {
	Artifact,
	ArtifactActions,
	ArtifactClose,
	ArtifactContent,
	ArtifactDescription,
	ArtifactHeader,
	ArtifactTitle,
} from "@herd/deer-flow-ui/ai-elements/artifact";
import { CodeBlock, CodeBlockCopyButton } from "@herd/deer-flow-ui/ai-elements/code-block";
import { Task, TaskContent, TaskTrigger } from "@herd/deer-flow-ui/ai-elements/task";
import { Badge } from "@herd/deer-flow-ui/ui/badge";
import { Button } from "@herd/deer-flow-ui/ui/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@herd/deer-flow-ui/ui/collapsible";
import { Input } from "@herd/deer-flow-ui/ui/input";
import { ScrollArea } from "@herd/deer-flow-ui/ui/scroll-area";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "@herd/deer-flow-ui/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@herd/deer-flow-ui/ui/tabs";
import { CopyButton } from "@herd/deer-flow-ui/workspace/copy-button";
import { FileTypeIcon } from "@herd/deer-flow-ui/workspace/file-type-icon";
import { StreamingIndicator } from "@herd/deer-flow-ui/workspace/streaming-indicator";
import {
	basename,
	languageFor,
	lineDiff,
	mergeToolBlock,
} from "../protocol/tool-view";
import type {
	ArtifactItem,
	OverlaySummary,
	SubagentRun,
	SubagentTranscriptResponse,
	SurfaceDocument,
	TelemetryState,
	UiMessage,
} from "../protocol/types";
import {
	DEFAULT_WORKBENCH_WIDTH,
	clampWorkbenchWidth,
	filterArtifacts,
	findSubagentRun,
	isChangedArtifact,
	type ArtifactFilterKind,
	type WorkbenchTab,
} from "../lib/workbench";
import { DiffView } from "./tool/DiffView";
import { IncremarkMessage } from "./IncremarkMessage";
import { TelemetryPane } from "./TelemetryPane";
import { ToolStepCard } from "./ToolStepCard";
import { TuiSurfacePanel } from "./TuiSurfaceOverlay";
import type { SurfaceAction } from "./tui-surface/node-view";

const WORKBENCH_WIDTH_KEY = "herd.omp-ui.workbench-width";
const RUNNING_POLL_MS = 2500;

function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0s";
	if (ms < 1000) return `${ms}ms`;
	const sec = ms / 1000;
	return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
}

function formatTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "";
	if (tokens < 1000) return `${Math.floor(tokens)} tok`;
	return `${(tokens / 1000).toFixed(1)}k tok`;
}

function readStoredWidth(): number {
	const viewport = typeof window !== "undefined" ? window.innerWidth : 1440;
	try {
		const raw = window.localStorage.getItem(WORKBENCH_WIDTH_KEY);
		if (raw) {
			const parsed = Number(raw);
			if (Number.isFinite(parsed) && parsed > 0) {
				return clampWorkbenchWidth(parsed, viewport);
			}
		}
	} catch {
		// Ignore storage restrictions.
	}
	return clampWorkbenchWidth(DEFAULT_WORKBENCH_WIDTH, viewport);
}

function persistWidth(width: number): void {
	try {
		window.localStorage.setItem(WORKBENCH_WIDTH_KEY, String(Math.round(width)));
	} catch {
		// Ignore storage restrictions.
	}
}

function ArtifactsPane({
	artifacts,
	selectedPath,
	onSelectPath,
	onClose,
}: {
	artifacts: ArtifactItem[];
	selectedPath: string | null;
	onSelectPath: (path: string) => void;
	onClose: () => void;
}) {
	const [viewMode, setViewMode] = useState<"content" | "diff">("diff");
	const [filter, setFilter] = useState<ArtifactFilterKind>("all");
	const [query, setQuery] = useState("");

	const counts = useMemo(() => {
		let changed = 0;
		for (const item of artifacts) {
			if (isChangedArtifact(item)) changed += 1;
		}
		return {
			all: artifacts.length,
			changed,
			read: artifacts.length - changed,
		};
	}, [artifacts]);

	const visibleArtifacts = useMemo(
		() => filterArtifacts(artifacts, { filter, query }),
		[artifacts, filter, query],
	);

	const active = useMemo(() => {
		if (!visibleArtifacts.length) return null;
		if (selectedPath) {
			const hit = visibleArtifacts.find(
				(item) => item.path === selectedPath || item.id === selectedPath,
			);
			if (hit) return hit;
		}
		return visibleArtifacts[visibleArtifacts.length - 1] ?? null;
	}, [visibleArtifacts, selectedPath]);

	const hasDiff = Boolean(active?.kind === "edit" && typeof active.previous === "string");
	const effectiveMode = hasDiff ? viewMode : "content";
	const diffView = useMemo(() => {
		if (!active || !hasDiff) return null;
		const oldText = active.previous ?? "";
		const newText = active.content ?? "";
		return {
			id: active.id,
			name: "edit",
			kind: "edit" as const,
			status: "completed" as const,
			isError: Boolean(active.isError),
			title: active.path ?? active.name ?? "edit",
			path: active.path,
			language: active.language ?? languageFor(active.path),
			oldText,
			newText,
			diff: lineDiff(oldText, newText),
		};
	}, [active, hasDiff]);

	if (!artifacts.length) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
				<FileCode2Icon className="text-muted-foreground/40 size-9" />
				<p className="text-sm font-medium">暂无文件产物</p>
				<p className="text-muted-foreground max-w-xs text-xs">
					会话中执行 read、write 或 edit 后，文件代码与大屏行级 Diff 会实时汇总在此。
				</p>
			</div>
		);
	}

	const filterOptions: Array<{ key: ArtifactFilterKind; label: string; count: number }> = [
		{ key: "all", label: "全部", count: counts.all },
		{ key: "changed", label: "改动", count: counts.changed },
		{ key: "read", label: "读取", count: counts.read },
	];

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="space-y-2 border-b px-3 py-2">
				<div className="flex items-center gap-1.5">
					<div className="flex items-center gap-1">
						{filterOptions.map((option) => {
							const activeFilter = filter === option.key;
							return (
								<button
									key={option.key}
									type="button"
									onClick={() => setFilter(option.key)}
									className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
										activeFilter
											? "border-brand bg-accent text-accent-foreground font-medium"
											: "border-border text-muted-foreground hover:bg-muted hover:text-foreground"
									}`}
								>
									<span>{option.label}</span>
									<span className="font-mono text-[10px] opacity-75">{option.count}</span>
								</button>
							);
						})}
					</div>
					<div className="relative ml-auto min-w-[7rem] flex-1">
						<SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2" />
						<Input
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							placeholder="过滤路径…"
							aria-label="过滤文件产物路径"
							className="h-7 pr-6 pl-6 text-[11px]"
						/>
						{query && (
							<button
								type="button"
								aria-label="清除搜索"
								onClick={() => setQuery("")}
								className="text-muted-foreground hover:text-foreground absolute top-1/2 right-1.5 -translate-y-1/2"
							>
								<XIcon className="size-3" />
							</button>
						)}
					</div>
				</div>

				{visibleArtifacts.length > 0 && (
					<div className="flex gap-1.5 overflow-x-auto pb-0.5">
						{visibleArtifacts.map((item) => {
							const path = item.path ?? item.name ?? item.id;
							const selected = item === active;
							return (
								<button
									key={item.id || path}
									type="button"
									onClick={() => onSelectPath(path)}
									title={path}
									className={`inline-flex max-w-[13rem] shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-xs transition-colors ${
										selected
											? "border-brand bg-accent text-accent-foreground font-medium"
											: "border-border bg-card/60 text-muted-foreground hover:bg-muted hover:text-foreground"
									}`}
								>
									<FileTypeIcon filename={basename(path)} compact className="size-4 rounded" />
									<span className="truncate font-mono text-[11px]">{basename(path)}</span>
									{item.kind && (
										<span className="text-muted-foreground/70 text-[10px]">{item.kind}</span>
									)}
								</button>
							);
						})}
					</div>
				)}
			</div>

			{!active ? (
				<div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
					<SearchIcon className="text-muted-foreground/40 size-8" />
					<p className="text-sm font-medium">没有匹配的文件产物</p>
					<Button
						type="button"
						size="sm"
						variant="outline"
						className="h-7 text-xs"
						onClick={() => {
							setFilter("all");
							setQuery("");
						}}
					>
						重置筛选
					</Button>
				</div>
			) : (
				<div className="min-h-0 flex-1 p-3">
					<Artifact className="h-full border shadow-xs">
						<ArtifactHeader className="gap-2 px-3 py-2">
							<div className="flex min-w-0 flex-1 items-center gap-2">
								<FileTypeIcon
									filename={basename(active.path ?? active.name ?? active.id)}
									compact
								/>
								<div className="min-w-0 flex-1">
									<ArtifactTitle className="truncate font-mono text-xs">
										{basename(active.path ?? active.name ?? active.id)}
									</ArtifactTitle>
									<ArtifactDescription className="truncate font-mono text-[10px]">
										{active.path ?? active.name ?? active.id}
									</ArtifactDescription>
								</div>
							</div>
							<ArtifactActions>
								{hasDiff && (
									<Button
										type="button"
										size="sm"
										variant="outline"
										className="h-7 gap-1 px-2 text-[11px]"
										onClick={() => setViewMode((m) => (m === "diff" ? "content" : "diff"))}
									>
										{effectiveMode === "diff" ? (
											<>
												<FileCode2Icon className="size-3" /> 原文
											</>
										) : (
											<>
												<FileDiffIcon className="size-3" /> Diff
											</>
										)}
									</Button>
								)}
								<CopyButton clipboardData={active.content ?? ""} />
								<ArtifactClose onClick={onClose} />
							</ArtifactActions>
						</ArtifactHeader>
						<ArtifactContent className="p-3">
							{effectiveMode === "diff" && diffView ? (
								<DiffView view={diffView} />
							) : active.content ? (
								<CodeBlock
									code={active.content}
									language={
										(active.language ||
											languageFor(active.path ?? active.name ?? active.id)) as BundledLanguage
									}
									className="max-h-none"
								>
									<CodeBlockCopyButton className="size-7" />
								</CodeBlock>
							) : (
								<p className="text-muted-foreground text-xs">暂无可预览内容。</p>
							)}
						</ArtifactContent>
					</Artifact>
				</div>
			)}
		</div>
	);
}

function WorkerStatusBadge({ status }: { status: SubagentRun["status"] }) {
	if (status === "running") {
		return (
			<Badge
				variant="secondary"
				className="gap-1 bg-sky-500/15 text-[10px] text-sky-600 dark:text-sky-300"
			>
				<Loader2Icon className="size-2.5 animate-spin" /> 运行中
			</Badge>
		);
	}
	if (status === "completed") {
		return (
			<Badge
				variant="secondary"
				className="gap-1 bg-emerald-500/15 text-[10px] text-emerald-700 dark:text-emerald-300"
			>
				<CheckCircle2Icon className="size-2.5" /> 已完成
			</Badge>
		);
	}
	if (status === "aborted") {
		return (
			<Badge variant="outline" className="gap-1 text-[10px]">
				<BanIcon className="size-2.5" /> 已中止
			</Badge>
		);
	}
	return (
		<Badge variant="destructive" className="gap-1 text-[10px]">
			<XCircleIcon className="size-2.5" /> 失败
		</Badge>
	);
}

function SubagentThinkingBlock({ text }: { text: string }) {
	const [open, setOpen] = useState(false);
	const trimmed = text.trim();
	if (!trimmed) return null;
	return (
		<Collapsible open={open} onOpenChange={setOpen} className="bg-muted/35 rounded-lg border">
			<CollapsibleTrigger asChild>
				<button
					type="button"
					className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[11px] transition-colors"
				>
					<ChevronRightIcon
						className={`size-3 shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
					/>
					<BrainIcon className="size-3 shrink-0" />
					<span className="font-medium">推理过程</span>
					<span className="ml-auto font-mono text-[10px] opacity-75">{trimmed.length} 字</span>
				</button>
			</CollapsibleTrigger>
			<CollapsibleContent>
				<div className="text-muted-foreground border-t px-2.5 py-2 text-[11px] leading-relaxed whitespace-pre-wrap">
					{trimmed}
				</div>
			</CollapsibleContent>
		</Collapsible>
	);
}

function SubagentMessageCard({
	message,
	attachedToolIds,
	onInspectArtifact,
}: {
	message: UiMessage;
	attachedToolIds: ReadonlySet<string>;
	onInspectArtifact?: (path: string) => void;
}) {
	if (
		message.role === "toolResult" &&
		message.toolCallId &&
		attachedToolIds.has(message.toolCallId)
	) {
		return null;
	}

	const blocks = Array.isArray(message.blocks) ? message.blocks : [];
	const hasBlocks = blocks.length > 0;
	const fallbackText = typeof message.text === "string" ? message.text.trim() : "";

	if (!hasBlocks && !fallbackText) return null;

	const isAssistant = message.role === "assistant";
	const roleLabel =
		message.role === "assistant"
			? "QA 助手"
			: message.role === "user"
				? "任务指令"
				: message.role;

	return (
		<div
			className={`space-y-2 rounded-xl border px-3 py-2.5 text-xs ${
				isAssistant ? "bg-card" : "bg-muted/35"
			}`}
		>
			<div className="text-muted-foreground flex items-center gap-1.5 font-mono text-[10px]">
				<Badge variant="outline" className="text-[9px]">
					{roleLabel}
				</Badge>
				{message.toolName && <span>{message.toolName}</span>}
			</div>

			{hasBlocks ? (
				<div className="space-y-2">
					{blocks.map((block, idx) => {
						if (block.type === "thinking") {
							return <SubagentThinkingBlock key={`th-${idx}`} text={block.text} />;
						}
						if (block.type === "toolCall" || block.type === "tool") {
							const toolExec = mergeToolBlock(block, undefined);
							return (
								<ToolStepCard
									key={`tl-${toolExec.id || idx}`}
									tool={toolExec}
									onInspectArtifact={onInspectArtifact}
								/>
							);
						}
						if (block.type === "text" && block.text.trim()) {
							return isAssistant ? (
								<IncremarkMessage key={`tx-${idx}`}>{block.text}</IncremarkMessage>
							) : (
								<pre
									key={`tx-${idx}`}
									className="max-h-48 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-words"
								>
									{block.text}
								</pre>
							);
						}
						return null;
					})}
				</div>
			) : isAssistant ? (
				<IncremarkMessage>{fallbackText}</IncremarkMessage>
			) : (
				<pre className="max-h-48 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-words">
					{fallbackText}
				</pre>
			)}
		</div>
	);
}

function extractFinalReport(messages: readonly UiMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg.role !== "assistant") continue;
		const fromBlocks = (msg.blocks ?? [])
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map((b) => b.text.trim())
			.filter(Boolean)
			.join("\n\n");
		const text = fromBlocks || msg.text?.trim() || "";
		if (text) return text;
	}
	return "";
}

function WorkersPane({
	subagents,
	selectedId,
	isTabActive,
	onSelectId,
	onInspectArtifact,
	onFetchTranscript,
}: {
	subagents: SubagentRun[];
	selectedId: string | null;
	isTabActive: boolean;
	onSelectId: (id: string) => void;
	onInspectArtifact?: (path: string) => void;
	onFetchTranscript: (file: string) => Promise<SubagentTranscriptResponse>;
}) {
	const active = useMemo(
		() => findSubagentRun(subagents, selectedId),
		[subagents, selectedId],
	);

	const [transcript, setTranscript] = useState<SubagentTranscriptResponse | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const requestSeqRef = useRef(0);

	const loadTranscript = useCallback(
		async (file: string, { silent = false }: { silent?: boolean } = {}) => {
			const seq = ++requestSeqRef.current;
			if (!silent) setLoading(true);
			setError(null);
			try {
				const data = await onFetchTranscript(file);
				if (requestSeqRef.current === seq) {
					setTranscript(data);
				}
			} catch (err) {
				if (requestSeqRef.current === seq && !silent) {
					setTranscript(null);
					setError(err instanceof Error ? err.message : "加载子会话记录失败");
				}
			} finally {
				if (requestSeqRef.current === seq && !silent) {
					setLoading(false);
				}
			}
		},
		[onFetchTranscript],
	);

	useEffect(() => {
		if (!active?.sessionFile) {
			setTranscript(null);
			setError(null);
			return;
		}
		void loadTranscript(active.sessionFile);
	}, [active?.id, active?.sessionFile, active?.status, active?.toolCount, loadTranscript]);

	// Live auto-refresh while inspecting an actively running sub-session.
	useEffect(() => {
		if (!isTabActive || active?.status !== "running" || !active.sessionFile) return;
		const file = active.sessionFile;
		const timer = window.setInterval(() => {
			if (typeof document !== "undefined" && document.hidden) return;
			void loadTranscript(file, { silent: true });
		}, RUNNING_POLL_MS);
		return () => window.clearInterval(timer);
	}, [isTabActive, active?.status, active?.sessionFile, loadTranscript]);

	const attachedToolIds = useMemo(() => {
		const ids = new Set<string>();
		for (const msg of transcript?.messages ?? []) {
			for (const block of msg.blocks ?? []) {
				if (block.type === "toolCall" && block.id) ids.add(block.id);
				else if (block.type === "tool" && block.toolCallId) ids.add(block.toolCallId);
			}
		}
		return ids;
	}, [transcript?.messages]);

	const finalReport = useMemo(
		() => (transcript ? extractFinalReport(transcript.messages) : ""),
		[transcript],
	);

	if (!subagents.length || !active) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
				<GitForkIcon className="text-muted-foreground/40 size-9" />
				<p className="text-sm font-medium">暂无并发子会话</p>
				<p className="text-muted-foreground max-w-xs text-xs">
					当 Steward 派发异步 QA sub-session 或重开历史会话时，实时进度与完整独立子会话轨迹将呈现于此。
				</p>
			</div>
		);
	}

	const activeTokenLabel = formatTokens(active.tokens);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="max-h-48 space-y-1.5 overflow-y-auto border-b p-3">
				{subagents.map((run) => {
					const selected = run.id === active.id;
					const tok = formatTokens(run.tokens);
					return (
						<button
							key={run.id}
							type="button"
							onClick={() => onSelectId(run.id)}
							className={`flex w-full items-start gap-2 rounded-xl border px-3 py-2 text-left transition-colors ${
								selected
									? "border-brand bg-accent/80 shadow-xs"
									: "border-border bg-card/70 hover:bg-muted/60"
							}`}
						>
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-1.5">
									<span className="truncate font-mono text-xs font-semibold">{run.id}</span>
									<Badge variant="outline" className="text-[10px]">
										{run.agent}
									</Badge>
									{run.model && (
										<Badge variant="secondary" className="max-w-[9rem] truncate font-mono text-[10px]">
											{run.model}
										</Badge>
									)}
									<span className="ml-auto shrink-0">
										<WorkerStatusBadge status={run.status} />
									</span>
								</div>
								<p className="text-muted-foreground mt-1 line-clamp-1 text-xs">
									{run.task || run.description}
								</p>
								<div className="text-muted-foreground/80 mt-1 flex flex-wrap items-center gap-2 font-mono text-[10px]">
									{run.currentTool && run.status === "running" && (
										<span className="inline-flex items-center gap-1 text-sky-600 dark:text-sky-300">
											<CpuIcon className="size-3" /> {run.currentTool}
										</span>
									)}
									<span>{run.toolCount} 工具</span>
									{tok && <span>{tok}</span>}
									<span>{formatDuration(run.durationMs)}</span>
								</div>
							</div>
						</button>
					);
				})}
			</div>

			<ScrollArea className="min-h-0 flex-1">
				<div className="space-y-3 p-3">
					<Task defaultOpen className="bg-card rounded-xl border p-3">
						<TaskTrigger title={active.id}>
							<div className="flex w-full cursor-pointer items-center gap-2 text-xs">
								<GitForkIcon className="text-brand size-3.5 shrink-0" />
								<span className="font-mono font-semibold">{active.id}</span>
								{active.status === "running" && <StreamingIndicator size="sm" />}
								<span className="ml-auto flex items-center gap-1">
									{finalReport && (
										<span onClick={(event) => event.stopPropagation()}>
											<CopyButton clipboardData={finalReport} className="size-6" />
										</span>
									)}
									{active.sessionFile && (
										<Button
											type="button"
											size="icon"
											variant="ghost"
											className="size-6"
											aria-label="刷新子会话轨迹"
											onClick={(event) => {
												event.stopPropagation();
												if (active.sessionFile) void loadTranscript(active.sessionFile);
											}}
										>
											<RefreshCwIcon className={`size-3 ${loading ? "animate-spin" : ""}`} />
										</Button>
									)}
								</span>
							</div>
						</TaskTrigger>
						<TaskContent className="space-y-2">
							{active.task && (
								<p className="text-muted-foreground text-xs whitespace-pre-wrap">{active.task}</p>
							)}
							<div className="text-muted-foreground flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
								{active.model && (
									<Badge variant="secondary" className="text-[10px]">
										{active.model}
									</Badge>
								)}
								<Badge variant="outline" className="text-[10px]">
									{active.toolCount} 工具调用
								</Badge>
								{activeTokenLabel && (
									<Badge variant="outline" className="text-[10px]">
										{activeTokenLabel}
									</Badge>
								)}
								<Badge variant="outline" className="text-[10px]">
									{formatDuration(active.durationMs)}
								</Badge>
							</div>
							{active.recentTools && active.recentTools.length > 0 && (
								<div className="flex flex-wrap items-center gap-1">
									{active.recentTools.map((tool, idx) => (
										<span
											key={`${tool.name}-${idx}`}
											className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] ${
												tool.status === "running"
													? "border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-300"
													: tool.status === "failed"
														? "border-destructive/40 bg-destructive/10 text-destructive"
														: "border-border bg-muted/45 text-muted-foreground"
											}`}
										>
											<span
												className={`size-1.5 rounded-full ${
													tool.status === "running"
														? "animate-pulse bg-sky-500"
														: tool.status === "failed"
															? "bg-destructive"
															: "bg-emerald-500"
												}`}
											/>
											{tool.name}
										</span>
									))}
								</div>
							)}
							{transcript?.lazyPrefixInherited && (
								<div className="bg-brand-soft/80 text-foreground flex items-center gap-1.5 rounded-lg border border-brand/20 px-2.5 py-1.5 text-[11px]">
									<SparklesIcon className="text-brand size-3.5 shrink-0" />
									<span>独立子会话 · 懒前缀继承自父分叉点（零复制）</span>
								</div>
							)}
						</TaskContent>
					</Task>

					{error && (
						<p className="bg-destructive/10 text-destructive rounded-lg px-3 py-2 text-xs">
							{error}
						</p>
					)}

					{!active.sessionFile && (
						<p className="text-muted-foreground px-1 text-xs">
							此子会话运行在内存中（--no-session），无磁盘 JSONL 轨迹文件。
						</p>
					)}

					{loading && !transcript && (
						<div className="text-muted-foreground flex items-center gap-2 py-4 text-xs">
							<Loader2Icon className="size-3.5 animate-spin" />
							正在读取独立子会话轨迹…
						</div>
					)}

					{transcript && transcript.messages.length === 0 && (
						<p className="text-muted-foreground px-1 text-xs">子会话尚无落盘消息。</p>
					)}

					{transcript && transcript.messages.length > 0 && (
						<div className="space-y-2.5">
							{transcript.messages.map((message) => (
								<SubagentMessageCard
									key={message.id}
									message={message}
									attachedToolIds={attachedToolIds}
									onInspectArtifact={onInspectArtifact}
								/>
							))}
						</div>
					)}
				</div>
			</ScrollArea>
		</div>
	);
}

function WorkbenchInner({
	tab,
	onTabChange,
	artifacts,
	selectedArtifactPath,
	onSelectArtifactPath,
	subagents,
	selectedSubagentId,
	onSelectSubagentId,
	onInspectArtifact,
	onFetchSubagentTranscript,
	surface,
	overlays,
	fences,
	telemetry,
	canUseTuiSurface,
	onSurfaceEvent,
	onSurfaceKeys,
	onClose,
}: {
	tab: WorkbenchTab;
	onTabChange: (tab: WorkbenchTab) => void;
	artifacts: ArtifactItem[];
	selectedArtifactPath: string | null;
	onSelectArtifactPath: (path: string) => void;
	subagents: SubagentRun[];
	selectedSubagentId: string | null;
	onSelectSubagentId: (id: string) => void;
	onInspectArtifact?: (path: string) => void;
	onFetchSubagentTranscript: (file: string) => Promise<SubagentTranscriptResponse>;
	surface: SurfaceDocument;
	overlays: OverlaySummary[];
	fences?: Record<string, unknown> | null;
	telemetry: TelemetryState;
	canUseTuiSurface: boolean;
	onSurfaceEvent: SurfaceAction;
	onSurfaceKeys: (data: string) => void;
	onClose: () => void;
}) {
	const runningCount = subagents.filter((item) => item.status === "running").length;
	const prefixBreaks = telemetry.prefix.breakCount;
	return (
		<div className="bg-sidebar flex h-full min-h-0 flex-col">
			<div className="flex items-center gap-2 border-b px-3 py-2">
				<LayersIcon className="text-brand size-4 shrink-0" />
				<span className="text-xs font-semibold tracking-tight">工作台</span>
				<span className="text-muted-foreground/70 ml-auto hidden font-mono text-[10px] sm:inline">
					⌘.
				</span>
				<ArtifactClose onClick={onClose} className="size-7" />
			</div>
			<Tabs
				value={tab}
				onValueChange={(value) => onTabChange(value as WorkbenchTab)}
				className="flex min-h-0 flex-1 flex-col gap-0"
			>
				<TabsList className="mx-3 mt-2 grid w-auto grid-cols-4">
					<TabsTrigger value="artifacts" className="gap-1 text-xs">
						<FileCode2Icon className="size-3.5" />
						<span>产物</span>
						{artifacts.length > 0 && (
							<Badge variant="secondary" className="h-4 px-1 text-[10px]">
								{artifacts.length}
							</Badge>
						)}
					</TabsTrigger>
					<TabsTrigger value="workers" className="gap-1 text-xs">
						<GitForkIcon className="size-3.5" />
						<span>子会话</span>
						{subagents.length > 0 && (
							<Badge
								variant="secondary"
								className={`h-4 px-1 text-[10px] ${
									runningCount > 0 ? "bg-sky-500/20 text-sky-600 dark:text-sky-300" : ""
								}`}
							>
								{runningCount > 0 ? `${runningCount}/${subagents.length}` : subagents.length}
							</Badge>
						)}
					</TabsTrigger>
					<TabsTrigger value="telemetry" className="gap-1 text-xs">
						<ActivityIcon className="size-3.5" />
						<span>诊断</span>
						{prefixBreaks > 0 && (
							<Badge
								variant="secondary"
								className="bg-destructive/15 text-destructive h-4 px-1 text-[10px]"
							>
								{prefixBreaks}
							</Badge>
						)}
					</TabsTrigger>
					<TabsTrigger value="surface" className="gap-1 text-xs" disabled={!canUseTuiSurface}>
						<TerminalSquareIcon className="size-3.5" />
						<span>TUI</span>
						{overlays.length > 0 && (
							<Badge variant="secondary" className="h-4 bg-amber-500/20 px-1 text-[10px]">
								{overlays.length}
							</Badge>
						)}
					</TabsTrigger>
				</TabsList>

				<TabsContent value="artifacts" className="m-0 flex min-h-0 flex-1 flex-col">
					<ArtifactsPane
						artifacts={artifacts}
						selectedPath={selectedArtifactPath}
						onSelectPath={onSelectArtifactPath}
						onClose={onClose}
					/>
				</TabsContent>
				<TabsContent value="workers" className="m-0 flex min-h-0 flex-1 flex-col">
					<WorkersPane
						subagents={subagents}
						selectedId={selectedSubagentId}
						isTabActive={tab === "workers"}
						onSelectId={onSelectSubagentId}
						onInspectArtifact={onInspectArtifact}
						onFetchTranscript={onFetchSubagentTranscript}
					/>
				</TabsContent>
				<TabsContent value="telemetry" className="m-0 flex min-h-0 flex-1 flex-col">
					<TelemetryPane telemetry={telemetry} />
				</TabsContent>
				<TabsContent value="surface" className="m-0 flex min-h-0 flex-1 flex-col">
					<TuiSurfacePanel
						surface={surface}
						overlays={overlays}
						fences={fences}
						onEvent={onSurfaceEvent}
						onKeys={onSurfaceKeys}
					/>
				</TabsContent>
			</Tabs>
		</div>
	);
}

const DESKTOP_MEDIA = "(min-width: 1024px)";

function subscribeDesktop(callback: () => void) {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
		return () => {};
	}
	const query = window.matchMedia(DESKTOP_MEDIA);
	query.addEventListener("change", callback);
	return () => query.removeEventListener("change", callback);
}

function readIsDesktop(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
	return window.matchMedia(DESKTOP_MEDIA).matches;
}

export function WorkbenchDrawer(props: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	tab: WorkbenchTab;
	onTabChange: (tab: WorkbenchTab) => void;
	artifacts: ArtifactItem[];
	selectedArtifactPath: string | null;
	onSelectArtifactPath: (path: string) => void;
	subagents: SubagentRun[];
	selectedSubagentId: string | null;
	onSelectSubagentId: (id: string) => void;
	onInspectArtifact?: (path: string) => void;
	onFetchSubagentTranscript: (file: string) => Promise<SubagentTranscriptResponse>;
	surface: SurfaceDocument;
	overlays: OverlaySummary[];
	fences?: Record<string, unknown> | null;
	telemetry: TelemetryState;
	canUseTuiSurface: boolean;
	onSurfaceEvent: SurfaceAction;
	onSurfaceKeys: (data: string) => void;
}) {
	const isDesktop = useSyncExternalStore(subscribeDesktop, readIsDesktop, () => true);
	const [width, setWidth] = useState<number>(() => readStoredWidth());
	const [dragging, setDragging] = useState(false);

	useEffect(() => {
		const onResize = () => {
			setWidth((current) => clampWorkbenchWidth(current, window.innerWidth));
		};
		window.addEventListener("resize", onResize);
		return () => window.removeEventListener("resize", onResize);
	}, []);

	const startResize = useCallback(
		(event: React.PointerEvent<HTMLDivElement>) => {
			event.preventDefault();
			const startX = event.clientX;
			const startWidth = width;
			let latestWidth = startWidth;
			setDragging(true);

			const onMove = (moveEvent: PointerEvent) => {
				latestWidth = clampWorkbenchWidth(
					startWidth + (startX - moveEvent.clientX),
					window.innerWidth,
				);
				setWidth(latestWidth);
			};

			const onUp = () => {
				setDragging(false);
				persistWidth(latestWidth);
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
			};

			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onUp);
		},
		[width],
	);

	const resetWidth = useCallback(() => {
		const next = clampWorkbenchWidth(DEFAULT_WORKBENCH_WIDTH, window.innerWidth);
		setWidth(next);
		persistWidth(next);
	}, []);

	if (!props.open) return null;

	// Radix Sheet portals into document.body, so CSS `lg:hidden` cannot hide it on desktop.
	// Render exactly one layout (docked resizable panel on desktop, slide-over sheet on narrow viewports).
	if (isDesktop) {
		return (
			<aside
				style={{ width: `${width}px` }}
				className="bg-sidebar relative flex h-full shrink-0 flex-col border-l"
			>
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label="拖拽调节工作台宽度（双击恢复默认）"
					title="拖拽调节宽度 · 双击恢复默认"
					onPointerDown={startResize}
					onDoubleClick={resetWidth}
					className={`group absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize select-none ${
						dragging ? "bg-brand/25" : "hover:bg-brand/15"
					}`}
				>
					<span
						className={`absolute inset-y-0 left-1 w-0.5 transition-colors ${
							dragging ? "bg-brand" : "bg-transparent group-hover:bg-brand/70"
						}`}
					/>
				</div>
				<WorkbenchInner {...props} onClose={() => props.onOpenChange(false)} />
			</aside>
		);
	}

	return (
		<Sheet open={props.open} onOpenChange={props.onOpenChange}>
			<SheetContent
				side="right"
				className="w-full p-0 sm:max-w-2xl [&>button:last-child]:hidden"
			>
				<SheetTitle className="sr-only">工作台</SheetTitle>
				<SheetDescription className="sr-only">
					文件产物、并发子会话与 TUI 终端镜面
				</SheetDescription>
				<WorkbenchInner {...props} onClose={() => props.onOpenChange(false)} />
			</SheetContent>
		</Sheet>
	);
}
