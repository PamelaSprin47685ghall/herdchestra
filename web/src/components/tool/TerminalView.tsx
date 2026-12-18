import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon, TerminalIcon } from "lucide-react";
import { ansiSegments, stripAnsi } from "../../protocol/tool-view";

type CopyState = "idle" | "copied" | "failed";

export function TerminalView({
	output,
	command,
	language = "bash",
	exitCode,
	truncated,
	excludeFromContext,
	showHeader = true,
	embedded = false,
}: {
	output: string;
	command?: string;
	language?: string;
	exitCode?: number;
	truncated?: boolean;
	excludeFromContext?: boolean;
	showHeader?: boolean;
	embedded?: boolean;
}) {
	const [copyState, setCopyState] = useState<CopyState>("idle");
	const resetTimer = useRef<number | undefined>(undefined);
	const segments = ansiSegments(output);
	const copyable = stripAnsi(output).trim().length > 0;

	useEffect(
		() => () => {
			window.clearTimeout(resetTimer.current);
		},
		[],
	);

	const copy = async () => {
		if (!copyable) return;
		try {
			if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
				throw new Error("clipboard unavailable");
			}
			await navigator.clipboard.writeText(stripAnsi(output));
			setCopyState("copied");
		} catch {
			setCopyState("failed");
		}
		window.clearTimeout(resetTimer.current);
		resetTimer.current = window.setTimeout(() => setCopyState("idle"), 1800);
	};

	const copyLabel =
		copyState === "copied" ? "已复制" : copyState === "failed" ? "复制失败" : "复制";
	const copyAria =
		copyState === "copied"
			? "已复制终端输出"
			: copyState === "failed"
				? "复制终端输出失败"
				: "复制终端输出";

	const copyBtn = (
		<button
			type="button"
			onClick={() => void copy()}
			disabled={!copyable}
			className={`clearlooks-btn inline-flex h-6 shrink-0 items-center gap-1 px-2 text-[11px] disabled:cursor-not-allowed disabled:opacity-45 ${
				copyState === "failed" ? "text-[var(--bot-red-fg)]" : ""
			}`}
			aria-label={copyAria}
		>
			{copyState === "copied" ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
			<span aria-live="polite">{copyLabel}</span>
		</button>
	);

	const body = (
		<div className="tool-terminal relative rounded-none border-0 bg-transparent">
			{!showHeader && (
				<div className="pointer-events-none sticky top-0 z-10 flex h-0 justify-end overflow-visible">
					<div className="pointer-events-auto mr-2 mt-1.5 flex items-center gap-1.5">
						{copyBtn}
					</div>
				</div>
			)}
			{command && (
				<div className="border-border/60 border-b px-3.5 py-1.5 font-mono text-xs break-all opacity-90">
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
			<section className="overflow-hidden">
				{showHeader && (
					<div className="clearlooks-bar border-border/80 flex items-center gap-2 border-b px-3 py-1.5 text-xs">
						<TerminalIcon className="text-muted-foreground size-3.5 shrink-0" />
						<span className="text-foreground font-mono font-medium">{language}</span>
						{exitCode !== undefined && (
							<span className="tool-chip" data-tone={exitCode === 0 ? "ok" : "err"}>
								退出码 {exitCode}
							</span>
						)}
						{excludeFromContext && <span className="tool-chip">仅展示摘要</span>}
						<span className="ml-auto">{copyBtn}</span>
					</div>
				)}
				{body}
			</section>
		);
	}

	return (
		<section className="clearlooks-subframe overflow-hidden">
			{showHeader && (
				<div className="clearlooks-bar border-border/80 flex items-center gap-2 border-b px-3 py-1.5 text-xs">
					<TerminalIcon className="text-muted-foreground size-3.5 shrink-0" />
					<span className="text-foreground font-mono font-medium">{language}</span>
					{exitCode !== undefined && (
						<span className="tool-chip" data-tone={exitCode === 0 ? "ok" : "err"}>
							退出码 {exitCode}
						</span>
					)}
					{excludeFromContext && <span className="tool-chip">仅展示摘要</span>}
					<span className="ml-auto">{copyBtn}</span>
				</div>
			)}
			<div className="clearlooks-well">{body}</div>
		</section>
	);
}
