import { memo, useState } from "react";
import {
	CheckCircle2Icon,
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
	PanelRightOpenIcon,
	SearchIcon,
	TerminalIcon,
	WrenchIcon,
	XCircleIcon,
} from "lucide-react";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@herd/deer-flow-ui/ui/collapsible";
import { FileTypeIcon } from "@herd/deer-flow-ui/workspace/file-type-icon";
import { CodeFrame } from "./tool/CodeFrame";
import { DiffView } from "./tool/DiffView";
import { TerminalView } from "./tool/TerminalView";
import { externalLinkAttributes } from "../lib/safe-links";
import { resolveToolTone } from "../lib/botanical-tone";
import { toolHasResult } from "../lib/tool-accordion";
import type { ToolExecution } from "../protocol/types";
import { basename, describeTool, type ToolView } from "../protocol/tool-view";

function StatusIcon({ view }: { view: ToolView }) {
	if (view.status === "running") {
		return <Loader2Icon className="size-4 animate-spin" style={{ color: "var(--tool-run)" }} />;
	}
	if (view.isError) {
		return <XCircleIcon className="size-4" style={{ color: "var(--tool-err)" }} />;
	}
	return <CheckCircle2Icon className="size-4" style={{ color: "var(--tool-ok)" }} />;
}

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

function Code({ code, lang }: { code: string; lang: string }) {
	if (!code) {
		return <p className="text-muted-foreground px-3.5 py-2.5 text-xs">该步骤已完成，但没有返回可显示的内容。</p>;
	}
	return <CodeFrame code={code} lang={lang} embedded />;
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
	maxHeightClass = "max-h-64",
	tone,
	first = false,
}: {
	label: string;
	text: string;
	maxHeightClass?: string;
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
				className={`text-foreground ${maxHeightClass} m-0 overflow-auto px-3.5 pb-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words`}
			>
				{text}
			</pre>
		</div>
	);
}

function MatchLine({ match }: { match: string }) {
	const parts = /^(.*?):(\d+):(.*)$/.exec(match);
	if (!parts) return <span className="break-all">{match}</span>;
	return (
		<span className="break-all">
			<span className="font-medium text-[var(--content-blue)]">{parts[1]}</span>
			<span className="text-[var(--content-violet)]">:{parts[2]}</span>{" "}
			<span>{parts[3]}</span>
		</span>
	);
}

function ToolBody({
	view,
	onInspectArtifact,
	onInspectSubagent,
}: {
	view: ToolView;
	onInspectArtifact?: (path: string) => void;
	onInspectSubagent?: (scopeId: string) => void;
}) {
	switch (view.kind) {
		case "read":
			return <Code code={view.preview} lang={view.language} />;
		case "write":
			return <Code code={view.content} lang={view.language} />;
		case "edit":
			return <DiffView view={view} embedded />;
		case "bash":
			return (
				<TerminalView
					output={view.rawOutput ?? view.output}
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
									<div className="text-muted-foreground bg-muted/20 flex items-center gap-1.5 px-3.5 py-1 text-[11px]">
										<span className="font-mono font-medium">{child.title || child.name}</span>
									</div>
									<ToolBody
										view={child}
										onInspectArtifact={onInspectArtifact}
										onInspectSubagent={onInspectSubagent}
									/>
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
					{view.code ? <Code code={view.code} lang={view.language || "text"} /> : null}
				</div>
			);
		case "search":
			return view.matches.length ? (
				<ul className="divide-border/60 max-h-80 divide-y overflow-auto">
					{view.matches.map((match, index) => (
						<li
							key={`${index}-${match}`}
							className="hover:bg-accent/35 truncate px-3.5 py-1.5 font-mono text-xs transition-colors"
							title={match}
						>
							<MatchLine match={match} />
						</li>
					))}
				</ul>
			) : (
				<p className="text-muted-foreground px-3.5 py-2.5 text-xs">没有命中结果。</p>
			);
		case "web":
			return view.links.length ? (
				<ul className="max-h-72 space-y-1.5 overflow-auto px-3.5 py-2.5">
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
									onClick={() => onInspectSubagent?.(view.scopeName!)}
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
											onClick={() => onInspectSubagent(item.scopeName!)}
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
							<FlatSection label="任务说明" text={view.task} maxHeightClass="max-h-56" first={!hasMeta} />
						)
					)}
					{view.objective && <FlatSection label="目标" text={view.objective} maxHeightClass="max-h-40" first={!hasMeta && !view.task && !taskItems} />}
					{view.result && <FlatSection label="结果" text={view.result} maxHeightClass="max-h-48" first={!hasMeta && !view.task && !taskItems && !view.objective} />}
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
								<GitForkIcon className="size-3" /> 在改动面查看
							</button>
						</div>
					)}
					{view.prompt && <FlatSection label="提示" text={view.prompt} maxHeightClass="max-h-48" first={!onInspectSubagent} />}
					{view.result && <FlatSection label="结果" text={view.result} maxHeightClass="max-h-80" first={!onInspectSubagent && !view.prompt} />}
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

