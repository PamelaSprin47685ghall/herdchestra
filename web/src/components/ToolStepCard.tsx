import { memo, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
	ChevronRightIcon,
	CircleDotIcon,
	Code2Icon,
	ExternalLinkIcon,
	FileDiffIcon,
	FilePlus2Icon,
	FileTextIcon,
	GitForkIcon,
	Globe2Icon,
	ListTodoIcon,
	Loader2Icon,
	SearchIcon,
	TerminalIcon,
	WrenchIcon,
} from "lucide-react";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@herd/deer-flow-ui/ui/collapsible";
import { FileTypeIcon } from "@herd/deer-flow-ui/workspace/file-type-icon";
import { CodeFrame } from "./tool/CodeFrame";
import { CopyActionButton } from "./tool/CopyAction";
import { DiffView } from "./tool/DiffView";
import { TerminalView } from "./tool/TerminalView";
import { externalLinkAttributes } from "../lib/safe-links";
import { resolveToolTone } from "../lib/botanical-tone";
import { formatBytes, utf8ByteLength } from "../lib/format-bytes";
import { toolHasResult } from "../lib/tool-accordion";
import type { ToolExecution } from "../protocol/types";
import { basename, describeTool, inlineSingleLineArg, stripAnsi, type ToolView } from "../protocol/tool-view";


function KindIcon({ view }: { view: ToolView }) {
	const className = "size-4 shrink-0";
	if ((view.kind === "read" || view.kind === "write") && view.path) {
		return (
			<FileTypeIcon
				filename={basename(view.path)}
				compact
				className="size-4 !rounded-none !bg-transparent"
			/>
		);
	}
	switch (view.kind) {
		case "read":
			return <FileTextIcon className={className} />;
		case "write":
			return <FilePlus2Icon className={className} />;
		case "edit":
			return <FileDiffIcon className={className} />;
		case "bash":
			return <TerminalIcon className={className} />;
		case "eval":
			return <Code2Icon className={className} />;
		case "search":
			return <SearchIcon className={className} />;
		case "web":
			return <Globe2Icon className={className} />;
		case "workflow":
			return <GitForkIcon className={className} />;
		case "todo":
			return <ListTodoIcon className={className} />;
		case "task":
			return <CircleDotIcon className={className} />;
		default:
			return <WrenchIcon className={className} />;
	}
}

function Code({ code, lang, streaming }: { code: string; lang: string; streaming: boolean }) {
	if (!code) {
		return <p className="text-muted-foreground px-3.5 py-2.5 text-xs">该步骤已完成，但没有返回可显示的内容。</p>;
	}
	return <CodeFrame code={code} lang={lang} streaming={streaming} embedded />;
}

const ROLE_LABELS: Record<string, string> = {
	steward: "主控",
	scout: "侦察",
	qa: "验证",
	devops: "实现",
	side: "独立",
	task: "子任务",
};

const WORKFLOW_ACTION_LABELS: Record<string, string> = {
	task: "派发任务",
	todo: "待办清单",
	break: "打断",
	goal: "目标",
	create: "新建",
	complete: "完成",
	update: "更新",
	list: "列表",
};

function workflowActionLabel(action: string | undefined, op: string | undefined): string | null {
	if (op) {
		const normalized = op.trim().toLowerCase();
		if (WORKFLOW_ACTION_LABELS[normalized]) return WORKFLOW_ACTION_LABELS[normalized];
	}
	if (action && WORKFLOW_ACTION_LABELS[action]) return WORKFLOW_ACTION_LABELS[action];
	return op || action || null;
}

function FlatSection({
	label,
	text,
	tone,
	first = false,
}: {
	label: string;
	text: string;
	tone?: "red";
	first?: boolean;
}) {
	return (
		<div className={first ? "" : "border-border/60 border-t"}>
			<div
				data-tone={tone}
				className={`px-3.5 pt-2 pb-1 text-[10px] font-medium tracking-wider uppercase ${
					tone === "red" ? "text-[var(--bot-red-fg)]" : "text-muted-foreground"
				}`}
			>
				{label}
			</div>
			<pre
				className="text-foreground m-0 px-3.5 pb-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words"
			>
				{text}
			</pre>
		</div>
	);
}

