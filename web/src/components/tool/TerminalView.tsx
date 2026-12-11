import { useState } from "react";
import { CheckIcon, CopyIcon, TerminalIcon } from "lucide-react";
import { ansiSegments, stripAnsi } from "../../protocol/tool-view";

export function TerminalView({
	output,
	command,
	language = "bash",
	exitCode,
	truncated,
	excludeFromContext,
	showHeader = true,
}: {
	output: string;
	command?: string;
	language?: string;
	exitCode?: number;
	truncated?: boolean;
	excludeFromContext?: boolean;
	showHeader?: boolean;
}) {
	const [copied, setCopied] = useState(false);
	const segments = ansiSegments(output);
	const copy = async () => {
		try {
			await navigator.clipboard?.writeText(stripAnsi(output));
			setCopied(true);
			setTimeout(() => setCopied(false), 1600);
		} catch {
			// Ignore clipboard failures in restricted contexts.
		}
	};
	return (
		<section className="clearlooks-subframe overflow-hidden">
			{showHeader && (
				<div className="clearlooks-bar border-border/80 flex items-center gap-2 border-b px-3 py-1.5 text-xs">
					<TerminalIcon className="text-muted-foreground size-3.5 shrink-0" />
					<span className="text-foreground font-mono font-medium">{language}</span>
					{exitCode !== undefined && (
						<span className="tool-chip" data-tone={exitCode === 0 ? "ok" : "err"}>
							exit {exitCode}
						</span>
					)}
					{excludeFromContext && <span className="tool-chip">未计入上下文</span>}
					<button
						type="button"
						onClick={() => void copy()}
						className="clearlooks-btn ml-auto inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px]"
						aria-label="复制终端输出"
					>
						{copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			)}
			<div className="tool-terminal clearlooks-well border-0 rounded-none">
				{command && (
					<div className="border-border/60 border-b px-3 py-1.5 font-mono text-xs break-all opacity-90">
						$ {command}
					</div>
				)}
				<pre className="max-h-96 overflow-auto px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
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
						<span className="opacity-55">(no output)</span>
					)}
				</pre>
				{truncated && (
					<div className="border-border/60 text-muted-foreground border-t px-3 py-1 text-[11px]">
						输出过长，仅展示末尾内容。
					</div>
				)}
			</div>
		</section>
	);
}
