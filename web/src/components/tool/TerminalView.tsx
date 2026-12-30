import { TerminalIcon } from "lucide-react";
import { ansiSegments, stripAnsi } from "../../protocol/tool-view";
import { CopyActionButton } from "./CopyAction";

export function TerminalView({
	output,
	command,
	language = "bash",
	exitCode,
	truncated,
	excludeFromContext,
	showHeader = true,
	embedded = false,
	headerPosition = "top",
}: {
	output: string;
	command?: string;
	language?: string;
	exitCode?: number;
	truncated?: boolean;
	excludeFromContext?: boolean;
	showHeader?: boolean;
	embedded?: boolean;
	headerPosition?: "top" | "bottom";
}) {
	const segments = ansiSegments(output);

	const isBottomHeader = headerPosition === "bottom";
	const headerBar = showHeader ? (
		<div
			data-slot={isBottomHeader ? "tool-card-footer" : undefined}
			className={`step-footer-bar ${
				isBottomHeader
					? "tool-card-footer"
					: "clearlooks-bar border-border/80 border-b"
			}`}
		>
			<span className="step-footer-icon">
				<TerminalIcon className="text-muted-foreground size-4 shrink-0" />
			</span>
			<span className="step-footer-title">{language}</span>
			{exitCode !== undefined && (
				<span className="tool-chip" data-tone={exitCode === 0 ? "ok" : "err"}>
					退出码 {exitCode}
				</span>
			)}
			{excludeFromContext && <span className="tool-chip">仅展示摘要</span>}
			<span className="ml-auto"><CopyActionButton text={stripAnsi(output)} ariaTarget="终端输出" /></span>
		</div>
	) : null;

	const body = (
		<div className="tool-terminal relative rounded-none border-0 bg-transparent">
			{command && (
				<div className="border-border/60 border-b px-3.5 py-1.5 font-mono text-xs break-all opacity-90">
					$ {command}
				</div>
			)}
			<pre className="px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
				{segments.length ? (
					segments.map((segment, i) => (
						<span
							key={i}
							style={{
								color: segment.color,
								backgroundColor: segment.backgroundColor,
								fontWeight: segment.bold ? 600 : undefined,
								textDecoration: segment.underline ? "underline" : undefined,
							}}
						>
							{segment.text}
						</span>
					))
				) : (
					<span className="opacity-55">无输出</span>
				)}
			</pre>
			{truncated && (
				<div className="border-border/60 text-muted-foreground border-t px-3.5 py-1 text-[11px]">
					输出过长，已截断显示。
				</div>
			)}
		</div>
	);

	if (embedded) {
		return (
			<section className="overflow-clip">
				{!isBottomHeader && headerBar}
				{body}
				{isBottomHeader && headerBar}
			</section>
		);
	}

	return (
		<section className="clearlooks-subframe overflow-clip">
			{!isBottomHeader && headerBar}
			<div className="clearlooks-well">{body}</div>
			{isBottomHeader && headerBar}
		</section>
	);
}