/**
 * Resolve the optional single-line inline parameter shown next to a tool title.
 * Strict rule: inline only values that contain no newline (`\n`); multi-line
 * commands, code, or queries stay inside the expanded card body.
 */
function formatInlineArgs(args: unknown, skipKeys: readonly string[] = []): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const record = args as Record<string, unknown>;
	const parts: string[] = [];
	const pathArg = inlineSingleLineArg(record.path);
	if (pathArg) parts.push(pathArg);
	for (const [key, value] of Object.entries(record)) {
		if (key === "path" || key === "description" || skipKeys.includes(key)) continue;
		if (value === undefined || value === null || value === "") continue;
		if (typeof value === "string") {
			const single = inlineSingleLineArg(value);
			if (single) parts.push(`${key}=${single}`);
		} else if (typeof value === "number" || typeof value === "boolean") {
			parts.push(`${key}=${value}`);
		}
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

function inlineParamOf(view: ToolView, tool: ToolExecution): string | undefined {
	if (view.kind === "read") {
		return formatInlineArgs(tool.args) ?? inlineSingleLineArg(view.path);
	}
	if (view.kind === "search") {
		return formatInlineArgs(tool.args, ["pattern"]) ?? inlineSingleLineArg(view.path);
	}
	const candidates: unknown[] =
		view.kind === "bash" ? [view.command]
		: view.kind === "eval" ? [view.code]
		: view.kind === "web" ? [view.query]
		: view.kind === "workflow" ? [view.summary]
		: [view.path];
	for (const candidate of candidates) {
		const single = inlineSingleLineArg(candidate);
		if (single) return single;
	}
	return undefined;
}

/**
 * Shared sticky bottom bar content layout for tool cards and thinking cards so
 * every step footer uses the exact same icon slot, font, size, padding, and gaps.
 */
function copyTextOf(view: ToolView): string | undefined {
	switch (view.kind) {
		case "read":
			return view.preview;
		case "write":
			return view.content;
		case "bash":
			return stripAnsi(view.rawOutput ?? view.output);
		case "edit":
			return view.newText;
		case "eval":
			return stripAnsi(view.rawOutput ?? view.output);
		case "search":
			return view.matches.length ? view.matches.join("\n") : undefined;
		case "generic":
			return view.resultText;
		default:
			return undefined;
	}
}

export function StepFooterBar({
	icon,
	title,
	meta,
	trailing,
}: {
	icon: ReactNode;
	title: ReactNode;
	meta?: ReactNode;
	trailing?: ReactNode;
}) {
	return (
		<>
			<span className="step-footer-icon">{icon}</span>
			<span className="step-footer-title">{title}</span>
			{meta}
			{trailing}
		</>
	);
}

function ToolBody({
	view,
	onInspectSubagent,
}: {
	view: ToolView;
	onInspectSubagent?: (scopeId: string) => void;
}) {
	switch (view.kind) {
		case "read":
			return <Code code={view.preview} lang={view.language} streaming={view.status === "running"} />;
		case "write":
			return <Code code={view.content} lang={view.language} streaming={view.status === "running"} />;
		case "edit":
			return <DiffView view={view} embedded />;
		case "bash":
			// Show the command in the body whenever it cannot be inlined (contains \n).
			return (
				<TerminalView
					output={view.rawOutput ?? view.output}
					command={view.command && !inlineSingleLineArg(view.command) ? view.command : undefined}
					truncated={view.truncated}
					exitCode={view.exitCode}
					showHeader={false}
					embedded
				/>
			);
		case "eval":
			return (
				<div className="divide-border/60 divide-y">
					{view.children && view.children.length > 0 ? (
						<ol className="divide-border/50 divide-y">
							{view.children.map((child, index) => (
								<li key={`${child.id}-${index}`}>
									<ToolBody
										view={child}
										onInspectSubagent={onInspectSubagent}
									/>
									<div className="text-muted-foreground border-border/50 bg-muted/20 flex items-center gap-1.5 border-t px-3.5 py-1 text-[11px]">
										<span className="font-mono font-medium">{child.title || child.name}</span>
									</div>
								</li>
							))}
						</ol>
					) : null}
					{(view.rawOutput ?? view.output) ? (
						<TerminalView
							output={view.rawOutput ?? view.output}
							language={view.name === "js" ? "js" : view.language || "eval"}
							truncated={false}
							showHeader={false}
							embedded
						/>
					) : null}
					{view.code ? <Code code={view.code} lang={view.language || "text"} streaming={view.status === "running"} /> : null}
				</div>
			);
		case "search":
			return view.matches.length ? (
				<pre className="text-foreground m-0 px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
					{view.matches.join("\n")}
				</pre>
			) : (
				<p className="text-muted-foreground px-3.5 py-2.5 text-xs">没有命中结果。</p>
			);
		case "web":
			return view.links.length ? (
				<ul className="space-y-1.5 px-3.5 py-2.5">
					{view.links.map((link) => {
						const attributes = externalLinkAttributes(link);
						return (
							<li key={link} className="max-w-full truncate text-xs">
								{attributes ? (
									<a
										{...attributes}
										className="inline-flex max-w-full items-center gap-1.5 text-[var(--link)] hover:text-[var(--link-hover)] hover:underline"
									>
										<ExternalLinkIcon className="size-3 shrink-0" />
										<span className="truncate">{link}</span>
									</a>
								) : (
									<span className="text-muted-foreground inline-flex max-w-full items-center gap-1.5">
										<ExternalLinkIcon className="size-3 shrink-0" />
										<span className="truncate">{link}</span>
									</span>
								)}
							</li>
						);
					})}
				</ul>
			) : (
				<p className="text-muted-foreground px-3.5 py-2.5 text-xs">没有可显示的外链。</p>
			);
		case "workflow": {
			const executionLabel =
				view.execution === "mixed"
					? "前台 + 后台"
					: view.execution === "sync"
						? "前台"
						: view.execution === "async"
							? "后台"
							: view.execution;
			const canInspectSubscope = Boolean(
				view.action === "todo" && view.mode !== "sync" &&
					view.scopeName &&
					onInspectSubagent,
			);
			const hasMeta = Boolean(
				view.mode || executionLabel || view.role || view.op || view.scopeName || canInspectSubscope,
			);
			const taskItems = view.tasks;
			return (
				<div>
					{hasMeta && (
						<div className="border-border/60 flex flex-wrap items-center gap-1.5 border-b px-3.5 py-2">
							<span className="tool-chip" data-tone="accent">{view.action}</span>
							{executionLabel && <span className="tool-chip">{executionLabel}</span>}
							{view.op && <span className="tool-chip">{view.op}</span>}
							{view.scopeName && <span className="tool-chip" data-tone="accent">{view.scopeName}</span>}
							{canInspectSubscope && (
								<button
									type="button"
									onClick={() => onInspectSubagent?.(view.id)}
									className="clearlooks-btn text-brand ml-auto inline-flex h-6 items-center gap-1 px-2 text-[11px]"
								>
									<GitForkIcon className="size-3" /> 查看子代理轨迹
								</button>
							)}
						</div>
					)}
					{taskItems ? (
						<div className="space-y-2 px-3.5 py-2.5">
							{taskItems.map((item, index) => (
								<section key={`${item.lane}-${index}`} aria-label={`${item.lane} ${item.role}`}>
									<p className="text-muted-foreground mb-1 text-xs">
										<span className="font-medium">{item.lane === "sync" ? "前台" : "后台"}</span>
										{" · "}
										<span>{ROLE_LABELS[item.role] ?? item.role}</span>
										{item.scopeName && (
											<>
												{" · "}
												<span>{item.scopeName}</span>
											</>
										)}
									</p>
									<p className="text-sm break-words whitespace-pre-wrap">{item.task}</p>
									{item.lane === "async" && item.scopeName && view.allocatedScopes?.includes(item.scopeName) && onInspectSubagent && (
										<button
											type="button"
											onClick={() => onInspectSubagent(view.id)}
											className="clearlooks-btn text-brand mt-1 inline-flex h-6 items-center gap-1 px-2 text-[11px]"
										>
											<GitForkIcon className="size-3" /> 查看子代理轨迹
										</button>
									)}
								</section>
							))}
						</div>
					) : (
						view.task && (
							<FlatSection label="任务说明" text={view.task} first={!hasMeta} />
						)
					)}
					{view.objective && <FlatSection label="目标" text={view.objective} first={!hasMeta && !view.task && !taskItems} />}
					{view.result && <FlatSection label="结果" text={view.result} first={!hasMeta && !view.task && !taskItems && !view.objective} />}
				</div>
			);
		}
		case "todo":
		case "ask":
			return <p className="text-muted-foreground px-3.5 py-2.5 text-xs">{view.summary}</p>;
		case "task":
			return (
				<div>
					{onInspectSubagent && (
						<div className="border-border/60 flex items-center gap-2 border-b px-3.5 py-1.5">
							<span className="tool-chip" data-tone="accent">{view.agent}</span>
							<button
								type="button"
								onClick={() => onInspectSubagent(view.id)}
								className="clearlooks-btn text-brand ml-auto inline-flex h-6 items-center gap-1 px-2 text-[11px]"
							>
								<GitForkIcon className="size-3" /> 查看子代理
							</button>
						</div>
					)}
					{view.prompt && <FlatSection label="提示" text={view.prompt} first={!onInspectSubagent} />}
					{view.result && <FlatSection label="结果" text={view.result} first={!onInspectSubagent && !view.prompt} />}
				</div>
			);
		default:
			return (
				<div className="divide-border/60 grid divide-y md:grid-cols-2 md:divide-x md:divide-y-0">
					<FlatSection label="输入" text={view.argsText || "无输入参数"} first />
					<FlatSection
						label={view.isError ? "错误" : "结果"}
						text={view.resultText || "没有输出内容。"}
						tone={view.isError ? "red" : undefined}
						first
					/>
				</div>
			);
	}
}


function OverflowToolChip({
	children,
	title,
	tone,
}: {
	children: string;
	title?: string;
	tone?: "ok" | "err" | "accent";
}) {
	const ref = useRef<HTMLSpanElement | null>(null);
	const [truncated, setTruncated] = useState(false);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const check = () => setTruncated(el.scrollWidth > el.clientWidth + 1);
		check();
		const observer = new ResizeObserver(check);
		observer.observe(el);
		return () => observer.disconnect();
	}, [children]);

	return (
		<span
			ref={ref}
			className="tool-chip tool-chip-clamp"
			data-tone={tone}
			data-truncated={truncated ? "true" : undefined}
			title={title ?? (truncated ? children : undefined)}
		>
			{children}
		</span>
	);
}