export const ToolStepCard = memo(
	function ToolStepCard({
		tool,
		open,
		stepKey,
		onToggle,
		onInspectArtifact,
		onInspectSubagent,
	}: {
		tool: ToolExecution;
		/** Controlled open state from the single-open accordion parent. */
		open?: boolean;
		stepKey?: string;
		onToggle?: (key: string, nextOpen: boolean) => void;
		onInspectArtifact?: (path: string) => void;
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

		const isArtifactTool =
			(view.kind === "read" || view.kind === "write" || view.kind === "edit") &&
			Boolean(view.path);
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
				data-kind={view.kind}
				data-bot-tone={botTone}
				data-state={view.isError ? "error" : view.status === "running" ? "running" : "ok"}
			>
				{view.status === "running" && (
					<div className="h-0.5 w-full overflow-hidden">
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
				<div
					className={`flex items-start gap-1 pr-2 ${view.kind === "workflow" ? "tool-workflow-glow" : ""}`}
				>
					<CollapsibleTrigger asChild>
						<button
							type="button"
							className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left text-sm transition-colors hover:brightness-[1.03]"
						>
							<span
								className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center"
								style={{ color: "var(--tool-accent)" }}
							>
								<KindIcon view={view} />
							</span>
							{view.kind === "bash" ? (
								<span className="min-w-0 flex-1 font-medium whitespace-pre-wrap break-words">
									{view.command || view.title}
								</span>
							) : (
								<span className="min-w-0 flex-1 truncate font-medium">{view.title}</span>
							)}
							{view.kind === "workflow" && view.scopeName && (
								<span className="tool-chip" data-tone="accent">
									{view.scopeName}
								</span>
							)}
							{view.kind === "workflow" && view.summary && (
								<span className="text-muted-foreground hidden max-w-64 truncate text-xs sm:inline">
									{view.summary}
								</span>
							)}
							{view.kind === "workflow" && workflowActionLabel(view.action, view.op) && (
								<span className="tool-chip">
									{workflowActionLabel(view.action, view.op)}
								</span>
							)}
							{view.kind !== "bash" && view.path && (
								<span className="text-muted-foreground hidden max-w-56 truncate font-mono text-[11px] sm:inline">
									{view.path}
								</span>
							)}
							{view.kind === "read" && view.range && (
								<span className="tool-chip">行 {view.range}</span>
							)}
							{view.kind === "edit" && (
								<span className="tool-chip">
									+{view.diff.added} / −{view.diff.removed}
								</span>
							)}
							{view.kind === "search" && view.matches.length > 0 && (
								<span className="tool-chip">{view.matches.length} 条</span>
							)}
							{view.kind === "eval" && (view.innerCallCount ?? 0) > 0 && (
								<span className="tool-chip">{view.innerCallCount} 次调用</span>
							)}
							{view.kind === "bash" && view.exitCode !== undefined && (
								<span className="tool-chip" data-tone={view.exitCode === 0 ? "ok" : "err"}>
									退出码 {view.exitCode}
								</span>
							)}
							{view.durationMs !== undefined && (
								<span className="tool-chip">{view.durationMs} ms</span>
							)}
							<span
								aria-hidden
								className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center"
							>
								<StatusIcon view={view} />
							</span>
						</button>
					</CollapsibleTrigger>
					{isArtifactTool && onInspectArtifact && view.path && (
						<button
							type="button"
							aria-label={`在改动面打开 ${view.path}`}
							title="在右侧改动面打开"
							onClick={() => onInspectArtifact(view.path!)}
							className="clearlooks-btn text-muted-foreground hover:text-foreground mt-1.5 inline-flex size-6 shrink-0 items-center justify-center"
						>
							<PanelRightOpenIcon className="size-3.5" />
						</button>
					)}
				</div>
				<CollapsibleContent>
					<div
						data-slot="tool-card-body"
						className="clearlooks-well overflow-hidden border-t"
						style={{ borderColor: "var(--tool-rule)" }}
					>
						<ToolBody
							view={view}
							onInspectArtifact={onInspectArtifact}
							onInspectSubagent={onInspectSubagent}
						/>
					</div>
				</CollapsibleContent>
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
		previous.onInspectArtifact === next.onInspectArtifact &&
		previous.onInspectSubagent === next.onInspectSubagent,
);
