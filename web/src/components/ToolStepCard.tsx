import { memo, useEffect, useRef, useState } from "react";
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

function Code({
	code,
	lang,
	header,
}: {
	code: string;
	lang: string;
	header?: React.ReactNode;
}) {
	if (!code) {
		return <p className="text-muted-foreground px-2 py-2 text-xs">暂无内容</p>;
	}
	return <CodeFrame code={code} lang={lang} header={header} />;
}

function TitledTextBox({
	label,
	text,
	maxHeightClass = "max-h-64",
	tone,
}: {
	label: string;
	text: string;
	maxHeightClass?: string;
	tone?: "red";
}) {
	return (
		<div className="clearlooks-subframe overflow-hidden">
			<div
				data-tone={tone}
				className={`clearlooks-bar border-border/80 flex items-center gap-2 border-b px-3 py-1 text-[11px] font-medium ${
					tone ? "bot-surface" : "text-muted-foreground"
				}`}
			>
				<span>{label}</span>
			</div>
			<pre
				className={`tool-terminal clearlooks-well border-0 rounded-none ${maxHeightClass} overflow-auto px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words`}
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
			return (
				<Code
					code={view.preview}
					lang={view.language}
					header={
						<>
							<span className="truncate font-mono font-medium">{view.path ?? "read"}</span>
							{view.range && <span className="tool-chip">行 {view.range}</span>}
							<span className="tool-chip">{view.language}</span>
							{view.path && onInspectArtifact && (
								<button
									type="button"
									onClick={() => onInspectArtifact(view.path!)}
									className="clearlooks-btn text-brand ml-auto inline-flex h-6 items-center gap-1 px-2 text-[11px]"
								>
									<PanelRightOpenIcon className="size-3" /> 在改动面预览
								</button>
							)}
						</>
					}
				/>
			);
		case "write":
			return (
				<Code
					code={view.content}
					lang={view.language}
					header={
						<>
							<span className="truncate font-mono font-medium">{view.path ?? "write"}</span>
							<span className="tool-chip">{view.language}</span>
							{view.lines !== undefined && <span className="tool-chip">{view.lines} 行</span>}
							{view.bytes !== undefined && <span className="tool-chip">{view.bytes} B</span>}
							{view.path && onInspectArtifact && (
								<button
									type="button"
									onClick={() => onInspectArtifact(view.path!)}
									className="clearlooks-btn text-brand ml-auto inline-flex h-6 items-center gap-1 px-2 text-[11px]"
								>
									<PanelRightOpenIcon className="size-3" /> 在改动面预览
								</button>
							)}
						</>
					}
				/>
			);
		case "edit":
			return (
				<div className="space-y-2">
					{view.path && onInspectArtifact && (
						<div className="flex justify-end">
							<button
								type="button"
								onClick={() => onInspectArtifact(view.path!)}
								className="clearlooks-btn text-brand inline-flex h-6 items-center gap-1 px-2 text-[11px]"
							>
								<PanelRightOpenIcon className="size-3" /> 在改动面看 Diff
							</button>
						</div>
					)}
					<DiffView view={view} />
				</div>
			);
		case "bash":
			return <TerminalView output={view.rawOutput ?? view.output} truncated={view.truncated} />;
		case "eval":
			return (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="tool-chip" data-tone="accent">
							{view.name === "js" ? "JS" : view.language}
						</span>
						{view.children && view.children.length > 0 && (
							<span className="tool-chip">{view.children.length} 次 API 调用</span>
						)}
						{view.innerErrorCount ? (
							<span className="tool-chip" data-tone="err">
								{view.innerErrorCount} 失败
							</span>
						) : null}
						{view.code ? (
							<span className="tool-chip">{view.code.split("\n").length} 行代码</span>
						) : null}
					</div>
					{view.children && view.children.length > 0 ? (
						<ol className="space-y-2">
							{view.children.map((child, index) => (
								<li key={`${child.id}-${index}`} className="clearlooks-subframe p-2">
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
						/>
					) : null}
					{view.code ? <Code code={view.code} lang={view.language || "text"} /> : null}
				</div>
			);
		case "search":
			return (
				<div className="clearlooks-subframe overflow-hidden">
					<div className="clearlooks-bar clearlooks-code-bar flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-xs">
						<SearchIcon className="size-3.5 shrink-0 opacity-85" />
						{view.pattern && <span className="tool-chip">{view.pattern}</span>}
						{view.path && <span className="tool-chip">{view.path}</span>}
						<span
							className="tool-chip ml-auto"
							data-tone={view.matches.length ? "ok" : undefined}
						>
							{view.matches.length} 条
						</span>
					</div>
					<div className="clearlooks-well max-h-80 overflow-auto">
						{view.matches.length ? (
							<ul className="divide-border/60 divide-y">
								{view.matches.map((match, index) => (
									<li
										key={`${index}-${match}`}
										className="hover:bg-accent/35 truncate px-3 py-1.5 font-mono text-xs transition-colors"
										title={match}
									>
										<MatchLine match={match} />
									</li>
								))}
							</ul>
						) : (
							<p className="text-muted-foreground px-3 py-2.5 text-xs">没有命中结果。</p>
						)}
					</div>
				</div>
			);
		case "web":
			return (
				<div className="clearlooks-subframe overflow-hidden">
					<div className="clearlooks-bar clearlooks-code-bar flex items-center gap-2 border-b px-3 py-1.5 text-xs">
						<Globe2Icon className="size-3.5 shrink-0 opacity-85" />
						<span className="truncate font-mono font-medium">{view.query || "网页检索"}</span>
						<span className="tool-chip ml-auto">{view.links.length} 条链接</span>
					</div>
					<div className="clearlooks-well max-h-72 overflow-auto px-3 py-2">
						{view.links.length ? (
							<ul className="space-y-1.5">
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
							<p className="text-muted-foreground text-xs">没有可显示的外链。</p>
						)}
					</div>
				</div>
			);
		case "workflow":
			return (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="tool-chip" data-tone="accent">{view.action}</span>
						{view.mode && <span className="tool-chip">{view.mode}</span>}
						{view.role && <span className="tool-chip uppercase">{view.role}</span>}
						{view.op && <span className="tool-chip">{view.op}</span>}
						{view.scopeName && <span className="tool-chip" data-tone="accent">{view.scopeName}</span>}
						{view.action === "todo" && view.mode === "async" && view.scopeName && onInspectSubagent && (
							<button
								type="button"
								onClick={() => onInspectSubagent(view.scopeName!)}
								className="clearlooks-btn text-brand ml-auto inline-flex h-6 items-center gap-1 px-2 text-[11px]"
							>
								<GitForkIcon className="size-3" /> 查看子会话轨迹
							</button>
						)}
					</div>
					{view.task && <TitledTextBox label="任务说明" text={view.task} maxHeightClass="max-h-56" />}
					{view.report && <TitledTextBox label="交付报告" text={view.report} maxHeightClass="max-h-64" />}
					{view.objective && <TitledTextBox label="目标" text={view.objective} maxHeightClass="max-h-40" />}
					{view.result && <TitledTextBox label="结果" text={view.result} maxHeightClass="max-h-48" />}
				</div>
			);
		case "todo":
		case "ask":
			return <p className="text-muted-foreground text-xs">{view.summary}</p>;
		case "task":
			return (
				<div className="space-y-2">
					<div className="flex items-center gap-2">
						<span className="tool-chip" data-tone="accent">{view.agent}</span>
						{onInspectSubagent && (
							<button
								type="button"
								onClick={() => onInspectSubagent(view.id)}
								className="clearlooks-btn text-brand ml-auto inline-flex h-6 items-center gap-1 px-2 text-[11px]"
							>
								<GitForkIcon className="size-3" /> 在工作台查看
							</button>
						)}
					</div>
					{view.prompt && <TitledTextBox label="Prompt" text={view.prompt} maxHeightClass="max-h-48" />}
					{view.result && <TitledTextBox label="Result" text={view.result} maxHeightClass="max-h-80" />}
				</div>
			);
		default:
			return (
				<div className="grid gap-2 md:grid-cols-2">
					<TitledTextBox label="Input" text={view.argsText || "(none)"} />
					<TitledTextBox
						label={view.isError ? "Error" : "Result"}
						text={view.resultText || "(no output yet)"}
						tone={view.isError ? "red" : undefined}
					/>
				</div>
			);
	}
}

export const ToolStepCard = memo(
	function ToolStepCard({
		tool,
		onInspectArtifact,
		onInspectSubagent,
	}: {
		tool: ToolExecution;
		onInspectArtifact?: (path: string) => void;
		onInspectSubagent?: (scopeId: string) => void;
	}) {
		const view = describeTool(tool);
		const [open, setOpen] = useState(
			view.status === "running" || view.isError || view.kind === "edit",
		);
		const wasRunning = useRef(view.status === "running");
		useEffect(() => {
			const running = view.status === "running";
			if (wasRunning.current && !running) {
				setOpen(view.isError || view.kind === "edit");
			}
			wasRunning.current = running;
		}, [view.status, view.isError, view.kind]);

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
				open={open}
				onOpenChange={setOpen}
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
									exit {view.exitCode}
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
							aria-label={`在工作台打开 ${view.path}`}
							title="在右侧工作台打开"
							onClick={() => onInspectArtifact(view.path!)}
							className="clearlooks-btn text-muted-foreground hover:text-foreground mt-1.5 inline-flex size-6 shrink-0 items-center justify-center"
						>
							<PanelRightOpenIcon className="size-3.5" />
						</button>
					)}
				</div>
				<CollapsibleContent>
					<div className="clearlooks-well border-t px-3 py-3" style={{ borderColor: "var(--tool-rule)" }}>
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