export const ToolStepCard = memo(
	function ToolStepCard({
		tool,
		open,
		stepKey,
		onToggle,
		onInspectSubagent,
	}: {
		tool: ToolExecution;
		/** Controlled open state from the single-open accordion parent. */
		open?: boolean;
		stepKey?: string;
		onToggle?: (key: string, nextOpen: boolean) => void;
		onInspectSubagent?: (scopeId: string) => void;
	}) {
		const view = describeTool(tool);
		const isControlled = open !== undefined;
		const [internalOpen, setInternalOpen] = useState(() => toolHasResult(tool));
		const currentOpen = isControlled ? open : internalOpen;
		const handleOpenChange = (next: boolean) => {
			if (!isControlled) setInternalOpen(next);
			if (onToggle && stepKey !== undefined) onToggle(stepKey, next);
		};

		const inlineParam = inlineParamOf(view, tool);
		const searchPattern = view.kind === "search" ? inlineSingleLineArg(view.pattern) : undefined;
		const copyText = copyTextOf(view);
		const canCopy = Boolean(copyText && copyText.trim().length > 0);
		const bashOutputBytes =
			view.kind === "bash" && copyText !== undefined
				? utf8ByteLength(copyText)
				: undefined;
		const botTone = resolveToolTone({
			status: view.status,
			isError: view.isError,
			kind: view.kind,
		});

		return (
			<Collapsible
				open={currentOpen}
				onOpenChange={handleOpenChange}
				className="tool-card"
				data-find-step={stepKey}
				data-kind={view.kind}
				data-bot-tone={botTone}
				data-open={currentOpen ? "true" : "false"}
				data-state={view.isError ? "error" : view.status === "running" ? "running" : "ok"}
			>
				<CollapsibleContent data-slot="tool-card-content">
					<div
						data-slot="tool-card-body"
						className="clearlooks-well overflow-clip"
					>
						<ToolBody
							view={view}
							onInspectSubagent={onInspectSubagent}
						/>
					</div>
				</CollapsibleContent>
				<div
					data-slot="tool-card-footer"
					className={`tool-card-footer flex items-center gap-0.5 pr-1.5 ${view.kind === "workflow" ? "tool-workflow-glow" : ""}`}
				>
					{view.status === "running" && (
						<div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden">
							<div
								className="h-full w-1/2 animate-[loading-bar_1.4s_ease-in-out_infinite]"
								style={{
									background:
										botTone === "orange"
											? "var(--bot-orange-dot)"
											: "var(--bot-green-dot)",
								}}
							/>
						</div>
					)}
					<CollapsibleTrigger asChild>
						<button
							type="button"
							className="step-footer-trigger"
						>
							<StepFooterBar
								icon={
									<span className="inline-flex size-4 items-center justify-center" style={{ color: "var(--tool-accent)" }}>
										<KindIcon view={view} />
									</span>
								}
								title={view.title}
								meta={
									<>
										{view.kind === "workflow" && view.scopeName && (
											<OverflowToolChip tone="accent">
												{view.scopeName}
											</OverflowToolChip>
										)}
										{view.kind === "workflow" && workflowActionLabel(view.action, view.op) && (
											<span className="tool-chip">
												{workflowActionLabel(view.action, view.op)}
											</span>
										)}
										{view.kind === "read" && view.language && view.language !== "text" && (
											<span className="tool-chip">{view.language}</span>
										)}
										{view.kind === "edit" && (
											<span className="tool-chip">
												+{view.diff.added} / −{view.diff.removed}
											</span>
										)}
										{view.kind === "eval" && (view.innerCallCount ?? 0) > 0 && (
											<span className="tool-chip">{view.innerCallCount} 次调用</span>
										)}
										{bashOutputBytes !== undefined && (bashOutputBytes > 0 || view.status !== "running") && (
											<span className="tool-chip">{formatBytes(bashOutputBytes)}</span>
										)}
										{searchPattern && (
											<OverflowToolChip title={searchPattern}>
												{searchPattern}
											</OverflowToolChip>
										)}
										{inlineParam && (
											<span className="step-footer-param" title={inlineParam}>
												{inlineParam}
											</span>
										)}
										{view.durationMs !== undefined && (
											<span className="tool-chip">{view.durationMs} ms</span>
										)}
									</>
								}
								trailing={
									view.status === "running" ? (
										<span aria-hidden className={`step-footer-icon ${currentOpen ? "ml-auto" : ""}`}>
											<Loader2Icon className="size-4 animate-spin" style={{ color: "var(--tool-run)" }} />
										</span>
									) : undefined
								}
							/>
						</button>
					</CollapsibleTrigger>
					{currentOpen && canCopy && copyText && <CopyActionButton text={copyText} variant="icon" ariaTarget={view.title} />}
					<CollapsibleTrigger asChild>
						<button
							type="button"
							aria-label={currentOpen ? "收起" : "展开"}
							className="text-muted-foreground/80 hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-sm transition-colors"
						>
							<ChevronRightIcon
								aria-hidden
								className={`size-4 shrink-0 transition-transform duration-150 ${currentOpen ? "rotate-180" : "rotate-0"}`}
							/>
						</button>
					</CollapsibleTrigger>
				</div>
			</Collapsible>
		);
	},
	(previous, next) =>
		previous.open === next.open &&
		previous.stepKey === next.stepKey &&
		previous.onToggle === next.onToggle &&
		previous.tool.id === next.tool.id &&
		previous.tool.name === next.tool.name &&
		previous.tool.status === next.tool.status &&
		previous.tool.isError === next.tool.isError &&
		previous.tool.args === next.tool.args &&
		previous.tool.argsText === next.tool.argsText &&
		previous.tool.result === next.tool.result &&
		previous.tool.partialResult === next.tool.partialResult &&
		previous.tool.details === next.tool.details &&
		previous.onInspectSubagent === next.onInspectSubagent,
);
