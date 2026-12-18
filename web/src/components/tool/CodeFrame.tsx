import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { highlightCode } from "@herd/deer-flow-ui/ai-elements/code-block";

type CopyState = "idle" | "copied" | "failed";

const darkListeners = new Set<() => void>();
let darkSnapshot = false;
let darkObserver: MutationObserver | null = null;

function readDark(): boolean {
	if (typeof document === "undefined") return false;
	darkSnapshot = document.documentElement.classList.contains("dark");
	return darkSnapshot;
}

function subscribeDark(callback: () => void): () => void {
	if (typeof document === "undefined") return () => {};
	darkListeners.add(callback);
	if (!darkObserver) {
		darkObserver = new MutationObserver(() => {
			readDark();
			for (const listener of darkListeners) listener();
		});
		darkObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class"],
		});
	}
	return () => {
		darkListeners.delete(callback);
		if (darkListeners.size === 0) {
			darkObserver?.disconnect();
			darkObserver = null;
		}
	};
}

export function useIsDark(): boolean {
	return useSyncExternalStore(subscribeDark, readDark, () => false);
}

/**
 * Single unified Clearlooks + Content-Blue code renderer shared across Markdown
 * code blocks, tool outputs (read/write/eval), and artifact previews.
 * Pass `embedded` when already inside a `.tool-card` frame so it renders flush
 * without nesting a second card or duplicating the tool header.
 */
export function CodeFrame({
	code,
	lang = "text",
	header,
	embedded = false,
	maxHeightClass = "max-h-96",
	className = "",
}: {
	code: string;
	lang?: string;
	header?: ReactNode;
	embedded?: boolean;
	maxHeightClass?: string;
	className?: string;
}) {
	const dark = useIsDark();
	const [html, setHtml] = useState("");
	const [copyState, setCopyState] = useState<CopyState>("idle");
	const resetTimer = useRef<number | undefined>(undefined);

	useEffect(() => {
		let cancelled = false;
		if (!code) {
			setHtml("");
			return;
		}
		highlightCode(code, (lang || "text") as never)
			.then((output) => {
				if (cancelled) return;
				setHtml(dark ? output.replaceAll("var(--shiki-light", "var(--shiki-dark") : output);
			})
			.catch(() => {
				if (!cancelled) setHtml("");
			});
		return () => {
			cancelled = true;
		};
	}, [code, lang, dark]);

	useEffect(
		() => () => {
			window.clearTimeout(resetTimer.current);
		},
		[],
	);

	const copyable = code.trim().length > 0;
	const copy = async () => {
		if (!copyable) return;
		try {
			if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
				throw new Error("clipboard unavailable");
			}
			await navigator.clipboard.writeText(code);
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
			? "已复制代码"
			: copyState === "failed"
				? "复制代码失败"
				: "复制代码";
	const copyButton = (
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

	const codeBody = html ? (
		<div
			className="px-3.5 py-2.5 text-xs leading-relaxed [&_code]:font-mono [&_pre]:m-0 [&_pre]:!bg-transparent [&_pre]:p-0"
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	) : (
		<pre className="text-foreground m-0 overflow-auto px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap">
			<code>{code}</code>
		</pre>
	);

	if (embedded) {
		return (
			<div className={`relative ${className}`}>
				<div className="pointer-events-none sticky top-0 z-10 flex h-0 justify-end overflow-visible">
					<div className="pointer-events-auto mr-2 mt-1.5 flex items-center gap-1.5">
						{lang && lang !== "text" && (
							<span className="tool-chip opacity-85">{lang}</span>
						)}
						{copyButton}
					</div>
				</div>
				<div className={`${maxHeightClass} overflow-auto`}>{codeBody}</div>
			</div>
		);
	}

	return (
		<div className={`clearlooks-subframe overflow-hidden ${className}`}>
			<div className="clearlooks-bar clearlooks-code-bar flex items-center gap-2 border-b px-3 py-1.5 text-xs">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
					{header ?? <span className="truncate font-mono font-medium">{lang || "text"}</span>}
				</div>
				{copyButton}
			</div>
			<div className={`clearlooks-well ${maxHeightClass} overflow-auto`}>{codeBody}</div>
		</div>
	);
}
